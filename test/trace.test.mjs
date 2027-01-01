import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  advanceRun,
  getRunTrace,
  getTraceStorePath,
  listTraceRuns,
  pruneRuns,
  TRACE_VERSION,
  checkTraceWebhookUrl,
  exportRunTrace,
  pushRunTrace,
  recordHumanInput,
  resolveEscalation,
  resolveTraceWebhook,
  runDoctor,
  startRun,
  verifyLlmGate,
} from "../src/index.mjs";

const execFileAsync = promisify(execFile);

test("SQLite trace store records runs, step attempts, durations, and gate retries", async (t) => {
  const runsDir = mkdtempSync(join(tmpdir(), "agent-workflow-trace-"));
  t.after(() => rmSync(runsDir, { recursive: true, force: true }));
  const config = { runsDir, runner: "test-runner" };

  const workflow = {
    name: "brief",
    steps: [
      {
        id: "collect",
        outputFile: "news.json",
        requiredFields: ["items"],
        async run(ctx) {
          ctx.writeArtifact("news.json", { items: ["story-1"] });
          return { status: "pass", summary: "Collected 1 story", evidence: [] };
        },
      },
      {
        id: "write",
        prompt: "write.md",
        inputFile: "news.json",
        outputFile: "brief.json",
        requiredFields: ["headline", "body"],
      },
    ],
  };

  const manifest = startRun(workflow, true, config);
  const paused = await advanceRun(workflow, manifest.runId, config);
  assert.equal(paused.status, "waiting_for_llm");

  const runDir = join(runsDir, manifest.runId);

  // First gate attempt fails (missing body)
  writeFileSync(join(runDir, "brief.json"), JSON.stringify({ headline: "Hello" }));
  await verifyLlmGate(workflow, "write", manifest.runId, config);
  process.exitCode = 0;

  // Second gate attempt succeeds
  writeFileSync(join(runDir, "brief.json"), JSON.stringify({ headline: "Hello", body: "World" }));
  const done = await verifyLlmGate(workflow, "write", manifest.runId, config);
  assert.equal(done.status, "done");

  assert.equal(existsSync(getTraceStorePath(config)), true);

  const runs = listTraceRuns(config, { workflow: "brief" });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].runId, manifest.runId);
  assert.equal(runs[0].status, "done");
  assert.equal(runs[0].dryRun, true);
  assert.equal(runs[0].runner, "test-runner");
  assert.ok(typeof runs[0].durationMs === "number" && runs[0].durationMs >= 0);

  const trace = getRunTrace(config, manifest.runId);
  assert.ok(trace);
  assert.equal(trace.steps.length, 3);
  assert.equal(trace.steps[0].stepId, "collect");
  assert.equal(trace.steps[0].attempt, 1);
  assert.equal(trace.steps[0].status, "pass");

  assert.equal(trace.steps[1].stepId, "write");
  assert.equal(trace.steps[1].attempt, 1);
  assert.equal(trace.steps[1].status, "fail");

  assert.equal(trace.steps[2].stepId, "write");
  assert.equal(trace.steps[2].attempt, 2);
  assert.equal(trace.steps[2].status, "pass");

  const eventTypes = trace.events.map((e) => e.eventType);
  assert.ok(eventTypes.includes("run.started"));
  assert.ok(eventTypes.includes("gate.failed"));
  assert.ok(eventTypes.includes("gate.passed"));
  assert.ok(eventTypes.includes("run.done"));
});

