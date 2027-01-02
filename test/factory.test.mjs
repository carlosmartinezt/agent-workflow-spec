import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  advanceRun,
  checkConcurrency,
  checkLimits,
  cleanupWorkspace,
  getRunTrace,
  listFactoryEvents,
  loadManifest,
  pruneRuns,
  resolveConcurrency,
  runFactoryLoop,
  startRun,
} from "../src/index.mjs";

function initTempGitRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), "agent-workflow-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test User");
  writeFileSync(join(dir, ".gitignore"), "runs/\n");
  writeFileSync(join(dir, "README.md"), "hello\n");
  git("add", ".gitignore", "README.md");
  git("commit", "-m", "initial");
  return { dir, git };
}

test("runFactoryLoop drains a backlog queue and stops cleanly on noop", async (t) => {
  const runsDir = mkdtempSync(join(tmpdir(), "agent-workflow-loop-"));
  t.after(() => rmSync(runsDir, { recursive: true, force: true }));
  const config = { runsDir };
  const queue = ["task-1", "task-2"];
  const processed = [];

  const wf = {
    name: "drain",
    triggers: [{ type: "queue", source: "memory", stopWhenEmpty: true }],
    steps: [
      {
        id: "work",
        async run() {
          const next = queue.shift();
          if (!next) return { status: "noop", summary: "Queue empty", evidence: [] };
          processed.push(next);
          return { status: "pass", itemKey: next, summary: `Processed ${next}`, evidence: [] };
        },
      },
    ],
  };

  const result = await runFactoryLoop(wf, { dryRun: true }, config);
  assert.equal(result.action, "FACTORY_IDLE");
  assert.equal(result.reason, "queue_empty");
  assert.deepEqual(processed, ["task-1", "task-2"]);
  assert.equal(result.runs.length, 3);
  assert.deepEqual(
    result.runs.map((r) => r.status),
    ["done", "done", "noop"],
  );

  // noop run is cleanly traced
  const noopTrace = getRunTrace(config, result.runs[2].runId);
  assert.equal(noopTrace.run.status, "noop");
  assert.ok(noopTrace.events.some((e) => e.eventType === "run.noop"));
});

test("concurrency enforces maxConcurrent, smart countPaused default, and itemKey deduplication", async (t) => {
  const runsDir = mkdtempSync(join(tmpdir(), "agent-workflow-conc-"));
  t.after(() => rmSync(runsDir, { recursive: true, force: true }));
  const config = { runsDir };

  // Smart default: shared -> countPaused=true, worktree -> countPaused=false
  assert.equal(resolveConcurrency({ name: "a", steps: [] }).countPaused, true);
  assert.equal(resolveConcurrency({ name: "b", workspace: { mode: "worktree" }, steps: [] }).countPaused, false);
  assert.equal(
    resolveConcurrency({ name: "c", workspace: { mode: "worktree" }, concurrency: { countPaused: true }, steps: [] }).countPaused,
    true,
  );

  // Paused run in shared mode blocks next run; in worktree mode (dryRun) it does NOT block
  const sharedWf = {
    name: "shared-wf",
    concurrency: { policy: "skip", maxConcurrent: 1 },
    steps: [{ id: "ask", async run() { return { status: "needs_input", summary: "wait", nextAction: "Approve?", evidence: [] }; } }],
  };
  const r1 = startRun(sharedWf, true, config);
  await advanceRun(sharedWf, r1.runId, config);
  assert.equal(checkConcurrency(sharedWf, config).allowed, false);

  const loopBusy = await runFactoryLoop(sharedWf, { dryRun: true }, config);
  assert.equal(loopBusy.action, "FACTORY_BUSY");
  assert.ok(listFactoryEvents(config, { workflow: "shared-wf" }).some((e) => e.eventType === "concurrency.skipped"));

  // Worktree workflow with paused run allows next independent run
  const wtWf = {
    name: "wt-wf",
    workspace: { mode: "worktree" },
    concurrency: { policy: "skip", maxConcurrent: 1 },
    steps: [{ id: "ask", async run() { return { status: "needs_input", itemKey: "item-1", summary: "wait", nextAction: "Approve?", evidence: [] }; } }],
  };
  const r2 = startRun(wtWf, true, config);
  await advanceRun(wtWf, r2.runId, config);
  assert.equal(checkConcurrency(wtWf, config).allowed, true);
  // Same itemKey is rejected even when capacity is available
  const dup = checkConcurrency(wtWf, config, { itemKey: "item-1" });
  assert.equal(dup.allowed, false);
  assert.equal(dup.reason, "duplicate_item");
});

