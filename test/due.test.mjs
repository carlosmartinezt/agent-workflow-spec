import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { evaluateDueWorkflows, loadWorkflows, matchesCron, parseCron, parseYaml } from "../src/index.mjs";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const schemaPath = fileURLToPath(new URL("../workflow.schema.json", import.meta.url));

test("parseCron and matchesCron handle wildcards, ranges, steps, lists, and Sunday 0/7", () => {
  assert.equal(matchesCron("30 7 * * 1-5", new Date("2026-04-13T07:30:00Z"), "UTC"), true); // Monday
  assert.equal(matchesCron("30 7 * * 1-5", new Date("2026-04-12T07:30:00Z"), "UTC"), false); // Sunday
  assert.equal(matchesCron("*/15 * * * *", new Date("2026-04-13T08:45:00Z"), "UTC"), true);
  assert.equal(matchesCron("*/15 * * * *", new Date("2026-04-13T08:44:00Z"), "UTC"), false);
  assert.equal(matchesCron("0,30 9-17/2 * * MON-FRI", new Date("2026-04-13T11:30:00Z"), "UTC"), true);
  assert.equal(matchesCron("0,30 9-17/2 * * MON-FRI", new Date("2026-04-13T10:30:00Z"), "UTC"), false);
  assert.equal(matchesCron("0 10 * * 7", new Date("2026-04-12T10:00:00Z"), "UTC"), true); // Sunday as 7
  assert.equal(matchesCron("0 10 * * 0", new Date("2026-04-12T10:00:00Z"), "UTC"), true); // Sunday as 0

  assert.throws(() => parseCron("0 8 * *"), /Expected 5 fields/);
  assert.throws(() => parseCron("60 8 * * *"), /out of range/);
  assert.throws(() => parseCron("*/0 * * * *"), /Invalid cron step/);
});

test("evaluateDueWorkflows honors timezones including DST and UTC date-boundary crossings", () => {
  const workflows = {
    nyBrief: {
      name: "ny-brief",
      triggers: [{ type: "schedule", cron: "30 7 * * 1-5", timezone: "America/New_York" }],
      steps: [{ id: "s1" }],
    },
    tokyoBrief: {
      name: "tokyo-brief",
      triggers: [{ type: "schedule", cron: "15 8 * * 1", timezone: "Asia/Tokyo" }],
      steps: [{ id: "s1" }],
    },
  };

  // 2026-04-13 is Monday in EDT (UTC-4): 07:30 EDT = 11:30 UTC
  const summerHit = evaluateDueWorkflows(workflows, { now: "2026-04-13T12:00:00Z", windowMinutes: 60 });
  assert.equal(summerHit.due.length, 1);
  assert.equal(summerHit.due[0].workflow, "ny-brief");
  assert.equal(summerHit.due[0].trigger, "schedule");
  assert.equal(summerHit.due[0].cron, "30 7 * * 1-5");
  assert.equal(summerHit.due[0].timezone, "America/New_York");
  assert.equal(summerHit.due[0].matchedAt, "2026-04-13T11:30:00.000Z");

  // 2026-01-12 is Monday in EST (UTC-5): 07:30 EST = 12:30 UTC (not due at 12:00 UTC, due at 13:00 UTC)
  const winterMiss = evaluateDueWorkflows(workflows, { now: "2026-01-12T12:00:00Z", windowMinutes: 60 });
  assert.equal(winterMiss.due.length, 0);
  const winterHit = evaluateDueWorkflows(workflows, { now: "2026-01-12T13:00:00Z", windowMinutes: 60 });
  assert.equal(winterHit.due.length, 1);
  assert.equal(winterHit.due[0].workflow, "ny-brief");
  assert.equal(winterHit.due[0].matchedAt, "2026-01-12T12:30:00.000Z");

  // Sunday 23:30 UTC = Monday 08:30 JST (Asia/Tokyo is UTC+9), so Monday 08:15 JST fell in the 60m window
  const tokyoHit = evaluateDueWorkflows(workflows, { now: "2026-04-12T23:30:00Z", windowMinutes: 60 });
  assert.equal(tokyoHit.due.length, 1);
  assert.equal(tokyoHit.due[0].workflow, "tokyo-brief");
  assert.equal(tokyoHit.due[0].matchedAt, "2026-04-12T23:15:00.000Z");
});

