import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const CLI = resolve("src/cli.mjs");

function makeSampleWorkflow(root) {
  const wfDir = join(root, "workflows", "hello");
  mkdirSync(wfDir, { recursive: true });
  writeFileSync(
    join(wfDir, "workflow.yaml"),
    `name: hello
description: Sample workflow
steps:
  - id: greet
    run: ./steps.mjs#greet
    output: greeting.json
`,
  );
  writeFileSync(
    join(wfDir, "steps.mjs"),
    `export function greet(ctx) {
  ctx.writeArtifact("greeting.json", { ok: true, project: ctx.config.project });
  return { status: "pass", summary: "greeted", evidence: [] };
}
`,
  );
}

test("default layout stores config in workflows/config.json and runs in workflows/.runs/", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agent-wf-layout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  makeSampleWorkflow(root);
  writeFileSync(join(root, "workflows", "config.json"), JSON.stringify({ project: "my-app" }));

  const initRes = spawnSync(process.execPath, [CLI, "init"], { cwd: root, encoding: "utf8" });
  assert.equal(initRes.status, 0, initRes.stderr);
  assert.match(readFileSync(join(root, ".gitignore"), "utf8"), /workflows\/\.runs\//);

  const startRes = spawnSync(process.execPath, [CLI, "start", "hello"], { cwd: root, encoding: "utf8" });
  assert.equal(startRes.status, 0, startRes.stderr);
  assert.ok(existsSync(join(root, "workflows", ".runs", "traces.sqlite")));

  // Verify loadWorkflows skips workflows/.runs/ and workflows/config.json, and doctor passes
  const docRes = spawnSync(process.execPath, [CLI, "doctor"], { cwd: root, encoding: "utf8" });
  assert.equal(docRes.status, 0, docRes.stdout + docRes.stderr);
  assert.match(docRes.stdout, /Loaded 1 workflow\(s\): hello/);
  assert.match(docRes.stdout, /runs_hygiene/);

  // Verify workflows/config.json takes precedence over legacy root config.json
  writeFileSync(join(root, "config.json"), JSON.stringify({ project: "legacy-root" }));
  const runsRes = spawnSync(process.execPath, [CLI, "runs", "--json"], { cwd: root, encoding: "utf8" });
  assert.equal(runsRes.status, 0, runsRes.stderr);
  const runs = JSON.parse(runsRes.stdout);
  assert.equal(runs.length, 1);
  const greeting = JSON.parse(readFileSync(join(root, "workflows", ".runs", runs[0].runId, "greeting.json"), "utf8"));
  assert.equal(greeting.project, "my-app");
});

test("backward compatibility: legacy root config.json and existing runs/ directory still work", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agent-wf-legacy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  makeSampleWorkflow(root);
  writeFileSync(join(root, "config.json"), JSON.stringify({ project: "legacy-app" }));
  mkdirSync(join(root, "runs"), { recursive: true });

  const startRes = spawnSync(process.execPath, [CLI, "start", "hello"], { cwd: root, encoding: "utf8" });
  assert.equal(startRes.status, 0, startRes.stderr);
  assert.ok(existsSync(join(root, "runs", "traces.sqlite")));
  assert.equal(existsSync(join(root, "workflows", ".runs")), false);

  const docRes = spawnSync(process.execPath, [CLI, "doctor"], { cwd: root, encoding: "utf8" });
  assert.equal(docRes.status, 0, docRes.stdout + docRes.stderr);
  assert.match(docRes.stdout, /Valid JSON with required fields \(project\)/);
});
