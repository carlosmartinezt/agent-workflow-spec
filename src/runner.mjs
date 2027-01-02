import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseCron } from "./due.mjs";
import { checkCommand, checkJsonFields, combineGates, evaluateDeclarativeGates } from "./gate.mjs";
import {
  checkTraceWebhookUrl,
  detectGitSha,
  getWorkflowLimitStats,
  pushRunTrace,
  resolveTraceWebhook,
  traceEvent,
  traceFactoryEvent,
  traceRunStarted,
  traceRunUpdated,
  traceStepFinish,
  traceStepStart,
} from "./trace.mjs";
import { parseYaml } from "./yaml.mjs";

const DEFAULT_RUNS_DIR = "workflows/.runs";
const DEFAULT_CONFIG_PATHS = ["workflows/config.json", "config.json"];

const DEFAULT_CONFIG = {
  project: "workflow-client",
  defaultWorkflow: undefined,
  workflowsDir: "workflows",
  runsDir: DEFAULT_RUNS_DIR,
  scope: { allowed: [], protected: [] },
};

const WORKFLOW_EXT = /\.(ts|mts|mjs|js)$/;
const YAML_EXT = /\.(yaml|yml)$/;
const IDENTIFIER_RE = /^[a-z0-9][a-z0-9_-]*$/;
const VALID_TRIGGERS = new Set(["manual", "schedule", "event", "queue"]);
const VALID_CONCURRENCY_POLICIES = new Set(["skip", "queue", "parallel"]);
const VALID_WORKSPACE_MODES = new Set(["shared", "worktree", "branch"]);
const VALID_WORKSPACE_CLEANUP = new Set(["keep", "merged-only"]);

function normalizeTrigger(raw) {
  if (raw == null || raw === "") return "manual";
  const value = String(raw).trim().toLowerCase();
  if (value === "scheduled") return "schedule";
  if (!VALID_TRIGGERS.has(value)) {
    throw new Error(`Invalid trigger "${raw}". Expected one of: manual, schedule, event, queue.`);
  }
  return value;
}

/** Resolve workspace isolation configuration (workflow > config > shared default). */
export function resolveWorkspaceConfig(wf, config = {}) {
  const raw = { ...(config?.workspace ?? {}), ...(wf?.workspace ?? {}) };
  const mode = raw.mode ?? "shared";
  if (!VALID_WORKSPACE_MODES.has(mode)) {
    throw new Error(`Invalid workspace.mode "${mode}". Expected one of: shared, worktree, branch.`);
  }
  const cleanup = raw.cleanup ?? "keep";
  if (!VALID_WORKSPACE_CLEANUP.has(cleanup)) {
    throw new Error(`Invalid workspace.cleanup "${cleanup}". Expected one of: keep, merged-only.`);
  }
  return {
    mode,
    baseRef: raw.baseRef ?? "HEAD",
    branchPrefix: raw.branchPrefix ?? "factory/",
    cleanup,
  };
}

/** Resolve concurrency policy (workflow > config > safe defaults). */
export function resolveConcurrency(wf, config = {}) {
  const ws = resolveWorkspaceConfig(wf, config);
  const raw = { ...(config?.concurrency ?? {}), ...(wf?.concurrency ?? {}) };
  const policy = raw.policy ?? "skip";
  if (!VALID_CONCURRENCY_POLICIES.has(policy)) {
    throw new Error(`Invalid concurrency.policy "${policy}". Expected one of: skip, queue, parallel.`);
  }
  const maxConcurrent = raw.maxConcurrent != null ? Math.max(1, Number(raw.maxConcurrent)) : 1;
  const countPaused = typeof raw.countPaused === "boolean" ? raw.countPaused : ws.mode === "shared";
  return { policy, maxConcurrent, countPaused };
}

/** Resolve factory limits and circuit-breaker guardrails (workflow > config). */
export function resolveLimits(wf, config = {}) {
  const raw = { ...(config?.limits ?? {}), ...(wf?.limits ?? {}) };
  return {
    maxRunsPerDay: parseOptionalNumber(raw.maxRunsPerDay),
    maxConsecutiveFailures: parseOptionalNumber(raw.maxConsecutiveFailures),
    cooldownSeconds: parseOptionalNumber(raw.cooldownSeconds),
  };
}

/** Resolve the escalation target for a step and trigger mode (step > workflow > config). */
export function resolveEscalation(wf, step, trigger = "manual", config = {}) {
  const cfg = step?.escalation ?? wf?.escalation ?? config?.escalation;
  if (!cfg) return null;
  if (typeof cfg === "string") return { channel: cfg };
  const mode = normalizeTrigger(trigger);
  const byTrigger = cfg[mode] ?? (mode === "schedule" ? cfg.scheduled : undefined) ?? cfg.default;
  if (byTrigger) {
    return typeof byTrigger === "string" ? { channel: byTrigger } : byTrigger;
  }
  if (cfg.channel) return cfg;
  return null;
}

export function defineWorkflow(def) {
  if (!def?.name || !Array.isArray(def?.steps) || def.steps.length === 0) {
    throw new Error("defineWorkflow requires a name and a non-empty steps array.");
  }
  return def;
}

/** Infer whether a step is code (has run) or llm (no run, has prompt/promptFile). */
export function stepKind(step) {
  if (typeof step.run === "function" || step._handlerError) return "code";
  return "llm";
}

async function resolveModuleFunction(ref, baseDir) {
  const [rawPath, exportName] = String(ref).split("#");
  const fullPath = resolve(baseDir, rawPath);
  if (!existsSync(fullPath)) {
    return { fn: null, error: `Missing module: ${relative(resolve("."), fullPath)}` };
  }
  const mod = await import(pathToFileURL(fullPath).href);
  const fn = exportName ? mod[exportName] : (mod.default ?? mod.run);
  if (typeof fn !== "function") {
    const label = exportName ? `export "${exportName}"` : "default export";
    return { fn: null, error: `Module ${relative(resolve("."), fullPath)} has no function ${label}` };
  }
  return { fn, error: null };
}