test("trace records failed code steps and human escalations across attempts", async (t) => {
  const runsDir = mkdtempSync(join(tmpdir(), "agent-workflow-trace-fail-"));
  t.after(() => rmSync(runsDir, { recursive: true, force: true }));
  const config = { runsDir };

  // 1. Failing code step
  const failWf = {
    name: "broken",
    steps: [
      {
        id: "fetch",
        async run() {
          return { status: "fail", summary: "Upstream timeout", evidence: [] };
        },
      },
    ],
  };
  const failManifest = startRun(failWf, false, config);
  const failed = await advanceRun(failWf, failManifest.runId, config);
  process.exitCode = 0;
  assert.equal(failed.status, "failed");

  const failTrace = getRunTrace(config, failManifest.runId);
  assert.equal(failTrace.run.status, "failed");
  assert.equal(failTrace.run.error, "Upstream timeout");
  assert.ok(failTrace.events.some((e) => e.eventType === "run.failed"));

  // 2. Escalation (needs_input) + human answer + resume
  const escWf = {
    name: "approval",
    steps: [
      {
        id: "confirm",
        async run({ humanInput }) {
          if (humanInput?.answer === "approved") {
            return { status: "pass", summary: "Approved", evidence: [] };
          }
          return { status: "needs_input", summary: "Needs sign-off", nextAction: "Approve send?", evidence: [] };
        },
      },
    ],
  };
  const escManifest = startRun(escWf, false, config);
  await advanceRun(escWf, escManifest.runId, config);
  recordHumanInput(escWf, escManifest.runId, "approved", config);
  const resumed = await advanceRun(escWf, escManifest.runId, config);
  assert.equal(resumed.status, "done");

  const escTrace = getRunTrace(config, escManifest.runId);
  assert.equal(escTrace.steps.length, 2);
  assert.equal(escTrace.steps[0].status, "needs_input");
  assert.equal(escTrace.steps[1].attempt, 2);
  assert.equal(escTrace.steps[1].status, "pass");
  assert.ok(escTrace.events.some((e) => e.eventType === "step.needs_input"));
  assert.ok(escTrace.events.some((e) => e.eventType === "human.input"));
});

test("CLI runs and trace commands inspect traces.sqlite and traceStore: false disables DB", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-workflow-trace-cli-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "workflows"));
  writeFileSync(
    join(cwd, "workflows", "ping.yaml"),
    ["name: ping", "steps:", "  - id: step1", "    prompt: ./step1.md", "    output: out.json", ""].join("\n"),
  );
  writeFileSync(join(cwd, "workflows", "step1.md"), "Write out.json.");

  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const call = (...args) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, AGENT_WORKFLOW_RUNNER: "chatgpt" },
    });

  const start = call("start", "ping", "--dry");
  assert.equal(start.status, 0, start.stderr);
  const { runId, outputPath } = JSON.parse(start.stdout.slice(start.stdout.indexOf("{")));
  writeFileSync(outputPath, JSON.stringify({ status: "pass", summary: "ok" }));
  assert.equal(call("gate", "step1", runId).status, 0);

  const runsJson = call("runs", "--workflow", "ping", "--json");
  assert.equal(runsJson.status, 0, runsJson.stderr);
  const parsedRuns = JSON.parse(runsJson.stdout);
  assert.equal(parsedRuns.length, 1);
  assert.equal(parsedRuns[0].runner, "chatgpt");
  assert.equal(parsedRuns[0].status, "done");

  const traceText = call("trace", runId);
  assert.equal(traceText.status, 0, traceText.stderr);
  assert.match(traceText.stdout, /Workflow:\s+ping/);
  assert.match(traceText.stdout, /\[step1#1\]/);
  assert.match(traceText.stdout, /run\.done/);

  const traceJson = call("trace", runId, "--json");
  assert.equal(traceJson.status, 0, traceJson.stderr);
  assert.equal(JSON.parse(traceJson.stdout).run.runId, runId);

  // Disabled trace store creates no DB file
  const disabledDir = join(cwd, "disabled-runs");
  const disabledConfig = { runsDir: disabledDir, traceStore: false };
  assert.equal(getTraceStorePath(disabledConfig), null);
  startRun({ name: "noop", steps: [] }, true, disabledConfig);
  assert.equal(existsSync(join(disabledDir, "traces.sqlite")), false);
});