test("evaluateDueWorkflows avoids double-firing across consecutive hourly ticks and filters non-due workflows", () => {
  const workflows = {
    atSeven: {
      name: "at-seven",
      triggers: [{ type: "schedule", cron: "0 7 * * *", timezone: "UTC" }],
      steps: [{ id: "s1" }],
    },
    atSevenOhOne: {
      name: "at-seven-oh-one",
      triggers: [{ type: "schedule", cron: "1 7 * * *", timezone: "UTC" }],
      steps: [{ id: "s1" }],
    },
    atEight: {
      name: "at-eight",
      triggers: [{ type: "schedule", cron: "0 8 * * *", timezone: "UTC" }],
      steps: [{ id: "s1" }],
    },
    manualOnly: {
      name: "manual-only",
      triggers: [{ type: "manual" }],
      steps: [{ id: "s1" }],
    },
    pushDefault: {
      name: "push-default",
      triggers: [{ type: "event", source: "email" }],
      steps: [{ id: "s1" }],
    },
    pushExplicit: {
      name: "push-explicit",
      triggers: [{ type: "event", source: "github", mode: "push" }],
      steps: [{ id: "s1" }],
    },
    pollEvent: {
      name: "poll-event",
      triggers: [{ type: "event", source: "slack", mode: "poll" }],
      steps: [{ id: "s1" }],
    },
  };

  // At 07:00 UTC: at-seven (07:00) + poll-event
  const tick7 = evaluateDueWorkflows(workflows, { now: "2026-04-13T07:00:00Z", windowMinutes: 60 });
  assert.deepEqual(
    tick7.due.map((d) => d.workflow),
    ["at-seven", "poll-event"],
  );

  // At 08:00 UTC: window is (07:00, 08:00] so at-seven does NOT refire; at-seven-oh-one + at-eight + poll-event are due
  const tick8 = evaluateDueWorkflows(workflows, { now: "2026-04-13T08:00:00Z", windowMinutes: 60 });
  assert.deepEqual(
    tick8.due.map((d) => d.workflow),
    ["at-eight", "at-seven-oh-one", "poll-event"],
  );
  const pollItem = tick8.due.find((d) => d.workflow === "poll-event");
  assert.equal(pollItem.trigger, "event");
  assert.equal(pollItem.mode, "poll");
  assert.equal(pollItem.source, "slack");
});

