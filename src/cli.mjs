#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  advanceRun,
  checkConcurrency,
  checkLimits,
  listRuns,
  loadConfig,
  loadManifest,
  loadWorkflows,
  pruneRuns,
  runDoctor,
  runFactoryLoop,
  recordHumanInput,
  startRun,
  stepKind,
  verifyLlmGate,
} from "./runner.mjs";
import { exportRunTrace, getRunTrace, listTraceRuns, pushRunTrace, traceFactoryEvent } from "./trace.mjs";
import { evaluateDueWorkflows } from "./due.mjs";
import { createViewerServer, openViewerStore } from "./viewer.mjs";

const STARTER_AGENTS_MD = `# Agent Workflow Loop

You are the runtime for this repository. Code owns deterministic steps, gates, and trace state; you perform \`prompt\` steps and follow the CLI handoffs.

## Ephemeral runner and dispatcher
- Treat the runner as ephemeral and disposable. Every run must work from a brand-new chat, agent, or sandbox with zero local disk history.
- Local \`workflows/.runs/\` files are scratch space only. Derive watermarks, deduplication, and state checks from external systems of record (Slack history, GitHub issues or PRs, Notion, email, etc.).
- Use zero-token triggers: prefer webhooks or code checks that exit with 0 LLM tokens when nothing is due or new. Keep mechanical work in code steps and save LLM tokens for judgment.
- Keep this repo as the single source of truth: host trigger scripts should read schedules and config from this repo at runtime instead of hardcoding them.
- On a scheduled heartbeat tick (for example, one hourly routine for the whole repo), run \`npx agent-workflow due --json\` to see which workflows are due by schedule or \`mode: poll\` event trigger, and start only those workflows.
- If a triggered run checks its sources and finds nothing new or nothing clearing the bar, exit silently as a \`noop\` without notifying the user.
- Local \`workflows/.runs/traces.sqlite\` disappears with an ephemeral runner. If \`workflows/config.json\` sets \`traceWebhook\`, the runner exports each run's trace automatically; never put the webhook token in the repo.

## How to run
1. Run \`npx agent-workflow doctor\` first. Stop if any check fails.
2. Start a run with fresh context: \`npx agent-workflow start <workflow>\`.
   - Infer the trigger automatically from how you were invoked: use \`--trigger schedule\` for background/scheduled runs, \`--trigger event --input <file>\` for event-triggered runs, and default \`manual\` when a user invoked you interactively.
   - Pass \`--dry\` for a preview without external side effects.
3. Follow the JSON action printed by the CLI:
   - \`RUN_LLM_STEP\`: read \`promptFile\` and \`inputPath\`, do the judgment work, write valid JSON with \`requiredFields\` to \`outputPath\`, then run \`nextCommand\` (\`npx agent-workflow gate <step> <runId>\`). Pass \`--model\`, \`--input-tokens\`, \`--output-tokens\`, and \`--cost-usd\` if your runtime reports exact usage.
   - \`NEEDS_INPUT\`: deliver the question and any review artifact through the resolved \`escalation\` channel for this run's \`trigger\` mode (or ask the user where escalations should go if none is configured), then stop. Record their response with \`npx agent-workflow answer <runId> <answerFile>\` and resume with \`npx agent-workflow next <runId>\`.
   - \`GATE_FAILED\`: fix the failing checks and re-run \`gate\`.
   - \`WORKFLOW_DONE\`: summarize the result and finish (or stay silent for a \`noop\` run).
4. \`workflows/.runs/\` is owned by the runner. Never create ad-hoc folders inside \`workflows/.runs/\`. Put throwaway dev previews in \`/tmp\` and verify changes with a real \`npx agent-workflow start <workflow> --dry\` run.
5. Inspect run history, durations, retries, and token/cost traces with \`npx agent-workflow runs\` and \`npx agent-workflow trace <runId>\`.
`;