test("trigger modes route escalations differently for manual vs schedule runs (with scheduled alias)", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-workflow-trigger-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "workflows"));
  writeFileSync(
    join(cwd, "workflows", "brief.yaml"),
    [
      "name: brief",
      "escalation:",
      "  manual:",
      "    channel: chat",
      "  schedule:",
      "    channel: email",
      "    to: [OWNER_EMAIL]",
      "steps:",
      "  - id: review",
      "    prompt: ./review.md",
      "    output: review.json",
      "",
    ].join("\n"),
  );
  writeFileSync(join(cwd, "workflows", "review.md"), "Review the draft.");

  const wf = {
    name: "brief",
    escalation: {
      manual: { channel: "chat" },
      schedule: { channel: "email", to: ["OWNER_EMAIL"] },
    },
    steps: [{ id: "review" }],
  };
  assert.deepEqual(resolveEscalation(wf, wf.steps[0], "manual"), { channel: "chat" });
  assert.deepEqual(resolveEscalation(wf, wf.steps[0], "schedule"), { channel: "email", to: ["OWNER_EMAIL"] });
  assert.deepEqual(resolveEscalation(wf, wf.steps[0], "scheduled"), { channel: "email", to: ["OWNER_EMAIL"] });

  // Backwards-compatible legacy escalation.scheduled key
  const legacyWf = {
    name: "legacy",
    escalation: { scheduled: { channel: "slack", to: ["#ops"] } },
    steps: [{ id: "review" }],
  };
  assert.deepEqual(resolveEscalation(legacyWf, legacyWf.steps[0], "schedule"), { channel: "slack", to: ["#ops"] });

  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const call = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });

  const start = call("start", "brief", "--dry", "--trigger", "schedule");
  assert.equal(start.status, 0, start.stderr);
  const { runId, outputPath } = JSON.parse(start.stdout.slice(start.stdout.indexOf("{")));
  writeFileSync(outputPath, JSON.stringify({ status: "needs_input", question: "Approve send?" }));

  const gated = call("gate", "review", runId);
  assert.equal(gated.status, 0, gated.stderr);
  const handoff = JSON.parse(gated.stdout);
  assert.equal(handoff.action, "NEEDS_INPUT");
  assert.equal(handoff.trigger, "schedule");
  assert.deepEqual(handoff.escalation, { channel: "email", to: ["OWNER_EMAIL"] });

  const trace = JSON.parse(call("trace", runId, "--json").stdout);
  assert.equal(trace.run.trigger, "schedule");
  const escEvent = trace.events.find((e) => e.eventType === "step.needs_input");
  assert.equal(escEvent.detail.trigger, "schedule");
  assert.deepEqual(escEvent.detail.escalation, { channel: "email", to: ["OWNER_EMAIL"] });
});

test("init scaffolds minimal AGENTS.md, workflows/, and .gitignore without overwriting existing files", (t) => {
  const target = mkdtempSync(join(tmpdir(), "agent-workflow-init-"));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  writeFileSync(join(target, "AGENTS.md"), "custom instructions\n");

  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const res = spawnSync(process.execPath, [cli, "init", target], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(existsSync(join(target, "workflows")), true);
  assert.equal(existsSync(join(target, ".gitignore")), true);
  assert.equal(spawnSync("cat", [join(target, "AGENTS.md")], { encoding: "utf8" }).stdout, "custom instructions\n");
});

test("event trigger seeds initial --input JSON payload into step 1", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-workflow-event-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const wfDir = join(cwd, "workflows", "inbound");
  mkdirSync(wfDir, { recursive: true });
  writeFileSync(
    join(wfDir, "steps.mjs"),
    `export async function handle(ctx) {
      const ev = ctx.readArtifact("event.json");
      ctx.writeArtifact("out.json", { from: ev.from, trigger: ctx.trigger });
      return { status: "pass", summary: "Handled " + ev.from, evidence: [] };
    }\n`,
  );
  writeFileSync(
    join(wfDir, "workflow.yaml"),
    [
      "name: inbound",
      "triggers:",
      "  - type: event",
      "    source: email",
      "steps:",
      "  - id: handle",
      "    run: ./steps.mjs#handle",
      "    input: event.json",
      "    output: out.json",
      "    required: [from, trigger]",
      "",
    ].join("\n"),
  );
  const payloadPath = join(cwd, "incoming-hook.json");
  writeFileSync(payloadPath, JSON.stringify({ from: "alice@example.com", subject: "Hello" }));

  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const res = spawnSync(
    process.execPath,
    [cli, "start", "--trigger", "event", "--input", payloadPath],
    { cwd, encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Handled alice@example\.com/);
  const done = JSON.parse(res.stdout.slice(res.stdout.indexOf("{")));
  const trace = JSON.parse(
    spawnSync(process.execPath, [cli, "trace", done.runId, "--json"], { cwd, encoding: "utf8" }).stdout,
  );
  assert.equal(trace.run.trigger, "event");
  assert.equal(trace.run.status, "done");
  assert.equal(trace.events[0].detail.inputArtifact, "event.json");
});

test("doctor flags ad-hoc directories inside runs/ that lack manifest.json", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agent-workflow-hygiene-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runsDir = join(root, "runs");
  const config = { runsDir };
  const wf = { name: "demo", steps: [{ id: "step1", async run() { return { status: "pass", summary: "ok", evidence: [] }; } }] };

  startRun(wf, true, config);
  assert.equal(runDoctor({ demo: wf }, config), true);

  mkdirSync(join(runsDir, "email-preview-scratch"), { recursive: true });
  assert.equal(runDoctor({ demo: wf }, config), false);
});