test("limits enforce maxConsecutiveFailures circuit breaker, maxRunsPerDay, and cooldownSeconds", async (t) => {
  const runsDir = mkdtempSync(join(tmpdir(), "agent-workflow-limits-"));
  t.after(() => rmSync(runsDir, { recursive: true, force: true }));
  const config = { runsDir };

  // 1. Circuit breaker on consecutive failures with escalation target
  const failingWf = {
    name: "flaky",
    limits: { maxConsecutiveFailures: 2 },
    escalation: { queue: { channel: "email", to: ["oncall@example.com"] } },
    steps: [{ id: "boom", async run() { return { status: "fail", summary: "upstream 500", evidence: [] }; } }],
  };

  const out = await runFactoryLoop(failingWf, { dryRun: true, maxRuns: 5 }, config);
  process.exitCode = 0;
  assert.equal(out.action, "FACTORY_PAUSED");
  assert.equal(out.reason, "circuit_breaker");
  assert.equal(out.consecutiveFailures, 2);
  assert.deepEqual(out.escalation, { channel: "email", to: ["oncall@example.com"] });
  assert.equal(out.runs.length, 2);

  const events = listFactoryEvents(config, { workflow: "flaky" });
  assert.ok(events.some((e) => e.eventType === "limit.circuit_breaker"));

  // 2. Daily cap ignores noop runs and stops once non-noop runs hit maxRunsPerDay
  let count = 0;
  const cappedWf = {
    name: "capped",
    limits: { maxRunsPerDay: 1 },
    steps: [
      {
        id: "work",
        async run() {
          count += 1;
          return { status: "pass", summary: `run ${count}`, evidence: [] };
        },
      },
    ],
  };
  const cappedOut = await runFactoryLoop(cappedWf, { dryRun: true, maxRuns: 5 }, config);
  assert.equal(cappedOut.action, "FACTORY_LIMIT");
  assert.equal(cappedOut.reason, "daily_cap");
  assert.equal(count, 1);

  // 3. Cooldown enforcement
  const coolWf = {
    name: "cool",
    limits: { cooldownSeconds: 60 },
    steps: [{ id: "ok", async run() { return { status: "pass", summary: "ok", evidence: [] }; } }],
  };
  const r = startRun(coolWf, true, config);
  await advanceRun(coolWf, r.runId, config);
  const coolCheck = checkLimits(coolWf, config, { now: Date.now() + 5_000 });
  assert.equal(coolCheck.allowed, false);
  assert.equal(coolCheck.reason, "cooldown");
  assert.ok(coolCheck.remainingSeconds > 0);
});

test("workspace worktree isolates runs and never force-deletes unmerged commits", async (t) => {
  const { dir: repoDir, git } = initTempGitRepo(t);
  const runsDir = join(repoDir, "runs");
  const config = { runsDir, repoDir };

  // 1. Run that commits unmerged work -> cleanup: merged-only MUST keep worktree & branch
  const unmergedWf = {
    name: "coder",
    workspace: { mode: "worktree", baseRef: "main", branchPrefix: "factory/", cleanup: "merged-only" },
    steps: [
      {
        id: "edit",
        async run(ctx) {
          assert.notEqual(ctx.workDir, repoDir);
          assert.match(ctx.branch, /^factory\//);
          writeFileSync(join(ctx.workDir, "feature.txt"), "new feature\n");
          execFileSync("git", ["add", "feature.txt"], { cwd: ctx.workDir });
          execFileSync("git", ["commit", "-m", "add feature"], { cwd: ctx.workDir });
          return { status: "pass", summary: "Committed feature", evidence: [] };
        },
      },
    ],
  };

  const m1 = startRun(unmergedWf, false, config);
  await advanceRun(unmergedWf, m1.runId, config);
  const loaded1 = loadManifest(config, m1.runId);
  assert.equal(existsSync(loaded1.workspace.workDir), true);
  // Main repo stays completely clean
  assert.equal(existsSync(join(repoDir, "feature.txt")), false);
  assert.equal(git("status", "--porcelain"), "");
  // pruneRuns skips unmerged worktree
  const pruned = pruneRuns(config, { keep: 0 });
  assert.ok(pruned.activeSkipped.includes(m1.runId));

  // Once merged into main, cleanupWorkspace removes worktree and branch cleanly
  git("merge", "--ff-only", loaded1.workspace.branch);
  const cleaned = cleanupWorkspace(unmergedWf, loaded1, config);
  assert.equal(cleaned.cleaned, true);
  assert.equal(existsSync(loaded1.workspace.workDir), false);

  // 2. Dry run does not create a real git worktree
  const mDry = startRun(unmergedWf, true, config);
  assert.equal(mDry.workspace.dryRun, true);
  assert.equal(existsSync(mDry.workspace.plannedWorkDir), false);
});

test("CLI loop command runs Draft 0.2 factory workflow with --dry", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-workflow-cli-loop-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const wfDir = join(cwd, "workflows", "mini-factory");
  mkdirSync(wfDir, { recursive: true });
  writeFileSync(
    join(wfDir, "steps.mjs"),
    `export function claim() { return { status: "noop", summary: "Nothing queued", evidence: [] }; }\n`,
  );
  writeFileSync(
    join(wfDir, "workflow.yaml"),
    [
      "name: mini-factory",
      "triggers:",
      "  - type: queue",
      "    source: local",
      "concurrency:",
      "  policy: skip",
      "  maxConcurrent: 1",
      "limits:",
      "  maxRunsPerDay: 5",
      "  maxConsecutiveFailures: 2",
      "steps:",
      "  - id: claim",
      "    run: ./steps.mjs#claim",
      "",
    ].join("\n"),
  );

  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const res = spawnSync(process.execPath, [cli, "loop", "mini-factory", "--dry"], { cwd, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /WORKFLOW_NOOP/);
  assert.match(res.stdout, /FACTORY_IDLE/);
});