const STARTER_GITIGNORE = `node_modules/
workflows/.runs/
.env
.env.*
`;

const args = process.argv.slice(2);
const dryRun = args.includes("--dry");
const jsonOutput = args.includes("--json");
const strayFlag = args.includes("--stray");
const allFlag = args.includes("--all");
const exportFlag = args.includes("--export");
const watchFlag = args.includes("--watch");

function flagValue(name) {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

const valuedFlags = new Set([
  "--workflows-dir",
  "--workflow",
  "--limit",
  "--trigger",
  "--input",
  "--keep-days",
  "--keep",
  "--model",
  "--input-tokens",
  "--output-tokens",
  "--cost-usd",
  "--now",
  "--window-minutes",
  "--url",
  "--project",
  "--port",
  "--max-runs",
  "--poll-seconds",
]);
const workflowsDirOverride = flagValue("--workflows-dir");
const workflowFilter = flagValue("--workflow");
const triggerOverride = flagValue("--trigger");
const inputPathOverride = flagValue("--input");
const limitRaw = flagValue("--limit");
const limitValue = limitRaw ? Math.max(1, Number.parseInt(limitRaw, 10) || 20) : 20;
const keepDaysRaw = flagValue("--keep-days");
const keepRaw = flagValue("--keep");
const modelFlag = flagValue("--model");
const inputTokensRaw = flagValue("--input-tokens");
const outputTokensRaw = flagValue("--output-tokens");
const costUsdRaw = flagValue("--cost-usd");
const nowFlag = flagValue("--now");
const windowMinutesRaw = flagValue("--window-minutes");
const urlFlag = flagValue("--url");
const projectFlag = flagValue("--project");
const maxRunsRaw = flagValue("--max-runs");
const pollSecondsRaw = flagValue("--poll-seconds");

function parseNonNegNumber(raw, flagName) {
  if (raw == null) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    console.error(`Invalid ${flagName} value "${raw}". Expected a non-negative number.`);
    process.exit(2);
  }
  return n;
}

const positional = [];
for (let i = 0; i < args.length; i++) {
  if (valuedFlags.has(args[i])) {
    i++;
    continue;
  }
  if (args[i].startsWith("--")) continue;
  positional.push(args[i]);
}

const [cmd, arg1, arg2] = positional;

