import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const CLI = resolve("src/cli.mjs");

function setupRepo(t, workflowYaml, { gitignore = "node_modules/\nworkflows/.runs/\n" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "agent-wf-doctor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wfDir = join(root, "workflows", "demo");
  mkdirSync(wfDir, { recursive: true });
  writeFileSync(join(wfDir, "workflow.yaml"), workflowYaml);
  writeFileSync(
    join(wfDir, "steps.mjs"),
    `export function ok() { return { status: "pass", summary: "ok", evidence: [] }; }\n`,
  );
  writeFileSync(join(wfDir, "p.md"), "Prompt.\n");
  if (gitignore !== null) writeFileSync(join(root, ".gitignore"), gitignore);
  return root;
}

test("doctor passes for a Draft 0.2 conforming workflow with .gitignore", (t) => {
  const root = setupRepo(
    t,
    `name: demo
triggers:
  - type: manual
  - type: schedule
    cron: "30 7 * * *"
    timezone: America/New_York
escalation:
  manual:
    channel: chat
    to: owner
steps:
  - id: run-step
    run: ./steps.mjs#ok
`,
  );
  const res = spawnSync(process.execPath, [CLI, "doctor"], { cwd: root, encoding: "utf8" });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /PASS\s+gitignore:/);
  assert.match(res.stdout, /PASS\s+spec:demo: Conforms to Agent Workflow Spec/);
});

test("doctor fails on deprecated top-level schedule/timezone, bad cron, bad escalation fields, and missing .gitignore entry", (t) => {
  const root = setupRepo(
    t,
    `name: demo
schedule: "30 7 * * *"
timezone: America/New_York
escalation:
  manual:
    channel: chat
    recipient: owner
    target: active
steps:
  - id: bad-step
    run: ./steps.mjs#ok
    prompt: ./p.md
`,
    { gitignore: "node_modules/\nruns/\n" },
  );
  const res = spawnSync(process.execPath, [CLI, "doctor"], { cwd: root, encoding: "utf8" });
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /FAIL\s+gitignore: Add workflows\/\.runs\/ to \.gitignore/);
  assert.match(res.stdout, /FAIL\s+spec:demo:.*Top-level schedule\/timezone is deprecated/);
  assert.match(res.stdout, /escalation\.manual\.recipient is not in the spec schema/);
  assert.match(res.stdout, /step "bad-step" cannot set both run and prompt/);
});

test("doctor validates schedule cron syntax and IANA timezone", (t) => {
  const root = setupRepo(
    t,
    `name: demo
triggers:
  - type: schedule
    cron: "not a cron"
    timezone: Mars/Olympus_Mons
steps:
  - id: run-step
    run: ./steps.mjs#ok
`,
  );
  const res = spawnSync(process.execPath, [CLI, "doctor"], { cwd: root, encoding: "utf8" });
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /triggers\[0\]\.cron:/);
  assert.match(res.stdout, /triggers\[0\]\.timezone "Mars\/Olympus_Mons" is not a valid IANA timezone/);
});