test("prune removes old finished run folders and stray dirs while keeping active runs and traces.sqlite", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "agent-workflow-prune-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runsDir = join(root, "runs");
  const config = { runsDir };
  const passWf = {
    name: "demo",
    steps: [{ id: "s1", async run() { return { status: "pass", summary: "ok", evidence: [] }; } }],
  };
  const pauseWf = {
    name: "paused",
    steps: [{ id: "s1", async run() { return { status: "needs_input", summary: "wait", nextAction: "Approve?", evidence: [] }; } }],
  };

  const run1 = startRun(passWf, true, config);
  await advanceRun(passWf, run1.runId, config);
  const run2 = startRun(passWf, true, config);
  await advanceRun(passWf, run2.runId, config);
  const activeRun = startRun(pauseWf, true, config);
  await advanceRun(pauseWf, activeRun.runId, config);

  // Backdate run1 manifest so keepDays and ordering are deterministic
  const run1ManifestPath = join(runsDir, run1.runId, "manifest.json");
  const run1Manifest = JSON.parse(spawnSync("cat", [run1ManifestPath], { encoding: "utf8" }).stdout);
  run1Manifest.updatedAt = "2020-01-01T00:00:00.000Z";
  writeFileSync(run1ManifestPath, JSON.stringify(run1Manifest, null, 2));

  // Add a stray ad-hoc folder
  mkdirSync(join(runsDir, "stray-preview"), { recursive: true });

  // Dry run reports without deleting
  const dry = pruneRuns(config, { keep: 1, stray: true, dryRun: true });
  assert.deepEqual(dry.removed, [run1.runId]);
  assert.deepEqual(dry.kept, [run2.runId]);
  assert.deepEqual(dry.strayRemoved, ["stray-preview"]);
  assert.deepEqual(dry.activeSkipped, [activeRun.runId]);
  assert.equal(existsSync(join(runsDir, run1.runId)), true);
  assert.equal(existsSync(join(runsDir, "stray-preview")), true);

  // Live prune via CLI (--stray only removes stray dir first)
  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const strayOnly = spawnSync(process.execPath, [cli, "prune", "--stray", "--json"], { cwd: root, encoding: "utf8" });
  assert.equal(strayOnly.status, 0, strayOnly.stderr);
  assert.deepEqual(JSON.parse(strayOnly.stdout).strayRemoved, ["stray-preview"]);
  assert.deepEqual(JSON.parse(strayOnly.stdout).removed, []);
  assert.equal(existsSync(join(runsDir, "stray-preview")), false);
  assert.equal(existsSync(join(runsDir, run1.runId)), true);

  // Prune finished runs older than 30 days via CLI
  const pruned = spawnSync(process.execPath, [cli, "prune", "--keep-days", "30", "--json"], { cwd: root, encoding: "utf8" });
  assert.equal(pruned.status, 0, pruned.stderr);
  const res = JSON.parse(pruned.stdout);
  assert.deepEqual(res.removed, [run1.runId]);
  assert.deepEqual(res.kept, [run2.runId]);
  assert.deepEqual(res.activeSkipped, [activeRun.runId]);
  assert.equal(existsSync(join(runsDir, run1.runId)), false);
  assert.equal(existsSync(join(runsDir, run2.runId)), true);
  assert.equal(existsSync(join(runsDir, activeRun.runId)), true);

  // Trace history for pruned run1 is STILL intact in traces.sqlite!
  const trace = getRunTrace(config, run1.runId);
  assert.ok(trace);
  assert.equal(trace.run.status, "done");
});