function formatDuration(ms) {
  if (ms == null) return "-";
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

function usage() {
  console.error(`Usage:
  agent-workflow init [targetDir]                  Scaffold minimal AGENTS.md, workflows/, and .gitignore (never overwrites existing files)
  agent-workflow doctor [--workflows-dir <dir>]    Run deterministic preflight checks
  agent-workflow list   [--workflows-dir <dir>]    List available workflows
  agent-workflow due    [--now <iso>] [--window-minutes <n>] [--json]  List workflows due in the current window (schedules + polling event triggers)
  agent-workflow start  [workflow] [--dry] [--trigger <manual|schedule|event|queue>] [--input <file>]  Start a run and advance until the first LLM step or completion
  agent-workflow loop   [workflow] [--dry] [--max-runs <n>] [--watch] [--poll-seconds <n>] [--trigger <queue|manual|schedule|event>]  Drain a continuous/queue workflow safely with concurrency, limits, and workspace isolation
  agent-workflow answer <runId> <answerFile>       Record a human response from a UTF-8 text file
  agent-workflow next   <runId>                    Resume an existing run
  agent-workflow gate   <stepId> <runId>           Verify an LLM step's output artifact and continue
  agent-workflow status [runId]                    Show status of one run or list recent runs
  agent-workflow runs   [--workflow <name>] [--limit <n>] [--json]  List recorded runs from the trace database
  agent-workflow trace  <runId> [--json|--export]  Show step attempts, durations, and events for a run (--export prints the portable trace document)
  agent-workflow push-trace [runId] [--all] [--url <url>] [--project <name>] [--json]  Send trace document(s) to the configured traceWebhook
  agent-workflow prune  [--keep-days <n>] [--keep <n>] [--stray] [--dry] [--json]  Remove old finished run folders while keeping traces.sqlite
  agent-workflow serve  [--port <n>]               Run the trace viewer and receiver (POST /ingest). Uses DATABASE_URL (Postgres) or workflows/.runs/viewer.sqlite`);
  process.exit(2);
}

if (!cmd || cmd === "help") usage();

if (cmd === "init") {
  const target = resolve(arg1 ?? ".");
  mkdirSync(join(target, "workflows"), { recursive: true });
  const agentsPath = join(target, "AGENTS.md");
  if (!existsSync(agentsPath)) writeFileSync(agentsPath, STARTER_AGENTS_MD);
  const gitignorePath = join(target, ".gitignore");
  if (!existsSync(gitignorePath)) writeFileSync(gitignorePath, STARTER_GITIGNORE);
  console.log(`Initialized agent-workflow in ${target} (existing files were left untouched).`);
  console.log("Next: describe the workflow you want to your agent with SPEC.md, then run `npx agent-workflow doctor`.");
  process.exit(0);
}

const config = loadConfig();

if (cmd === "serve") {
  const port = Number(flagValue("--port") ?? process.env.PORT ?? 3000);
  const token = process.env.AGENT_WORKFLOW_TRACE_WEBHOOK_TOKEN?.trim() || null;
  const store = await openViewerStore({
    databaseUrl: process.env.DATABASE_URL,
    sqlitePath: join(config.runsDir ?? "workflows/.runs", "viewer.sqlite"),
  });
  createViewerServer({ store, token }).listen(port, "0.0.0.0", () => {
    console.log(`Trace viewer on http://localhost:${port} (${process.env.DATABASE_URL ? "Postgres" : "SQLite"})`);
    console.log(token ? "POST /ingest requires the bearer token." : "POST /ingest is open. Set AGENT_WORKFLOW_TRACE_WEBHOOK_TOKEN to require a token.");
  });
  await new Promise(() => {}); // keep serving
}

const workflows = await loadWorkflows(workflowsDirOverride ?? config.workflowsDir);

if (cmd === "doctor") {
  const ok = runDoctor(workflows, config);
  process.exit(ok ? 0 : 1);
}

if (cmd === "list") {
  const list = Object.values(workflows);
  if (list.length === 0) {
    console.log(`No workflows found in ${workflowsDirOverride ?? config.workflowsDir ?? "workflows"}.`);
    process.exit(0);
  }
  for (const wf of list) {
    const chain = wf.steps.map((s) => `${s.id}[${stepKind(s)}]`).join(" -> ");
    console.log(`${wf.name}: ${wf.description}\n  ${chain}`);
  }
  process.exit(0);
}

if (cmd === "due") {
  let result;
  try {
    const options = {};
    if (nowFlag !== undefined) options.now = nowFlag;
    if (windowMinutesRaw !== undefined) options.windowMinutes = windowMinutesRaw;
    result = evaluateDueWorkflows(workflows, options);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  if (jsonOutput) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.due.length === 0) {
    console.log(`No workflows due (window: ${result.windowMinutes}m ending ${result.now}).`);
  } else {
    for (const item of result.due) {
      console.log(`${item.workflow.padEnd(24)}  ${item.trigger.padEnd(8)}  ${item.reason}`);
    }
  }
  process.exit(0);
}

if (cmd === "start") {
  const name = arg1 ?? config.defaultWorkflow ?? Object.keys(workflows)[0];
  const wf = workflows[name];
  if (!wf) {
    console.error(`Unknown workflow "${name}". Available: ${Object.keys(workflows).join(", ") || "none"}`);
    process.exit(1);
  }
  const runConfig = {
    ...config,
    ...(triggerOverride ? { trigger: triggerOverride } : {}),
    ...(inputPathOverride ? { inputPath: inputPathOverride } : {}),
  };
  if (wf.limits || config.limits) {
    const trigger = triggerOverride ?? process.env.AGENT_WORKFLOW_TRIGGER ?? "manual";
    const limitCheck = checkLimits(wf, runConfig, { trigger });
    if (!limitCheck.allowed) {
      if (limitCheck.reason === "circuit_breaker") {
        console.error(JSON.stringify({ action: "FACTORY_PAUSED", workflow: wf.name, ...limitCheck }, null, 2));
        process.exit(1);
      }
      console.log(JSON.stringify({ action: "FACTORY_LIMIT", workflow: wf.name, ...limitCheck }, null, 2));
      process.exit(0);
    }
  }
  if (wf.concurrency || config.concurrency) {
    const concCheck = checkConcurrency(wf, runConfig);
    if (!concCheck.allowed) {
      traceFactoryEvent(runConfig, {
        workflow: wf.name,
        eventType: concCheck.policy === "queue" ? "concurrency.queued" : "concurrency.skipped",
        detail: { policy: concCheck.policy, activeRuns: concCheck.activeRuns, maxConcurrent: concCheck.maxConcurrent },
      });
      console.log(JSON.stringify({ action: "FACTORY_BUSY", workflow: wf.name, ...concCheck }, null, 2));
      process.exit(0);
    }
  }
  const manifest = startRun(wf, dryRun, runConfig);
  console.log(`Started run ${manifest.runId} (workflow: ${wf.name}, trigger: ${manifest.trigger}${dryRun ? ", dryRun" : ""})`);
  await advanceRun(wf, manifest.runId, runConfig);
  process.exit(process.exitCode ?? 0);
}

if (cmd === "loop") {
  const name = arg1 ?? config.defaultWorkflow ?? Object.keys(workflows)[0];
  const wf = workflows[name];
  if (!wf) {
    console.error(`Unknown workflow "${name}". Available: ${Object.keys(workflows).join(", ") || "none"}`);
    process.exit(1);
  }
  const maxRuns = maxRunsRaw != null ? parseNonNegNumber(maxRunsRaw, "--max-runs") : undefined;
  const pollSeconds = pollSecondsRaw != null ? parseNonNegNumber(pollSecondsRaw, "--poll-seconds") : undefined;
  await runFactoryLoop(
    wf,
    {
      dryRun,
      watch: watchFlag,
      ...(triggerOverride ? { trigger: triggerOverride } : {}),
      ...(maxRuns != null ? { maxRuns } : {}),
      ...(pollSeconds != null ? { pollSeconds } : {}),
    },
    config,
  );
  process.exit(process.exitCode ?? 0);
}

if (cmd === "answer") {
  if (!arg1 || !arg2) usage();
  const manifest = loadManifest(config, arg1);
  const wf = workflows[manifest.workflow];
  if (!wf) throw new Error(`Workflow "${manifest.workflow}" not found.`);
  recordHumanInput(wf, arg1, readFileSync(arg2, "utf8"), config);
  console.log(`Recorded human input. Run \`npx agent-workflow next ${arg1}\` to resume.`);
  process.exit(0);
}

if (cmd === "next") {
  if (!arg1) usage();
  const manifest = loadManifest(config, arg1);
  const wf = workflows[manifest.workflow];
  if (!wf) throw new Error(`Workflow "${manifest.workflow}" not found.`);
  if (manifest.status === "needs_input") {
    console.error(`Run needs human input. Use \`npx agent-workflow answer ${arg1} <answerFile>\` first.`);
    process.exit(1);
  }
  await advanceRun(wf, arg1, config);
  process.exit(process.exitCode ?? 0);
}

if (cmd === "gate") {
  if (!arg1 || !arg2) usage();
  const manifest = loadManifest(config, arg2);
  const wf = workflows[manifest.workflow];
  if (!wf) throw new Error(`Workflow "${manifest.workflow}" not found.`);
  const usage = {
    ...(modelFlag ? { model: modelFlag } : {}),
    ...(inputTokensRaw != null ? { inputTokens: parseNonNegNumber(inputTokensRaw, "--input-tokens") } : {}),
    ...(outputTokensRaw != null ? { outputTokens: parseNonNegNumber(outputTokensRaw, "--output-tokens") } : {}),
    ...(costUsdRaw != null ? { costUsd: parseNonNegNumber(costUsdRaw, "--cost-usd") } : {}),
  };
  const gateConfig = Object.keys(usage).length ? { ...config, usage } : config;
  await verifyLlmGate(wf, arg1, arg2, gateConfig);
  process.exit(process.exitCode ?? 0);
}

if (cmd === "status") {
  if (arg1) {
    console.log(JSON.stringify(loadManifest(config, arg1), null, 2));
  } else {
    const runs = listRuns(config);
    for (const r of runs.slice(0, 10)) {
      console.log(`${r.runId}  ${r.status.padEnd(15)}  ${r.workflow}  (${r.completedSteps.length} steps done)`);
    }
  }
  process.exit(0);
}

if (cmd === "runs") {
  const runs = listTraceRuns(config, { workflow: workflowFilter, limit: limitValue });
  if (jsonOutput) {
    console.log(JSON.stringify(runs, null, 2));
  } else if (runs.length === 0) {
    console.log("No traced runs found.");
  } else {
    for (const r of runs) {
      const mode = r.dryRun ? "dry" : "live";
      const trig = (r.trigger ?? "manual").padEnd(9);
      const dur = formatDuration(r.durationMs).padStart(7);
      const usageParts = [];
      if (r.llmAttempts) usageParts.push(`llm=${r.llmAttempts}`);
      if (r.inputTokens != null || r.outputTokens != null) {
        usageParts.push(`tok=${(r.inputTokens ?? 0) + (r.outputTokens ?? 0)}`);
      } else if (r.estimatedTokens != null) {
        usageParts.push(`~tok=${r.estimatedTokens}`);
      }
      if (r.costUsd != null) usageParts.push(`$${r.costUsd.toFixed(4)}`);
      const usageStr = usageParts.length ? `  [${usageParts.join(" ")}]` : "";
      const err = r.error ? `  err=${r.error}` : "";
      console.log(`${r.runId}  ${r.status.padEnd(15)}  ${trig}  ${mode.padEnd(4)}  ${dur}  ${r.workflow}${usageStr}${err}`);
    }
  }
  process.exit(0);
}

if (cmd === "trace") {
  if (!arg1) usage();
  const trace = getRunTrace(config, arg1);
  if (!trace) {
    console.error(`Trace not found for run "${arg1}".`);
    process.exit(1);
  }
  if (exportFlag) {
    console.log(JSON.stringify(exportRunTrace(config, arg1, projectFlag ? { project: projectFlag } : {}), null, 2));
  } else if (jsonOutput) {
    console.log(JSON.stringify(trace, null, 2));
  } else {
    const { run, steps, events } = trace;
    console.log(`Run:      ${run.runId}`);
    console.log(`Workflow: ${run.workflow} (${run.trigger ?? "manual"}, ${run.dryRun ? "dry" : "live"})`);
    console.log(`Status:   ${run.status}  Duration: ${formatDuration(run.durationMs)}`);
    console.log(`Started:  ${run.startedAt}${run.endedAt ? `  Ended: ${run.endedAt}` : ""}`);
    if (run.runner || run.gitSha) {
      console.log(`Meta:     ${[run.runner && `runner=${run.runner}`, run.gitSha && `git=${run.gitSha}`].filter(Boolean).join("  ")}`);
    }
    if (run.llmAttempts || run.estimatedTokens != null || run.costUsd != null) {
      const parts = [`llmAttempts=${run.llmAttempts}`];
      if (run.inputTokens != null || run.outputTokens != null) {
        parts.push(`tokens=${run.inputTokens ?? 0}in/${run.outputTokens ?? 0}out`);
      } else if (run.estimatedTokens != null) {
        parts.push(`~tokens=${run.estimatedTokens}`);
      }
      if (run.costUsd != null) parts.push(`cost=$${run.costUsd.toFixed(4)}`);
      console.log(`Usage:    ${parts.join("  ")}`);
    }
    if (run.error) console.log(`Error:    ${run.error}`);
    console.log("\nSteps:");
    for (const s of steps) {
      const dur = formatDuration(s.durationMs).padStart(7);
      const meta = [];
      if (s.model) meta.push(s.model);
      if (s.inputTokens != null || s.outputTokens != null) {
        meta.push(`${s.inputTokens ?? 0}in/${s.outputTokens ?? 0}out`);
      } else if (s.estimatedTokens != null) {
        meta.push(`~${s.estimatedTokens}tok`);
      }
      if (s.costUsd != null) meta.push(`$${s.costUsd.toFixed(4)}`);
      const metaStr = meta.length ? `  (${meta.join(", ")})` : "";
      const summary = s.summary ? `  ${s.summary}` : "";
      console.log(`  [${s.stepId}#${s.attempt}] ${s.kind.padEnd(4)} ${s.status.padEnd(15)} ${dur}${metaStr}${summary}`);
    }
    console.log("\nEvents:");
    for (const e of events) {
      const step = e.stepId ? `[${e.stepId}] ` : "";
      console.log(`  ${e.timestamp}  ${e.eventType.padEnd(16)}  ${step}${e.detail ? JSON.stringify(e.detail) : ""}`);
    }
  }
  process.exit(0);
}

if (cmd === "push-trace") {
  const pushOpts = {
    ...(urlFlag ? { url: urlFlag } : {}),
    ...(projectFlag ? { project: projectFlag } : {}),
    silent: true,
  };
  let targetIds = [];
  if (arg1) {
    targetIds = [arg1];
  } else if (allFlag) {
    targetIds = listTraceRuns(config, { workflow: workflowFilter, limit: limitValue }).map((r) => r.runId);
  } else {
    const latest = listTraceRuns(config, { workflow: workflowFilter, limit: 1 });
    if (latest[0]) targetIds = [latest[0].runId];
  }

  if (targetIds.length === 0) {
    console.error("No traced runs found to push.");
    process.exit(1);
  }

  const results = [];
  let failures = 0;
  for (const id of targetIds) {
    const res = await pushRunTrace(config, id, pushOpts);
    results.push({ runId: id, ...res });
    if (!res.pushed) failures += 1;
  }

  if (jsonOutput) {
    console.log(JSON.stringify(results.length === 1 && !allFlag ? results[0] : results, null, 2));
  } else {
    for (const r of results) {
      if (r.pushed) {
        console.log(`PUSHED  ${r.runId} (HTTP ${r.status})`);
      } else {
        console.error(`FAILED  ${r.runId}: ${r.error ?? r.reason}`);
      }
    }
  }
  process.exit(failures > 0 ? 1 : 0);
}

if (cmd === "prune") {
  const keepDays = parseNonNegNumber(keepDaysRaw, "--keep-days");
  const keep = parseNonNegNumber(keepRaw, "--keep");
  const result = pruneRuns(config, { keepDays, keep, stray: strayFlag, dryRun });
  if (jsonOutput) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const verb = dryRun ? "Would remove" : "Removed";
    console.log(
      `${verb} ${result.removed.length} finished run folder(s)` +
        (strayFlag ? ` and ${result.strayRemoved.length} stray folder(s)` : "") +
        ` (kept ${result.kept.length}, skipped ${result.activeSkipped.length} active; traces.sqlite untouched).`,
    );
    for (const name of [...result.removed, ...result.strayRemoved]) {
      console.log(`  - ${name}`);
    }
  }
  process.exit(0);
}

usage();