async function loadYamlWorkflow(filePath, baseDir) {
  const raw = parseYaml(readFileSync(filePath, "utf8"));
  if (!raw || typeof raw.name !== "string" || !Array.isArray(raw.steps) || raw.steps.length === 0) {
    throw new Error(`Invalid YAML workflow in ${filePath}: requires name and non-empty steps array.`);
  }
  if (!IDENTIFIER_RE.test(raw.name)) {
    throw new Error(`Invalid workflow name "${raw.name}" in ${filePath}: must match ${IDENTIFIER_RE}.`);
  }
  const steps = [];
  const seenIds = new Set();
  for (const s of raw.steps) {
    if (!s || typeof s.id !== "string" || !IDENTIFIER_RE.test(s.id)) {
      throw new Error(`Invalid step id "${s?.id}" in ${filePath}: must match ${IDENTIFIER_RE}.`);
    }
    if (seenIds.has(s.id)) {
      throw new Error(`Duplicate step id "${s.id}" in ${filePath}.`);
    }
    seenIds.add(s.id);
    const rawInput = s.inputFile ?? s.input;
    const inputFiles = Array.isArray(rawInput)
      ? rawInput.filter((x) => typeof x === "string" && x.length > 0)
      : typeof rawInput === "string" && rawInput.length > 0
        ? [rawInput]
        : undefined;
    const step = {
      id: s.id,
      description: s.description ?? "",
      prompt: s.prompt ?? s.promptFile,
      inputFile: inputFiles?.[0],
      inputFiles,
      outputFile: s.outputFile ?? s.output,
      requiredFields: s.requiredFields ?? s.required,
      gates: Array.isArray(s.gates) ? s.gates : undefined,
      escalation: s.escalation,
      _hasRun: typeof s.run === "string" && s.run.length > 0,
      _hasPrompt: typeof (s.prompt ?? s.promptFile) === "string" && (s.prompt ?? s.promptFile).length > 0,
    };
    if (typeof s.run === "string") {
      const { fn, error } = await resolveModuleFunction(s.run, baseDir);
      if (fn) step.run = fn;
      else step._handlerError = error;
    }
    if (typeof s.gate === "string") {
      const { fn, error } = await resolveModuleFunction(s.gate, baseDir);
      if (fn) step.gate = fn;
      else step._gateError = error;
    }
    steps.push(step);
  }
  return {
    name: raw.name,
    description: raw.description ?? "",
    schedule: raw.schedule,
    timezone: raw.timezone,
    triggers: Array.isArray(raw.triggers) ? raw.triggers : undefined,
    concurrency: raw.concurrency && typeof raw.concurrency === "object" ? raw.concurrency : undefined,
    workspace: raw.workspace && typeof raw.workspace === "object" ? raw.workspace : undefined,
    limits: raw.limits && typeof raw.limits === "object" ? raw.limits : undefined,
    escalation: raw.escalation,
    steps,
    _baseDir: baseDir,
    _sourceFile: filePath,
  };
}

/** Resolve a step's prompt path relative to its workflow folder first, then repo root. */
export function resolvePromptPath(wf, step) {
  const raw = step.prompt ?? step.promptFile;
  if (!raw) return null;
  if (wf._baseDir) {
    const local = resolve(wf._baseDir, raw);
    if (existsSync(local)) return local;
  }
  return resolve(raw);
}

function resolveConfigPath(configPath) {
  if (configPath != null) {
    const full = resolve(configPath);
    return existsSync(full) ? full : null;
  }
  for (const candidate of DEFAULT_CONFIG_PATHS) {
    const full = resolve(candidate);
    if (existsSync(full)) return full;
  }
  return null;
}

function defaultRunsDirForCwd() {
  if (!existsSync(resolve(DEFAULT_RUNS_DIR)) && existsSync(resolve("runs"))) {
    return "runs";
  }
  return DEFAULT_RUNS_DIR;
}

export function loadConfig(configPath) {
  const full = resolveConfigPath(configPath);
  const fallbackRunsDir = defaultRunsDirForCwd();
  if (!full) return { ...DEFAULT_CONFIG, runsDir: fallbackRunsDir };
  const parsed = JSON.parse(readFileSync(full, "utf8"));
  return { ...DEFAULT_CONFIG, runsDir: fallbackRunsDir, ...parsed };
}

/**
 * Dynamically load workflows from a directory. Supports:
 *   - Self-contained folders: workflows/<name>/workflow.{yaml,yml,ts,mts,mjs,js}
 *   - Single files:           workflows/<name>.{yaml,yml,ts,mts,mjs,js}
 * Dot-directories (such as workflows/.runs/) and non-workflow files (such as
 * workflows/config.json) are skipped.
 */
export async function loadWorkflows(dir) {
  const config = loadConfig();
  const target = resolve(dir ?? config.workflowsDir ?? "workflows");
  const workflows = {};
  if (!existsSync(target)) return workflows;

  const entries = readdirSync(target).sort();
  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    const full = join(target, entry);
    const stat = statSync(full);
    let filePath = null;
    let baseDir = null;

    if (stat.isDirectory()) {
      const candidate = ["workflow.yaml", "workflow.yml", "workflow.ts", "workflow.mts", "workflow.mjs", "workflow.js"]
        .map((f) => join(full, f))
        .find((p) => existsSync(p));
      if (candidate) {
        filePath = candidate;
        baseDir = full;
      }
    } else if ((YAML_EXT.test(entry) || WORKFLOW_EXT.test(entry)) && !entry.endsWith(".d.ts")) {
      filePath = full;
      baseDir = target;
    }

    if (!filePath) continue;
    if (YAML_EXT.test(filePath)) {
      const wf = await loadYamlWorkflow(filePath, baseDir);
      workflows[wf.name] = wf;
    } else {
      const mod = await import(pathToFileURL(filePath).href);
      const wf = mod.default ?? mod.workflow;
      if (wf && typeof wf.name === "string" && Array.isArray(wf.steps)) {
        wf._baseDir = baseDir;
        wf._sourceFile = filePath;
        workflows[wf.name] = wf;
      }
    }
  }
  return workflows;
}

function nowIso() {
  return new Date().toISOString();
}

function fileCharCount(filePath) {
  if (!filePath || !existsSync(filePath)) return 0;
  try {
    return readFileSync(filePath, "utf8").length;
  } catch {
    return 0;
  }
}