test("YAML parsing and workflow.schema.json support event trigger mode: poll and push with backwards compatibility", async (t) => {
  const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
  assert.deepEqual(schema.required, ["name", "steps"]);
  assert.deepEqual(schema.properties.triggers.items.properties.mode.enum, ["push", "poll"]);
  assert.deepEqual(schema.properties.triggers.items.properties.type.enum, ["manual", "schedule", "event", "queue"]);

  const yamlText = `
name: slack-watcher
description: Poll Slack when push webhooks are unavailable
triggers:
  - type: manual
  - type: event
    source: slack
    mode: poll
steps:
  - id: check
    prompt: ./check.md
    output: out.json
`;
  const parsed = parseYaml(yamlText);
  assert.equal(parsed.triggers[1].type, "event");
  assert.equal(parsed.triggers[1].source, "slack");
  assert.equal(parsed.triggers[1].mode, "poll");

  const root = mkdtempSync(join(tmpdir(), "agent-workflow-poll-yaml-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wfDir = join(root, "workflows", "slack-watcher");
  mkdirSync(wfDir, { recursive: true });
  writeFileSync(join(wfDir, "check.md"), "Check Slack.");
  writeFileSync(join(wfDir, "workflow.yaml"), yamlText);

  const loaded = await loadWorkflows(join(root, "workflows"));
  assert.equal(loaded["slack-watcher"].triggers[1].mode, "poll");
});

test("CLI `agent-workflow due` supports --now, --window-minutes, --json, and human-readable output", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-workflow-due-cli-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "workflows", "morning-brief"), { recursive: true });
  mkdirSync(join(cwd, "workflows", "slack-poll"), { recursive: true });
  mkdirSync(join(cwd, "workflows", "webhook-only"), { recursive: true });
  mkdirSync(join(cwd, "workflows", "legacy-sched"), { recursive: true });

  writeFileSync(join(cwd, "workflows", "morning-brief", "p.md"), "Brief.");
  writeFileSync(
    join(cwd, "workflows", "morning-brief", "workflow.yaml"),
    [
      "name: morning-brief",
      "triggers:",
      "  - type: schedule",
      '    cron: "30 7 * * 1-5"',
      "    timezone: America/New_York",
      "steps:",
      "  - id: draft",
      "    prompt: ./p.md",
      "    output: out.json",
      "",
    ].join("\n"),
  );

  writeFileSync(join(cwd, "workflows", "slack-poll", "p.md"), "Poll.");
  writeFileSync(
    join(cwd, "workflows", "slack-poll", "workflow.yaml"),
    [
      "name: slack-poll",
      "triggers:",
      "  - type: event",
      "    source: slack",
      "    mode: poll",
      "steps:",
      "  - id: check",
      "    prompt: ./p.md",
      "    output: out.json",
      "",
    ].join("\n"),
  );

  writeFileSync(join(cwd, "workflows", "webhook-only", "p.md"), "Hook.");
  writeFileSync(
    join(cwd, "workflows", "webhook-only", "workflow.yaml"),
    [
      "name: webhook-only",
      "triggers:",
      "  - type: event",
      "    source: email",
      "    mode: push",
      "steps:",
      "  - id: handle",
      "    prompt: ./p.md",
      "    output: out.json",
      "",
    ].join("\n"),
  );

  writeFileSync(join(cwd, "workflows", "legacy-sched", "p.md"), "Legacy.");
  writeFileSync(
    join(cwd, "workflows", "legacy-sched", "workflow.yaml"),
    [
      "name: legacy-sched",
      'schedule: "50 11 * * *"',
      "timezone: UTC",
      "steps:",
      "  - id: run",
      "    prompt: ./p.md",
      "    output: out.json",
      "",
    ].join("\n"),
  );

  const call = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });

  // At 2026-04-13T12:00:00Z (Monday 08:00 EDT), 60m window: legacy-sched (11:50Z), morning-brief (07:30 EDT = 11:30Z), slack-poll
  const jsonRes = call("due", "--now", "2026-04-13T12:00:00Z", "--json");
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.now, "2026-04-13T12:00:00.000Z");
  assert.equal(parsed.windowMinutes, 60);
  assert.deepEqual(
    parsed.due.map((d) => d.workflow),
    ["legacy-sched", "morning-brief", "slack-poll"],
  );

  // Narrow 15-minute window at 12:00Z excludes morning-brief (11:30Z), keeps legacy-sched (11:50Z) and slack-poll
  const narrowRes = call("due", "--now", "2026-04-13T12:00:00Z", "--window-minutes", "15", "--json");
  assert.equal(narrowRes.status, 0, narrowRes.stderr);
  assert.deepEqual(
    JSON.parse(narrowRes.stdout).due.map((d) => d.workflow),
    ["legacy-sched", "slack-poll"],
  );

  // Human-readable output
  const textRes = call("due", "--now", "2026-04-13T12:00:00Z");
  assert.equal(textRes.status, 0, textRes.stderr);
  assert.match(textRes.stdout, /morning-brief\s+schedule/);
  assert.match(textRes.stdout, /slack-poll\s+event\s+polling event trigger \(source: slack\)/);
  assert.doesNotMatch(textRes.stdout, /webhook-only/);

  // Invalid inputs exit 2
  assert.equal(call("due", "--now", "not-a-date").status, 2);
  assert.equal(call("due", "--window-minutes", "0").status, 2);
});