test("trace records automatic LLM size estimates and optional exact usage/cost telemetry", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-workflow-usage-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "workflows"));
  writeFileSync(
    join(cwd, "workflows", "summarize.yaml"),
    ["name: summarize", "steps:", "  - id: draft", "    prompt: ./draft.md", "    output: out.json", "    required: [text]", ""].join("\n"),
  );
  writeFileSync(join(cwd, "workflows", "draft.md"), "Write a short summary in JSON with a text field.");

  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const call = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });

  const start = call("start", "summarize", "--dry");
  assert.equal(start.status, 0, start.stderr);
  const { runId, outputPath } = JSON.parse(start.stdout.slice(start.stdout.indexOf("{")));

  // Attempt 1 fails gate (records automatic char/token estimate)
  writeFileSync(outputPath, JSON.stringify({ wrong: true }));
  assert.equal(call("gate", "draft", runId).status, 1);

  // Attempt 2 passes gate with exact usage/cost reported (e.g. Claude / API runner)
  writeFileSync(outputPath, JSON.stringify({ text: "Hello world summary" }));
  const pass = call(
    "gate",
    "draft",
    runId,
    "--model",
    "claude-sonnet",
    "--input-tokens",
    "420",
    "--output-tokens",
    "85",
    "--cost-usd",
    "0.0025",
  );
  assert.equal(pass.status, 0, pass.stderr);

  const trace = JSON.parse(call("trace", runId, "--json").stdout);
  assert.equal(trace.run.llmAttempts, 2);
  assert.ok(trace.run.estimatedTokens > 0);
  assert.equal(trace.run.inputTokens, 420);
  assert.equal(trace.run.outputTokens, 85);
  assert.equal(trace.run.costUsd, 0.0025);
  assert.equal(trace.steps[0].attempt, 1);
  assert.ok(trace.steps[0].inputChars > 0);
  assert.ok(trace.steps[0].estimatedTokens > 0);
  assert.equal(trace.steps[1].model, "claude-sonnet");
  assert.equal(trace.steps[1].costUsd, 0.0025);

  const runsText = call("runs").stdout;
  assert.match(runsText, /llm=2/);
  assert.match(runsText, /\$0\.0025/);
});

const traceSchema = JSON.parse(readFileSync(new URL("../trace.schema.json", import.meta.url), "utf8"));

/** Check a trace document against trace.schema.json's required and declared keys. */
function assertMatchesTraceSchema(doc) {
  const assertKeys = (obj, schema, where) => {
    for (const key of schema.required ?? []) assert.ok(key in obj, `${where} missing required ${key}`);
    for (const key of Object.keys(obj)) assert.ok(key in schema.properties, `${where} has undeclared ${key}`);
  };
  assertKeys(doc, traceSchema, "document");
  assert.equal(doc.trace_version, traceSchema.properties.trace_version.const);
  assertKeys(doc.run, traceSchema.properties.run, "run");
  for (const s of doc.step_attempts) assertKeys(s, traceSchema.properties.step_attempts.items, "step_attempt");
  for (const e of doc.events) assertKeys(e, traceSchema.properties.events.items, "event");
}