function parseOptionalNumber(raw) {
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function resolveUsage(config = {}) {
  const usage = config?.usage ?? {};
  return {
    model: usage.model ?? config?.model ?? process.env.AGENT_WORKFLOW_MODEL ?? null,
    inputTokens: parseOptionalNumber(usage.inputTokens ?? process.env.AGENT_WORKFLOW_INPUT_TOKENS),
    outputTokens: parseOptionalNumber(usage.outputTokens ?? process.env.AGENT_WORKFLOW_OUTPUT_TOKENS),
    costUsd: parseOptionalNumber(usage.costUsd ?? process.env.AGENT_WORKFLOW_COST_USD),
  };
}

function makeRunId(workflowName) {
  const stamp = nowIso().replace(/[:.]/g, "-").slice(0, 19);
  return `${stamp}_${workflowName}_${randomUUID()}`;
}

function manifestPath(config, runId) {
  if (!runId || /[\\/]/.test(runId) || runId === "." || runId === "..") throw new Error("Invalid run ID.");
  return resolve(config.runsDir ?? DEFAULT_RUNS_DIR, runId, "manifest.json");
}

export function loadManifest(config, runId) {
  const p = manifestPath(config, runId);
  if (!existsSync(p)) throw new Error(`Run not found: ${runId} (${p})`);
  return JSON.parse(readFileSync(p, "utf8"));
}

export function saveManifest(config, manifest) {
  manifest.updatedAt = nowIso();
  const dir = resolve(config.runsDir ?? DEFAULT_RUNS_DIR, manifest.runId);
  mkdirSync(dir, { recursive: true });
  const path = manifestPath(config, manifest.runId);
  const temporaryPath = join(dir, `manifest-${randomUUID()}.tmp`);
  writeFileSync(temporaryPath, JSON.stringify(manifest, null, 2) + "\n");
  renameSync(temporaryPath, path);
}

/** Record a response and let the current step reconsider its result. */
export function recordHumanInput(wf, runId, answer, config = loadConfig()) {
  const manifest = loadManifest(config, runId);
  const step = wf.steps[manifest.currentStepIndex];
  const pause = step && manifest.envelopes[step.id];
  if (manifest.workflow !== wf.name || manifest.status !== "needs_input" || pause?.status !== "needs_input") {
    throw new Error(`Run "${runId}" is not waiting for human input in workflow "${wf.name}".`);
  }
  if (!answer.trim()) throw new Error("Human input cannot be empty.");
  const entry = {
    step: step.id,
    question: pause.nextAction ?? pause.summary,
    answer,
    timestamp: nowIso(),
  };
  (manifest.humanInputs ??= []).push(entry);
  manifest.status = "running";
  saveManifest(config, manifest);
  traceEvent(config, manifest, {
    stepId: step.id,
    eventType: "human.input",
    timestamp: entry.timestamp,
    detail: { question: entry.question, answer: entry.answer },
  });
  traceRunUpdated(config, manifest);
  return manifest;
}

function makeContext(config, manifest, wf, step) {
  const runDir = resolve(config.runsDir ?? DEFAULT_RUNS_DIR, manifest.runId);
  const trigger = manifest.trigger ?? "manual";
  const workDir = manifest.workspace?.workDir ?? resolve(".");
  const branch = manifest.workspace?.branch ?? null;
  return {
    runId: manifest.runId,
    runDir,
    workDir,
    branch,
    workspace: manifest.workspace ?? { mode: "shared", workDir, branch: null },
    config,
    dryRun: manifest.dryRun,
    trigger,
    escalation: resolveEscalation(wf, step, trigger, config),
    humanInput: manifest.humanInputs?.findLast((input) => input.step === step.id),
    readArtifact: (fileName) => JSON.parse(readFileSync(join(runDir, fileName), "utf8")),
    writeArtifact: (fileName, data) => {
      const p = join(runDir, fileName);
      writeFileSync(p, JSON.stringify(data, null, 2) + "\n");
      return p;
    },
  };
}

const VALID_ESCALATION_TRIGGERS = new Set(["manual", "schedule", "scheduled", "event", "queue", "default"]);

function validateEscalationTarget(target, label, errors) {
  if (typeof target === "string") {
    if (!target.trim()) errors.push(`${label} must be a non-empty string`);
    return;
  }
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    errors.push(`${label} must be a string or { channel, to? } object`);
    return;
  }
  if (typeof target.channel !== "string" || !target.channel.trim()) {
    errors.push(`${label}.channel must be a non-empty string`);
  }
  if (target.to !== undefined) {
    const validTo =
      (typeof target.to === "string" && target.to.trim().length > 0) ||
      (Array.isArray(target.to) && target.to.length > 0 && target.to.every((x) => typeof x === "string" && x.trim().length > 0));
    if (!validTo) errors.push(`${label}.to must be a non-empty string or non-empty array of strings`);
  }
  for (const deprecated of ["recipient", "target"]) {
    if (deprecated in target) {
      errors.push(`${label}.${deprecated} is not in the spec schema; use "${label}.to" instead`);
    }
  }
}

function validateEscalationConfig(esc, label, errors) {
  if (esc == null) return;
  if (typeof esc === "string") {
    validateEscalationTarget(esc, label, errors);
    return;
  }
  if (typeof esc !== "object" || Array.isArray(esc)) {
    errors.push(`${label} must be a string or object`);
    return;
  }
  if ("channel" in esc) {
    validateEscalationTarget(esc, label, errors);
    return;
  }
  const keys = Object.keys(esc);
  if (keys.length === 0) {
    errors.push(`${label} must specify a channel or at least one trigger key`);
    return;
  }
  for (const key of keys) {
    if (!VALID_ESCALATION_TRIGGERS.has(key)) {
      errors.push(`${label}.${key} is not a valid trigger key (expected manual, schedule, event, queue, or default)`);
      continue;
    }
    validateEscalationTarget(esc[key], `${label}.${key}`, errors);
  }
}

