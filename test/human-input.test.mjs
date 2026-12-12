import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { advanceRun, loadManifest, recordHumanInput, startRun, verifyLlmGate } from "../src/index.mjs";

test("a paused code step waits for a recorded answer and resumes the same run", async (t) => {
  const runsDir = mkdtempSync(join(tmpdir(), "agent-workflow-input-"));
  t.after(() => rmSync(runsDir, { force: true, recursive: true }));
  const config = { runsDir };
  let calls = 0;
  const workflow = {
    name: "brief",
    steps: [{
      id: "review",
      async run({ humanInput }) {
        calls++;
        if (humanInput?.answer === "Use the shorter draft.") {
          return { status: "pass", summary: "Draft accepted", evidence: [] };
        }
        return { status: "needs_input", summary: "Review needed", nextAction: "Which draft?", evidence: [] };
      },
    }],
  };
  const { runId } = startRun(workflow, true, config);
  assert.notEqual(startRun(workflow, true, config).runId, runId);
  assert.equal((await advanceRun(workflow, runId, config)).status, "needs_input");
  assert.equal((await advanceRun(workflow, runId, config)).status, "needs_input");
  assert.equal(calls, 1);
  await assert.rejects(verifyLlmGate(workflow, "review", runId, config), /not waiting for LLM/);
  assert.throws(() => recordHumanInput(workflow, runId, " ", config), /cannot be empty/);
  recordHumanInput(workflow, runId, "Use the shorter draft.", config);
  assert.throws(() => recordHumanInput(workflow, runId, "Another answer", config), /not waiting/);
  assert.equal((await advanceRun(workflow, runId, config)).status, "done");
  assert.equal(calls, 2);
  assert.equal(loadManifest(config, runId).humanInputs[0].question, "Which draft?");
});

test("separate CLI invocations hand a recorded answer back to the paused model step", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-workflow-cli-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  mkdirSync(join(cwd, "workflows"));
  writeFileSync(join(cwd, "workflows", "brief.yaml"), [
    "name: brief", "steps:", "  - id: review", "    prompt: ./review.md", "    output: review.json", "",
  ].join("\n"));
  writeFileSync(join(cwd, "workflows", "review.md"), "Review the draft.");
  const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const call = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
  const start = call("start", "brief");
  assert.equal(start.status, 0, start.stderr);
  const handoff = JSON.parse(start.stdout.slice(start.stdout.indexOf("{")));
  const { runId, outputPath } = handoff;
  writeFileSync(outputPath, JSON.stringify({ status: "needs_input", question: "Send it?" }));
  assert.match(call("gate", "review", runId).stdout, /NEEDS_INPUT/);
  assert.equal(call("next", runId).status, 1);
  writeFileSync(join(cwd, "answer.txt"), "Send it.\n");
  const answer = call("answer", runId, "answer.txt");
  assert.equal(answer.status, 0, answer.stderr);
  const next = call("next", runId);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(JSON.parse(next.stdout).humanInput.answer, "Send it.\n");
  writeFileSync(outputPath, JSON.stringify({ status: "pass", summary: "Ready." }));
  assert.match(call("gate", "review", runId).stdout, /WORKFLOW_DONE/);
});