async function startTraceReceiver(t, respond = () => 201) {
  const received = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      received.push({ url: req.url, auth: req.headers.authorization ?? null, doc: JSON.parse(body) });
      res.writeHead(respond(received.length), { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => server.close());
  return { received, url: `http://127.0.0.1:${server.address().port}/ingest` };
}

test("trace webhook config reads tokens only from the environment and requires https off localhost", (t) => {
  const saved = process.env.AGENT_WORKFLOW_TRACE_WEBHOOK_TOKEN;
  delete process.env.AGENT_WORKFLOW_TRACE_WEBHOOK_TOKEN;
  t.after(() => {
    if (saved != null) process.env.AGENT_WORKFLOW_TRACE_WEBHOOK_TOKEN = saved;
  });

  assert.equal(resolveTraceWebhook({}), null);
  assert.equal(resolveTraceWebhook({ traceWebhook: false }), null);
  const fromString = resolveTraceWebhook({ traceWebhook: "https://traces.example.com/ingest" });
  assert.equal(fromString.url, "https://traces.example.com/ingest");
  assert.equal(fromString.tokenEnv, "AGENT_WORKFLOW_TRACE_WEBHOOK_TOKEN");
  assert.equal(fromString.token, null);
  assert.equal(resolveTraceWebhook({ traceWebhook: { url: "https://x.test", token: "in-repo" } }).token, null);

  process.env.TEST_TRACE_TOKEN_A = "from-env";
  t.after(() => delete process.env.TEST_TRACE_TOKEN_A);
  assert.equal(resolveTraceWebhook({ traceWebhook: { url: "https://x.test", tokenEnv: "TEST_TRACE_TOKEN_A" } }).token, "from-env");

  assert.equal(checkTraceWebhookUrl("https://traces.example.com/ingest").ok, true);
  assert.equal(checkTraceWebhookUrl("http://localhost:8080/ingest").ok, true);
  assert.equal(checkTraceWebhookUrl("http://127.0.0.1:8080/ingest").ok, true);
  assert.equal(checkTraceWebhookUrl("http://traces.example.com/ingest").ok, false);
  assert.equal(checkTraceWebhookUrl("not a url").ok, false);
});

test("runner exports a complete trace document at every handoff and fails softly", async (t) => {
  const { received, url } = await startTraceReceiver(t);
  const runsDir = mkdtempSync(join(tmpdir(), "agent-workflow-export-"));
  t.after(() => rmSync(runsDir, { recursive: true, force: true }));
  process.env.TEST_TRACE_TOKEN_B = "secret-xyz";
  t.after(() => delete process.env.TEST_TRACE_TOKEN_B);

  const config = {
    runsDir,
    project: "customer-signals",
    traceWebhook: { url, tokenEnv: "TEST_TRACE_TOKEN_B" },
  };
  const wf = {
    name: "signal-check",
    steps: [
      {
        id: "poll",
        outputFile: "signals.json",
        async run(ctx) {
          ctx.writeArtifact("signals.json", { items: ["a"] });
          return { status: "pass", summary: "Checked signals", evidence: [] };
        },
      },
      { id: "rank", prompt: "rank.md", inputFile: "signals.json", outputFile: "ranked.json", requiredFields: ["top"] },
    ],
  };

  const manifest = startRun(wf, false, config);
  await advanceRun(wf, manifest.runId, config);

  // Handoff 1: the prompt step. The receiver already sees the run in flight.
  assert.equal(received.length, 1);
  const first = received[0];
  assert.equal(first.url, "/ingest");
  assert.equal(first.auth, "Bearer secret-xyz");
  assertMatchesTraceSchema(first.doc);
  assert.equal(first.doc.trace_version, TRACE_VERSION);
  assert.equal(first.doc.project, "customer-signals");
  assert.equal(first.doc.run.run_id, manifest.runId);
  assert.equal(first.doc.run.status, "waiting_for_llm");
  assert.equal(first.doc.run.dry_run, false);
  assert.deepEqual(first.doc.step_attempts.map((s) => [s.step_id, s.kind, s.status]), [
    ["poll", "code", "pass"],
    ["rank", "llm", "waiting_for_llm"],
  ]);
  assert.equal(first.doc.step_attempts[0].artifact_path, `${manifest.runId}/signals.json`);

  // Handoff 2: a failed gate is exported too.
  const exitCodeBefore = process.exitCode;
  await verifyLlmGate(wf, "rank", manifest.runId, config);
  process.exitCode = exitCodeBefore;
  assert.equal(received.length, 2);
  assert.ok(received[1].doc.events.some((e) => e.event_type === "gate.failed" && Array.isArray(e.detail.checks)));

  // Handoff 3: the finished run. Each document is a complete snapshot.
  writeFileSync(join(runsDir, manifest.runId, "ranked.json"), JSON.stringify({ top: "a" }));
  const done = await verifyLlmGate(wf, "rank", manifest.runId, config);
  assert.equal(done.status, "done");
  assert.equal(received.length, 3);
  const last = received[2].doc;
  assertMatchesTraceSchema(last);
  assert.equal(last.run.status, "done");
  assert.ok(last.run.ended_at);
  assert.equal(last.step_attempts.filter((s) => s.step_id === "rank").length, 2);
  assert.equal(last.events[0].event_type, "run.started");
  assert.equal(last.events.at(-1).event_type, "run.done");
  assert.deepEqual(last, exportRunTrace(config, manifest.runId));

  // An unreachable receiver never changes the run outcome.
  const badConfig = { runsDir, traceWebhook: { url: "http://127.0.0.1:1/ingest", timeoutMs: 500 } };
  const codeOnly = { name: "noop-check", steps: [wf.steps[0]] };
  const m2 = startRun(codeOnly, true, badConfig);
  assert.equal((await advanceRun(codeOnly, m2.runId, badConfig)).status, "done");

  // A plain-http remote URL is refused before any data is sent.
  const insecure = await pushRunTrace({ runsDir, traceWebhook: "http://traces.example.com/ingest" }, m2.runId, { silent: true });
  assert.equal(insecure.pushed, false);
  assert.match(insecure.error, /https/);

  // Resending later works and replaces by run_id on the receiver side.
  const resend = await pushRunTrace(config, m2.runId, { silent: true });
  assert.equal(resend.pushed, true);
  assert.equal(received.at(-1).doc.run.run_id, m2.runId);
});

test("trace export retries once on a 5xx response", async (t) => {
  const { received, url } = await startTraceReceiver(t, (n) => (n === 1 ? 503 : 201));
  const runsDir = mkdtempSync(join(tmpdir(), "agent-workflow-retry-"));
  t.after(() => rmSync(runsDir, { recursive: true, force: true }));
  const config = { runsDir, traceStore: { path: join(runsDir, "t.sqlite") } };
  const wf = { name: "one", steps: [{ id: "s1", async run() { return { status: "pass", summary: "ok", evidence: [] }; } }] };
  const m = startRun(wf, true, config);
  await advanceRun(wf, m.runId, config);

  const result = await pushRunTrace({ ...config, traceWebhook: url }, m.runId, { silent: true });
  assert.equal(result.pushed, true);
  assert.equal(received.length, 2);
});

test("CLI exports trace documents, backfills with push-trace, and doctor checks the webhook", async (t) => {
  const { received, url } = await startTraceReceiver(t);
  const cwd = mkdtempSync(join(tmpdir(), "agent-workflow-push-cli-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "workflows"));
  writeFileSync(
    join(cwd, "workflows", "echo.mjs"),
    `export default { name: "echo", steps: [{ id: "s1", async run() { return { status: "pass", summary: "ok", evidence: [] }; } }] };\n`,
  );

  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const call = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });

  assert.equal(call("start", "echo", "--dry").status, 0);
  assert.equal(call("start", "echo", "--dry").status, 0);
  const [latest] = JSON.parse(call("runs", "--json").stdout);

  const exported = call("trace", latest.runId, "--export", "--project", "Automations at work");
  assert.equal(exported.status, 0, exported.stderr);
  const doc = JSON.parse(exported.stdout);
  assertMatchesTraceSchema(doc);
  assert.equal(doc.project, "Automations at work");
  assert.equal(doc.run.run_id, latest.runId);

  const pushAll = await execFileAsync(
    process.execPath,
    [cli, "push-trace", "--all", "--url", url, "--project", "Automations at work", "--json"],
    { cwd, encoding: "utf8" },
  );
  const results = JSON.parse(pushAll.stdout);
  assert.equal(results.length, 2);
  assert.equal(results.every((r) => r.pushed), true);
  assert.equal(received.length, 2);
  assert.equal(received[0].doc.project, "Automations at work");

  writeFileSync(join(cwd, "config.json"), JSON.stringify({ project: "p", traceWebhook: "http://traces.example.com/x" }));
  const doctor = call("doctor");
  assert.notEqual(doctor.status, 0);
  assert.match(doctor.stdout, /FAIL\s+trace_webhook: traceWebhook must use https/);
});