/** Validate a loaded workflow against Agent Workflow Specification Draft 0.2. */
export function validateWorkflowSpec(wf) {
  const errors = [];
  if (wf.schedule !== undefined || wf.timezone !== undefined) {
    errors.push("Top-level schedule/timezone is deprecated; use triggers: [{ type: schedule, cron, timezone }]");
  }
  if (wf.triggers !== undefined) {
    if (!Array.isArray(wf.triggers)) {
      errors.push("triggers must be an array");
    } else {
      for (let i = 0; i < wf.triggers.length; i++) {
        const t = wf.triggers[i];
        const prefix = `triggers[${i}]`;
        if (!t || typeof t !== "object" || !VALID_TRIGGERS.has(t.type)) {
          errors.push(`${prefix}.type must be one of manual, schedule, event, queue`);
          continue;
        }
        if (t.type === "schedule") {
          if (typeof t.cron !== "string" || !t.cron.trim()) {
            errors.push(`${prefix}.cron is required for schedule triggers`);
          } else {
            try {
              parseCron(t.cron);
            } catch (err) {
              errors.push(`${prefix}.cron: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
          if (t.timezone !== undefined) {
            try {
              new Intl.DateTimeFormat("en-US", { timeZone: String(t.timezone) });
            } catch {
              errors.push(`${prefix}.timezone "${t.timezone}" is not a valid IANA timezone`);
            }
          }
        } else if (t.type === "event") {
          if (t.mode !== undefined && t.mode !== "push" && t.mode !== "poll") {
            errors.push(`${prefix}.mode must be "push" or "poll"`);
          }
        } else if (t.type === "queue") {
          if (t.pollSeconds !== undefined && (typeof t.pollSeconds !== "number" || t.pollSeconds < 1)) {
            errors.push(`${prefix}.pollSeconds must be a number >= 1`);
          }
        }
      }
    }
  }

  validateEscalationConfig(wf.escalation, "escalation", errors);

  for (const step of wf.steps ?? []) {
    if (wf._sourceFile) {
      if (step._hasRun && step._hasPrompt) {
        errors.push(`step "${step.id}" cannot set both run and prompt`);
      } else if (!step._hasRun && !step._hasPrompt) {
        errors.push(`step "${step.id}" must set either run or prompt`);
      }
    }
    validateEscalationConfig(step.escalation, `steps.${step.id}.escalation`, errors);
  }

  return errors;
}

function gitignoreCoversRunsDir(content, runsDir) {
  const normalized = runsDir.replace(/^\.\//, "").replace(/\/+$/, "");
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  const candidates = new Set([normalized, `${normalized}/`, `/${normalized}`, `/${normalized}/`]);
  if (normalized === DEFAULT_RUNS_DIR) {
    candidates.add(".runs");
    candidates.add(".runs/");
    candidates.add("**/.runs/");
  }
  return lines.some((line) => candidates.has(line));
}

/** Preflight check before spending any LLM tokens. */
export function runDoctor(workflows, config = loadConfig()) {
  const checks = [];
  const major = Number(process.versions.node.split(".")[0]);
  checks.push({
    name: "node_version",
    passed: major >= 22,
    detail: `Node ${process.versions.node} (requires >=22.18.0)`,
  });

  const foundConfig = resolveConfigPath();
  if (foundConfig) {
    checks.push(checkJsonFields(foundConfig, ["project"]));
  } else {
    checks.push({ name: "config", passed: true, detail: "Using default config (no workflows/config.json required)" });
  }

  checks.push(checkCommand("git_available", "git", ["--version"]));

  const runsDirRel = config.runsDir ?? DEFAULT_RUNS_DIR;
  const runsDirFromCwd = relative(resolve("."), resolve(runsDirRel));
  const runsDirInsideRepo = runsDirFromCwd !== "" && !runsDirFromCwd.startsWith("..");
  const gitignorePath = resolve(".gitignore");
  const hasGitDir = existsSync(resolve(".git"));
  if (runsDirInsideRepo && (existsSync(gitignorePath) || hasGitDir)) {
    const ignored = existsSync(gitignorePath) && gitignoreCoversRunsDir(readFileSync(gitignorePath, "utf8"), runsDirFromCwd);
    checks.push({
      name: "gitignore",
      passed: ignored,
      detail: ignored
        ? `.gitignore ignores ${runsDirFromCwd}/`
        : `Add ${runsDirFromCwd.replace(/\/+$/, "")}/ to .gitignore so runner state is not committed`,
    });
  }

  const webhook = resolveTraceWebhook(config);
  if (webhook) {
    const urlCheck = checkTraceWebhookUrl(webhook.url);
    checks.push({
      name: "trace_webhook",
      passed: urlCheck.ok,
      detail: urlCheck.ok
        ? `Exporting traces to ${new URL(webhook.url).origin}${webhook.token ? "" : ` (no token in ${webhook.tokenEnv})`}`
        : `traceWebhook ${urlCheck.reason}`,
    });
  }

  const runsDirPath = resolve(config.runsDir ?? DEFAULT_RUNS_DIR);
  if (existsSync(runsDirPath)) {
    const strayDirs = readdirSync(runsDirPath)
      .filter((entry) => {
        const full = join(runsDirPath, entry);
        return statSync(full).isDirectory() && !existsSync(join(full, "manifest.json"));
      })
      .sort();
    checks.push({
      name: "runs_hygiene",
      passed: strayDirs.length === 0,
      detail: strayDirs.length === 0
        ? "runs directory contains only runner-managed runs"
        : `Found ad-hoc directory(ies) in ${config.runsDir ?? DEFAULT_RUNS_DIR} without manifest.json: ${strayDirs.join(", ")}`,
    });
  }

  const wfList = Object.values(workflows);
  checks.push({
    name: "workflows_loaded",
    passed: wfList.length > 0,
    detail: wfList.length > 0
      ? `Loaded ${wfList.length} workflow(s): ${wfList.map((w) => w.name).join(", ")}`
      : `No workflows found in ${config.workflowsDir ?? "workflows"}`,
  });

  for (const wf of wfList) {
    const specErrors = validateWorkflowSpec(wf);
    checks.push({
      name: `spec:${wf.name}`,
      passed: specErrors.length === 0,
      detail: specErrors.length === 0 ? "Conforms to Agent Workflow Spec (Draft 0.2)" : specErrors.join("; "),
    });

    for (const step of wf.steps) {
      const kind = stepKind(step);
      if (kind === "llm") {
        const resolved = resolvePromptPath(wf, step);
        const ok = Boolean(resolved && existsSync(resolved));
        const display = resolved ? relative(resolve("."), resolved) : String(step.prompt ?? step.promptFile ?? "missing");
        checks.push({
          name: `llm:${wf.name}.${step.id}`,
          passed: ok,
          detail: ok ? `Found ${display}` : `Missing prompt for LLM step ${wf.name}.${step.id}: ${display}`,
        });
      } else {
        checks.push({
          name: `code:${wf.name}.${step.id}`,
          passed: !step._handlerError,
          detail: step._handlerError ?? `Handler registered for ${wf.name}.${step.id}`,
        });
      }
      if (step._gateError) {
        checks.push({
          name: `gate:${wf.name}.${step.id}`,
          passed: false,
          detail: step._gateError,
        });
      }
    }
    try {
      const ws = resolveWorkspaceConfig(wf, config);
      const cc = resolveConcurrency(wf, config);
      resolveLimits(wf, config);
      if (wf.workspace || wf.concurrency || wf.limits) {
        checks.push({
          name: `factory:${wf.name}`,
          passed: true,
          detail: `workspace=${ws.mode} (${ws.cleanup}), concurrency=${cc.policy}(max=${cc.maxConcurrent}, countPaused=${cc.countPaused})`,
        });
      }
    } catch (err) {
      checks.push({
        name: `factory:${wf.name}`,
        passed: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const res = combineGates(checks);
  for (const c of res.checks) {
    console.log(`${c.passed ? "PASS" : "FAIL"}  ${c.name}: ${c.detail}`);
  }
  return res.passed;
}

function sanitizeBranchSuffix(raw) {
  return String(raw)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "run";
}

function gitRun(args, cwd) {
  return execFileSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...(cwd ? { cwd } : {}),
  }).trim();
}

function prepareWorkspace(wf, runId, dryRun, config) {
  const ws = resolveWorkspaceConfig(wf, config);
  const repoDir = resolve(config?.repoDir ?? ".");
  if (ws.mode === "shared") return null;

  const branch = `${ws.branchPrefix}${sanitizeBranchSuffix(runId)}`;
  const runDir = resolve(config.runsDir ?? DEFAULT_RUNS_DIR, runId);

  if (ws.mode === "worktree") {
    const workDir = join(runDir, "worktree");
    if (dryRun) {
      return { mode: "worktree", workDir: repoDir, plannedWorkDir: workDir, branch, baseRef: ws.baseRef, cleanup: ws.cleanup, dryRun: true };
    }
    mkdirSync(runDir, { recursive: true });
    gitRun(["worktree", "add", "-b", branch, workDir, ws.baseRef], repoDir);
    return { mode: "worktree", workDir, repoDir, branch, baseRef: ws.baseRef, cleanup: ws.cleanup };
  }

  // mode === "branch"
  if (dryRun) {
    return { mode: "branch", workDir: repoDir, branch, baseRef: ws.baseRef, cleanup: ws.cleanup, dryRun: true };
  }
  gitRun(["checkout", "-b", branch, ws.baseRef], repoDir);
  return { mode: "branch", workDir: repoDir, repoDir, branch, baseRef: ws.baseRef, cleanup: ws.cleanup };
}

/**
 * Safely clean up an isolated git worktree/branch only when cleanup === "merged-only",
 * the worktree is clean, and its branch is already an ancestor of baseRef.
 * Never force-deletes unmerged work.
 */
export function cleanupWorkspace(wf, manifest, config = loadConfig()) {
  const ws = manifest?.workspace;
  if (!ws || ws.mode !== "worktree" || ws.dryRun || ws.cleanup !== "merged-only") {
    return { cleaned: false, reason: "skipped" };
  }
  if (!existsSync(ws.workDir)) {
    return { cleaned: false, reason: "missing" };
  }
  const repoDir = ws.repoDir ?? resolve(config?.repoDir ?? ".");
  try {
    const dirty = gitRun(["status", "--porcelain"], ws.workDir);
    if (dirty) {
      traceEvent(config, manifest, {
        eventType: "workspace.kept",
        timestamp: nowIso(),
        detail: { reason: "dirty", workDir: ws.workDir, branch: ws.branch },
      });
      return { cleaned: false, reason: "dirty" };
    }
    execFileSync("git", ["merge-base", "--is-ancestor", ws.branch, ws.baseRef], {
      cwd: repoDir,
      stdio: ["ignore", "ignore", "ignore"],
    });
  } catch {
    traceEvent(config, manifest, {
      eventType: "workspace.kept",
      timestamp: nowIso(),
      detail: { reason: "unmerged", workDir: ws.workDir, branch: ws.branch, baseRef: ws.baseRef },
    });
    return { cleaned: false, reason: "unmerged" };
  }

  gitRun(["worktree", "remove", ws.workDir], repoDir);
  gitRun(["branch", "-d", ws.branch], repoDir);
  traceEvent(config, manifest, {
    eventType: "workspace.cleaned",
    timestamp: nowIso(),
    detail: { workDir: ws.workDir, branch: ws.branch },
  });
  return { cleaned: true, reason: "merged" };
}

/** Check whether a new run of wf is allowed under its concurrency policy and itemKey dedupe. */
export function checkConcurrency(wf, config = loadConfig(), { itemKey = null, excludeRunId = null } = {}) {
  const { policy, maxConcurrent, countPaused } = resolveConcurrency(wf, config);
  const runs = listRuns(config).filter((m) => m.workflow === wf.name && m.runId !== excludeRunId);
  const runningRuns = runs.filter((m) => m.status === "running" || m.status === "waiting_for_llm");
  const pausedRuns = runs.filter((m) => m.status === "needs_input");
  const activeRuns = countPaused ? [...runningRuns, ...pausedRuns] : runningRuns;

  if (itemKey) {
    const duplicate = [...runningRuns, ...pausedRuns].find((m) => m.itemKey === itemKey);
    if (duplicate) {
      return {
        allowed: false,
        policy,
        maxConcurrent,
        countPaused,
        activeRuns: activeRuns.map((m) => m.runId),
        pausedRuns: pausedRuns.map((m) => m.runId),
        reason: "duplicate_item",
        duplicateRunId: duplicate.runId,
        itemKey,
      };
    }
  }

  const allowed = activeRuns.length < maxConcurrent;
  return {
    allowed,
    policy,
    maxConcurrent,
    countPaused,
    activeRuns: activeRuns.map((m) => m.runId),
    pausedRuns: pausedRuns.map((m) => m.runId),
    reason: allowed ? null : "max_concurrent",
  };
}

/** Check daily run cap, cooldown, and consecutive-failure circuit breaker using traces.sqlite. */
export function checkLimits(wf, config = loadConfig(), { now = Date.now(), trigger = "queue", record = true } = {}) {
  const limits = resolveLimits(wf, config);
  const stats = getWorkflowLimitStats(config, wf.name, { now });
  const timestamp = new Date(now).toISOString();

  if (limits.maxConsecutiveFailures != null && limits.maxConsecutiveFailures > 0 && stats.consecutiveFailures >= limits.maxConsecutiveFailures) {
    const escalation = resolveEscalation(wf, undefined, trigger, config);
    if (record) {
      traceFactoryEvent(config, {
        workflow: wf.name,
        eventType: "limit.circuit_breaker",
        timestamp,
        detail: { consecutiveFailures: stats.consecutiveFailures, maxConsecutiveFailures: limits.maxConsecutiveFailures, trigger, escalation },
      });
    }
    return {
      allowed: false,
      reason: "circuit_breaker",
      consecutiveFailures: stats.consecutiveFailures,
      maxConsecutiveFailures: limits.maxConsecutiveFailures,
      escalation,
      stats,
    };
  }

  if (limits.maxRunsPerDay != null && limits.maxRunsPerDay > 0 && stats.runsToday >= limits.maxRunsPerDay) {
    if (record) {
      traceFactoryEvent(config, {
        workflow: wf.name,
        eventType: "limit.daily_cap",
        timestamp,
        detail: { runsToday: stats.runsToday, maxRunsPerDay: limits.maxRunsPerDay },
      });
    }
    return {
      allowed: false,
      reason: "daily_cap",
      runsToday: stats.runsToday,
      maxRunsPerDay: limits.maxRunsPerDay,
      stats,
    };
  }

  if (limits.cooldownSeconds != null && limits.cooldownSeconds > 0 && stats.lastStartedAt) {
    const elapsedSec = (now - Date.parse(stats.lastStartedAt)) / 1000;
    if (Number.isFinite(elapsedSec) && elapsedSec < limits.cooldownSeconds) {
      const remainingSeconds = Math.ceil(limits.cooldownSeconds - elapsedSec);
      if (record) {
        traceFactoryEvent(config, {
          workflow: wf.name,
          eventType: "limit.cooldown",
          timestamp,
          detail: { remainingSeconds, cooldownSeconds: limits.cooldownSeconds, lastStartedAt: stats.lastStartedAt },
        });
      }
      return {
        allowed: false,
        reason: "cooldown",
        remainingSeconds,
        cooldownSeconds: limits.cooldownSeconds,
        stats,
      };
    }
  }

  return { allowed: true, reason: null, stats };
}

/** Create a new run folder + manifest and return the manifest. */
export function startRun(wf, dryRun, config = loadConfig()) {
  const runId = makeRunId(wf.name);
  const startedAt = nowIso();
  const trigger = normalizeTrigger(config?.trigger ?? process.env.AGENT_WORKFLOW_TRIGGER);
  const runner = config?.runner ?? process.env.AGENT_WORKFLOW_RUNNER ?? undefined;
  const gitSha = detectGitSha() ?? undefined;
  const workspace = prepareWorkspace(wf, runId, dryRun, config);

  let inputArtifact;
  if (config?.inputPath) {
    const sourcePath = resolve(config.inputPath);
    if (!existsSync(sourcePath)) {
      throw new Error(`Input file not found: ${sourcePath}`);
    }
    const parsed = JSON.parse(readFileSync(sourcePath, "utf8"));
    const targetName = wf.steps[0]?.inputFiles?.[0] ?? wf.steps[0]?.inputFile ?? "event.json";
    if (/[\\/]/.test(targetName) || targetName === "." || targetName === "..") {
      throw new Error(`Invalid input artifact name: ${targetName}`);
    }
    const runDir = resolve(config.runsDir ?? DEFAULT_RUNS_DIR, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, targetName), JSON.stringify(parsed, null, 2) + "\n");
    inputArtifact = targetName;
  }

  const manifest = {
    runId,
    workflow: wf.name,
    status: "running",
    dryRun,
    trigger,
    ...(workspace ? { workspace } : {}),
    ...(inputArtifact ? { inputArtifact } : {}),
    ...(runner ? { runner } : {}),
    ...(gitSha ? { gitSha } : {}),
    startedAt,
    updatedAt: startedAt,
    currentStepIndex: 0,
    completedSteps: [],
    envelopes: {},
  };
  saveManifest(config, manifest);
  traceRunStarted(config, manifest, {
    ...(inputArtifact ? { inputArtifact } : {}),
    ...(workspace ? { workspace: { mode: workspace.mode, branch: workspace.branch, baseRef: workspace.baseRef } } : {}),
  });
  if (workspace && !workspace.dryRun) {
    traceEvent(config, manifest, {
      eventType: "workspace.created",
      timestamp: startedAt,
      detail: { mode: workspace.mode, workDir: workspace.workDir, branch: workspace.branch, baseRef: workspace.baseRef },
    });
  }
  return manifest;
}

async function runStepGate(step, ctx) {
  const checks = [];
  if (step.outputFile) {
    checks.push(checkJsonFields(join(ctx.runDir, step.outputFile), step.requiredFields ?? []));
  }
  if (Array.isArray(step.gates) && step.gates.length > 0) {
    const declarative = evaluateDeclarativeGates(step.gates, ctx, step);
    checks.push(...declarative.checks);
  }
  if (step.gate) {
    const custom = await step.gate(ctx);
    checks.push(...custom.checks);
  }
  return checks;
}

/** Advance a run deterministically until the next LLM step, needs_input, noop, failure, or completion. */
export async function advanceRun(wf, runId, config = loadConfig()) {
  const manifest = loadManifest(config, runId);
  if (manifest.status === "needs_input" || manifest.status === "done" || manifest.status === "noop") return manifest;

  while (manifest.currentStepIndex < wf.steps.length) {
    const step = wf.steps[manifest.currentStepIndex];
    const ctx = makeContext(config, manifest, wf, step);

    if (stepKind(step) === "llm") {
      const promptPath = resolvePromptPath(wf, step);
      const declaredInputs = step.inputFiles ?? (step.inputFile ? [step.inputFile] : []);
      const inputPaths = declaredInputs.map((f) => join(ctx.runDir, f));
      const inputPath = inputPaths[0] ?? null;
      const outputPath = step.outputFile ? join(ctx.runDir, step.outputFile) : null;
      const inputChars = fileCharCount(promptPath) + inputPaths.reduce((sum, p) => sum + fileCharCount(p), 0);
      const { model } = resolveUsage(config);
      const startedAt = nowIso();
      manifest.status = "waiting_for_llm";
      saveManifest(config, manifest);
      traceStepStart(config, manifest, {
        stepId: step.id,
        kind: "llm",
        status: "waiting_for_llm",
        startedAt,
        artifactPath: outputPath,
        inputChars,
        model,
        detail: { promptFile: promptPath ? relative(resolve("."), promptPath) : null, inputChars },
      });
      traceRunUpdated(config, manifest);
      await pushRunTrace(config, manifest.runId);
      console.log(
        JSON.stringify(
          {
            action: "RUN_LLM_STEP",
            runId: manifest.runId,
            workflow: wf.name,
            step: step.id,
            description: step.description,
            promptFile: promptPath ? relative(resolve("."), promptPath) : null,
            inputPath,
            ...(inputPaths.length > 1 ? { inputPaths } : {}),
            outputPath,
            ...(manifest.workspace ? { workDir: ctx.workDir, branch: ctx.branch } : {}),
            humanInput: ctx.humanInput,
            requiredFields: step.requiredFields ?? [],
            nextCommand: `npx agent-workflow gate ${step.id} ${manifest.runId}`,
          },
          null,
          2,
        ),
      );
      return manifest;
    }

    const stepStartedAt = nowIso();
    const outputPath = step.outputFile ? join(ctx.runDir, step.outputFile) : null;
    const started = traceStepStart(config, manifest, {
      stepId: step.id,
      kind: "code",
      status: "running",
      startedAt: stepStartedAt,
      artifactPath: outputPath,
    });

    let result;
    try {
      result = await step.run(ctx);
    } catch (error) {
      const endedAt = nowIso();
      const message = error instanceof Error ? error.message : String(error);
      manifest.status = "failed";
      saveManifest(config, manifest);
      traceStepFinish(config, manifest, {
        stepId: step.id,
        attemptId: started?.attemptId,
        kind: "code",
        status: "fail",
        endedAt,
        summary: message,
        artifactPath: outputPath,
      });
      traceEvent(config, manifest, {
        stepId: step.id,
        eventType: "step.failed",
        timestamp: endedAt,
        detail: { error: message },
      });
      traceEvent(config, manifest, {
        eventType: "run.failed",
        timestamp: endedAt,
        detail: { step: step.id, error: message },
      });
      traceRunUpdated(config, manifest, { endedAt, error: message });
      await pushRunTrace(config, manifest.runId);
      throw error;
    }

    const envelope = { ...result, step: step.id, timestamp: nowIso() };
    envelope.evidence ??= [];

    if (envelope.status === "noop") {
      manifest.status = "noop";
      manifest.envelopes[step.id] = envelope;
      saveManifest(config, manifest);
      traceStepFinish(config, manifest, {
        stepId: step.id,
        attemptId: started?.attemptId,
        kind: "code",
        status: "noop",
        endedAt: envelope.timestamp,
        summary: envelope.summary,
        artifactPath: outputPath,
      });
      traceEvent(config, manifest, {
        stepId: step.id,
        eventType: "run.noop",
        timestamp: envelope.timestamp,
        detail: { summary: envelope.summary },
      });
      traceRunUpdated(config, manifest, { endedAt: envelope.timestamp, error: null });
      cleanupWorkspace(wf, manifest, config);
      await pushRunTrace(config, manifest.runId);
      console.log(
        JSON.stringify(
          { action: "WORKFLOW_NOOP", runId: manifest.runId, workflow: wf.name, step: step.id, summary: envelope.summary },
          null,
          2,
        ),
      );
      return manifest;
    }

    const claimedKey = envelope.itemKey ?? envelope.data?.itemKey;
    if (claimedKey && !manifest.itemKey) {
      const dupCheck = checkConcurrency(wf, config, { itemKey: String(claimedKey), excludeRunId: manifest.runId });
      if (!dupCheck.allowed && dupCheck.reason === "duplicate_item") {
        envelope.status = "fail";
        envelope.summary = `Item "${claimedKey}" is already claimed by active run ${dupCheck.duplicateRunId}`;
      } else {
        manifest.itemKey = String(claimedKey);
      }
    }

    if (envelope.status === "needs_input") {
      manifest.status = "needs_input";
      manifest.envelopes[step.id] = envelope;
      saveManifest(config, manifest);
      traceStepFinish(config, manifest, {
        stepId: step.id,
        attemptId: started?.attemptId,
        kind: "code",
        status: "needs_input",
        endedAt: envelope.timestamp,
        summary: envelope.summary,
        artifactPath: outputPath,
      });
      traceEvent(config, manifest, {
        stepId: step.id,
        eventType: "step.needs_input",
        timestamp: envelope.timestamp,
        detail: {
          summary: envelope.summary,
          question: envelope.nextAction ?? envelope.summary,
          trigger: ctx.trigger,
          escalation: ctx.escalation,
        },
      });
      traceRunUpdated(config, manifest);
      await pushRunTrace(config, manifest.runId);
      console.log(
        JSON.stringify(
          {
            action: "NEEDS_INPUT",
            runId: manifest.runId,
            step: step.id,
            trigger: ctx.trigger,
            escalation: ctx.escalation,
            summary: envelope.summary,
            nextAction: envelope.nextAction ?? "Wait for human input, then record it with `npx agent-workflow answer <runId> <answerFile>` and resume with `next`.",
          },
          null,
          2,
        ),
      );
      return manifest;
    }

    const checks = await runStepGate(step, ctx);
    const gate = combineGates(checks);
    if (envelope.status === "fail" || !gate.passed) {
      envelope.status = "fail";
      envelope.evidence.push(...checks.map((c) => `${c.passed ? "PASS" : "FAIL"} ${c.name}: ${c.detail}`));
      manifest.status = "failed";
      manifest.envelopes[step.id] = envelope;
      saveManifest(config, manifest);
      if (!gate.passed) {
        traceEvent(config, manifest, {
          stepId: step.id,
          eventType: "gate.failed",
          timestamp: envelope.timestamp,
          detail: { checks },
        });
      }
      traceStepFinish(config, manifest, {
        stepId: step.id,
        attemptId: started?.attemptId,
        kind: "code",
        status: "fail",
        endedAt: envelope.timestamp,
        summary: envelope.summary,
        artifactPath: outputPath,
      });
      traceEvent(config, manifest, {
        stepId: step.id,
        eventType: "step.failed",
        timestamp: envelope.timestamp,
        detail: { summary: envelope.summary, checks },
      });
      traceEvent(config, manifest, {
        eventType: "run.failed",
        timestamp: envelope.timestamp,
        detail: { step: step.id, summary: envelope.summary },
      });
      traceRunUpdated(config, manifest, { endedAt: envelope.timestamp, error: envelope.summary });
      await pushRunTrace(config, manifest.runId);
      console.error(JSON.stringify({ action: "STEP_FAILED", runId: manifest.runId, step: step.id, envelope }, null, 2));
      process.exitCode = 1;
      return manifest;
    }

    envelope.evidence.push(...checks.map((c) => `PASS ${c.name}: ${c.detail}`));
    manifest.envelopes[step.id] = envelope;
    manifest.completedSteps.push(step.id);
    manifest.currentStepIndex += 1;
    saveManifest(config, manifest);
    if (checks.length > 0) {
      traceEvent(config, manifest, {
        stepId: step.id,
        eventType: "gate.passed",
        timestamp: envelope.timestamp,
        detail: { checks },
      });
    }
    const finished = traceStepFinish(config, manifest, {
      stepId: step.id,
      attemptId: started?.attemptId,
      kind: "code",
      status: "pass",
      endedAt: envelope.timestamp,
      summary: envelope.summary,
      artifactPath: outputPath,
    });
    traceEvent(config, manifest, {
      stepId: step.id,
      eventType: "step.completed",
      timestamp: envelope.timestamp,
      detail: { status: "pass", summary: envelope.summary, durationMs: finished?.durationMs ?? null },
    });
    traceRunUpdated(config, manifest);
    console.log(`PASS  [${step.id}] ${envelope.summary}`);
  }

  const endedAt = nowIso();
  manifest.status = "done";
  saveManifest(config, manifest);
  traceRunUpdated(config, manifest, { endedAt, error: null });
  traceEvent(config, manifest, {
    eventType: "run.done",
    timestamp: endedAt,
    detail: { completedSteps: manifest.completedSteps },
  });
  cleanupWorkspace(wf, manifest, config);
  await pushRunTrace(config, manifest.runId);
  console.log(
    JSON.stringify(
      { action: "WORKFLOW_DONE", runId: manifest.runId, workflow: wf.name, completedSteps: manifest.completedSteps },
      null,
      2,
    ),
  );
  return manifest;
}

/** Verify an LLM step's output deterministically, record its envelope, and advance. */
export async function verifyLlmGate(wf, stepId, runId, config = loadConfig()) {
  const manifest = loadManifest(config, runId);
  const step = wf.steps[manifest.currentStepIndex];

  if (!step || step.id !== stepId) {
    throw new Error(`Expected current step "${step?.id ?? "none"}", got "${stepId}". Cannot skip steps.`);
  }

  if (manifest.status !== "waiting_for_llm" || stepKind(step) !== "llm") {
    throw new Error("Run is not waiting for LLM output. Use next to resume after recording human input.");
  }
  const ctx = makeContext(config, manifest, wf, step);
  const outputPath = step.outputFile ? join(ctx.runDir, step.outputFile) : null;
  const outputChars = outputPath && existsSync(outputPath) ? fileCharCount(outputPath) : null;
  const usage = resolveUsage(config);
  const checks = await runStepGate(step, ctx);
  const gate = combineGates(checks);

  if (!gate.passed) {
    const failedAt = nowIso();
    const failedSummary = checks
      .filter((c) => !c.passed)
      .map((c) => `${c.name}: ${c.detail}`)
      .join("; ");
    traceStepFinish(config, manifest, {
      stepId: step.id,
      kind: "llm",
      status: "fail",
      endedAt: failedAt,
      summary: failedSummary || "Gate failed",
      artifactPath: outputPath,
      outputChars,
      ...usage,
    });
    traceEvent(config, manifest, {
      stepId: step.id,
      eventType: "gate.failed",
      timestamp: failedAt,
      detail: { checks },
    });
    traceRunUpdated(config, manifest);
    await pushRunTrace(config, manifest.runId);
    console.error(JSON.stringify({ action: "GATE_FAILED", runId, step: stepId, checks }, null, 2));
    process.exitCode = 1;
    return manifest;
  }

  const output = step.outputFile ? ctx.readArtifact(step.outputFile) : {};
  const needsInput = output.status === "needs_input";
  const isNoop = output.status === "noop";

  const envelope = {
    step: step.id,
    status: needsInput ? "needs_input" : isNoop ? "noop" : "pass",
    summary: String(output.summary ?? `Completed LLM step ${step.id}`),
    data: output,
    evidence: checks.map((c) => `PASS ${c.name}: ${c.detail}`),
    nextAction: typeof output.question === "string" ? output.question : undefined,
    timestamp: nowIso(),
  };

  manifest.envelopes[step.id] = envelope;
  traceEvent(config, manifest, {
    stepId: step.id,
    eventType: "gate.passed",
    timestamp: envelope.timestamp,
    detail: { checks },
  });
  const finished = traceStepFinish(config, manifest, {
    stepId: step.id,
    kind: "llm",
    status: envelope.status,
    endedAt: envelope.timestamp,
    summary: envelope.summary,
    artifactPath: outputPath,
    outputChars,
    ...usage,
  });

  if (isNoop) {
    manifest.status = "noop";
    saveManifest(config, manifest);
    traceEvent(config, manifest, {
      stepId: step.id,
      eventType: "run.noop",
      timestamp: envelope.timestamp,
      detail: { summary: envelope.summary },
    });
    traceRunUpdated(config, manifest, { endedAt: envelope.timestamp, error: null });
    cleanupWorkspace(wf, manifest, config);
    await pushRunTrace(config, manifest.runId);
    console.log(
      JSON.stringify(
        { action: "WORKFLOW_NOOP", runId, workflow: wf.name, step: step.id, summary: envelope.summary },
        null,
        2,
      ),
    );
    return manifest;
  }

  if (needsInput) {
    manifest.status = "needs_input";
    saveManifest(config, manifest);
    traceEvent(config, manifest, {
      stepId: step.id,
      eventType: "step.needs_input",
      timestamp: envelope.timestamp,
      detail: {
        summary: envelope.summary,
        question: envelope.nextAction,
        trigger: ctx.trigger,
        escalation: ctx.escalation,
      },
    });
    traceRunUpdated(config, manifest);
    await pushRunTrace(config, manifest.runId);
    console.log(
      JSON.stringify(
        {
          action: "NEEDS_INPUT",
          runId,
          step: step.id,
          trigger: ctx.trigger,
          escalation: ctx.escalation,
          question: envelope.nextAction,
        },
        null,
        2,
      ),
    );
    return manifest;
  }

  manifest.completedSteps.push(step.id);
  manifest.currentStepIndex += 1;
  manifest.status = "running";
  saveManifest(config, manifest);
  traceEvent(config, manifest, {
    stepId: step.id,
    eventType: "step.completed",
    timestamp: envelope.timestamp,
    detail: { status: "pass", summary: envelope.summary, durationMs: finished?.durationMs ?? null },
  });
  traceRunUpdated(config, manifest);
  console.log(`GATE PASS  [${step.id}] ${envelope.summary}`);

  return advanceRun(wf, runId, config);
}

/** List recent runs from runsDir. */
export function listRuns(config = loadConfig()) {
  const dir = resolve(config.runsDir ?? DEFAULT_RUNS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .reverse()
    .map((id) => {
      try {
        return loadManifest(config, id);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

const TERMINAL_STATUSES = new Set(["done", "failed", "noop"]);

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Deterministic factory loop: drains a backlog/queue workflow while enforcing
 * concurrency, limits (daily cap, cooldown, circuit breaker), and workspace isolation.
 * Hands off to the host agent whenever a prompt step or escalation is reached.
 */
export async function runFactoryLoop(wf, options = {}, config = loadConfig()) {
  const dryRun = Boolean(options.dryRun);
  const trigger = normalizeTrigger(options.trigger ?? "queue");
  const queueTrigger = wf.triggers?.find((t) => t?.type === "queue");
  const stopWhenEmpty = options.watch ? false : (queueTrigger?.stopWhenEmpty ?? true);
  const pollSeconds = Number(options.pollSeconds ?? queueTrigger?.pollSeconds ?? 60);
  const maxRuns = options.maxRuns != null ? Math.max(1, Number(options.maxRuns)) : 100;
  const runConfig = { ...config, trigger };

  const runs = [];
  let iterations = 0;

  while (iterations < maxRuns) {
    const limitCheck = checkLimits(wf, runConfig, { trigger });
    if (!limitCheck.allowed) {
      if (limitCheck.reason === "circuit_breaker") {
        const out = {
          action: "FACTORY_PAUSED",
          workflow: wf.name,
          reason: "circuit_breaker",
          consecutiveFailures: limitCheck.consecutiveFailures,
          maxConsecutiveFailures: limitCheck.maxConsecutiveFailures,
          trigger,
          escalation: limitCheck.escalation,
          runs,
        };
        console.error(JSON.stringify(out, null, 2));
        process.exitCode = 1;
        return out;
      }
      if (limitCheck.reason === "cooldown" && options.watch) {
        await sleepMs(Math.max(1, limitCheck.remainingSeconds) * 1000);
        continue;
      }
      const out = {
        action: "FACTORY_LIMIT",
        workflow: wf.name,
        reason: limitCheck.reason,
        ...(limitCheck.runsToday != null ? { runsToday: limitCheck.runsToday, maxRunsPerDay: limitCheck.maxRunsPerDay } : {}),
        ...(limitCheck.remainingSeconds != null ? { remainingSeconds: limitCheck.remainingSeconds, cooldownSeconds: limitCheck.cooldownSeconds } : {}),
        runs,
      };
      console.log(JSON.stringify(out, null, 2));
      return out;
    }

    const concCheck = checkConcurrency(wf, runConfig);
    if (!concCheck.allowed) {
      const eventType = concCheck.policy === "queue" ? "concurrency.queued" : "concurrency.skipped";
      traceFactoryEvent(runConfig, {
        workflow: wf.name,
        eventType,
        detail: { policy: concCheck.policy, activeRuns: concCheck.activeRuns, maxConcurrent: concCheck.maxConcurrent },
      });
      if (concCheck.policy === "queue" && options.watch) {
        await sleepMs(Math.max(1, pollSeconds) * 1000);
        continue;
      }
      const out = {
        action: "FACTORY_BUSY",
        workflow: wf.name,
        policy: concCheck.policy,
        activeRuns: concCheck.activeRuns,
        maxConcurrent: concCheck.maxConcurrent,
        runs,
      };
      console.log(JSON.stringify(out, null, 2));
      return out;
    }

    const started = startRun(wf, dryRun, runConfig);
    const manifest = await advanceRun(wf, started.runId, runConfig);
    runs.push({ runId: manifest.runId, status: manifest.status, ...(manifest.itemKey ? { itemKey: manifest.itemKey } : {}) });
    iterations += 1;

    if (manifest.status === "waiting_for_llm" || manifest.status === "needs_input") {
      return { action: manifest.status === "waiting_for_llm" ? "RUN_LLM_STEP" : "NEEDS_INPUT", workflow: wf.name, runId: manifest.runId, runs };
    }

    if (manifest.status === "noop") {
      if (!stopWhenEmpty && options.watch && iterations < maxRuns) {
        await sleepMs(Math.max(1, pollSeconds) * 1000);
        continue;
      }
      const out = { action: "FACTORY_IDLE", workflow: wf.name, reason: "queue_empty", runs };
      console.log(JSON.stringify(out, null, 2));
      return out;
    }

    // Reset exitCode from a failed run so the loop can evaluate maxConsecutiveFailures on the next tick
    if (manifest.status === "failed") {
      process.exitCode = 0;
    }
  }

  const out = { action: "FACTORY_STOPPED", workflow: wf.name, reason: "max_runs", runs };
  console.log(JSON.stringify(out, null, 2));
  return out;
}

/**
 * Remove old completed/failed run artifact folders from runsDir while keeping
 * active runs and traces.sqlite intact.
 */
export function pruneRuns(
  config = loadConfig(),
  { keepDays, keep, stray = false, dryRun = false, now = Date.now() } = {},
) {
  const dir = resolve(config.runsDir ?? DEFAULT_RUNS_DIR);
  if (!existsSync(dir)) {
    return { dryRun: Boolean(dryRun), removed: [], strayRemoved: [], kept: [], activeSkipped: [] };
  }

  const hasRetention = keepDays != null || keep != null;
  const effectiveKeepDays = !hasRetention && !stray ? 30 : keepDays;
  const cutoffMs = effectiveKeepDays != null ? now - effectiveKeepDays * 86_400_000 : null;

  const terminal = [];
  const activeSkipped = [];
  const strayDirs = [];

  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (!statSync(full).isDirectory()) continue;
    const mPath = join(full, "manifest.json");
    if (!existsSync(mPath)) {
      strayDirs.push({ name: entry, path: full });
      continue;
    }
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(mPath, "utf8"));
    } catch {
      strayDirs.push({ name: entry, path: full });
      continue;
    }
    if (!TERMINAL_STATUSES.has(manifest.status)) {
      activeSkipped.push(entry);
      continue;
    }
    if (manifest.workspace?.mode === "worktree" && !manifest.workspace.dryRun && existsSync(manifest.workspace.workDir)) {
      activeSkipped.push(entry);
      continue;
    }
    const ts = Date.parse(manifest.updatedAt ?? manifest.startedAt);
    const sortMs = Number.isFinite(ts) ? ts : statSync(full).mtimeMs;
    terminal.push({ name: entry, path: full, sortMs });
  }

  // Newest first
  terminal.sort((a, b) => b.sortMs - a.sortMs || b.name.localeCompare(a.name));

  const removed = [];
  const kept = [];

  terminal.forEach((item, index) => {
    let shouldKeep = true;
    if (keep != null && cutoffMs != null) {
      shouldKeep = index < keep || item.sortMs >= cutoffMs;
    } else if (keep != null) {
      shouldKeep = index < keep;
    } else if (cutoffMs != null) {
      shouldKeep = item.sortMs >= cutoffMs;
    }

    if (shouldKeep) {
      kept.push(item.name);
    } else {
      if (!dryRun) rmSync(item.path, { recursive: true, force: true });
      removed.push(item.name);
    }
  });

  const strayRemoved = [];
  if (stray) {
    for (const s of strayDirs) {
      if (!dryRun) rmSync(s.path, { recursive: true, force: true });
      strayRemoved.push(s.name);
    }
  }

  return { dryRun: Boolean(dryRun), removed, strayRemoved, kept, activeSkipped };
}