test("CLI `agent-workflow due` prints clean message when no workflows are due", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-workflow-due-empty-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "workflows", "manual-only"), { recursive: true });
  writeFileSync(join(cwd, "workflows", "manual-only", "p.md"), "Manual.");
  writeFileSync(
    join(cwd, "workflows", "manual-only", "workflow.yaml"),
    ["name: manual-only", "triggers:", "  - type: manual", "steps:", "  - id: s1", "    prompt: ./p.md", ""].join("\n"),
  );

  const res = spawnSync(process.execPath, [cli, "due", "--now", "2026-04-13T12:00:00Z"], { cwd, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /No workflows due/);

  const gated = spawnSync(process.execPath, [cli, "due", "--now", "2026-04-13T12:00:00Z", "--exit-code"], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(gated.status, 1, gated.stderr);
});

test("init AGENTS.md delegates to runbook, and runbook documents ephemeral dispatcher, zero-token triggers, repo source of truth, agent-workflow due, noop, and trace export", (t) => {
  const target = mkdtempSync(join(tmpdir(), "agent-workflow-init-due-"));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  const res = spawnSync(process.execPath, [cli, "init", target], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const agents = readFileSync(join(target, "AGENTS.md"), "utf8");
  assert.match(agents, /agent-workflow runbook/);

  const runbookRes = spawnSync(process.execPath, [cli, "runbook"], { encoding: "utf8" });
  assert.equal(runbookRes.status, 0, runbookRes.stderr);
  const runbook = runbookRes.stdout;
  assert.match(runbook, /agent-workflow due/);
  assert.match(runbook, /ephemeral/i);
  assert.match(runbook, /zero-token triggers/i);
  assert.match(runbook, /single source of truth/i);
  assert.match(runbook, /noop/);
  assert.match(runbook, /traceWebhook/);
});

test("evaluateDueWorkflows and CLI `due` support queue triggers backed by local JSON files", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-workflow-due-queue-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "workflows", "backlog-delivery"), { recursive: true });
  mkdirSync(join(cwd, "docs"), { recursive: true });
  writeFileSync(join(cwd, "workflows", "backlog-delivery", "p.md"), "Do work.");
  writeFileSync(
    join(cwd, "workflows", "backlog-delivery", "workflow.yaml"),
    [
      "name: backlog-delivery",
      "triggers:",
      "  - type: queue",
      "    source: docs/backlog.json",
      "steps:",
      "  - id: plan",
      "    prompt: ./p.md",
      "    output: plan.json",
      "",
    ].join("\n"),
  );

  const call = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });

  // Missing backlog file -> not due
  let res = call("due", "--json", "--exit-code");
  assert.equal(res.status, 1, res.stderr);
  assert.equal(JSON.parse(res.stdout).due.length, 0);

  // Ready item whose dependency is not done -> not due
  writeFileSync(
    join(cwd, "docs", "backlog.json"),
    JSON.stringify({
      items: [
        { id: "a", status: "in_progress", dependsOn: [] },
        { id: "b", status: "ready", dependsOn: ["a"] },
      ],
    }),
  );
  res = call("due", "--json", "--exit-code");
  assert.equal(res.status, 1, res.stderr);
  assert.equal(JSON.parse(res.stdout).due.length, 0);

  // Dependency marked done -> 1 ready item -> due
  writeFileSync(
    join(cwd, "docs", "backlog.json"),
    JSON.stringify({
      items: [
        { id: "a", status: "done", dependsOn: [] },
        { id: "b", status: "ready", dependsOn: ["a"] },
      ],
    }),
  );
  res = call("due", "--json", "--exit-code");
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.due.length, 1);
  assert.equal(parsed.due[0].workflow, "backlog-delivery");
  assert.equal(parsed.due[0].trigger, "queue");
  assert.equal(parsed.due[0].readyCount, 1);
});
