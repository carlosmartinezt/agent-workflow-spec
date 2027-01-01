import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { advanceRun, createViewerServer, openViewerStore, pushRunTrace, startRun } from "../src/index.mjs";

async function startViewer(t, token) {
  const dir = mkdtempSync(join(tmpdir(), "agent-workflow-viewer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await openViewerStore({ sqlitePath: join(dir, "viewer.sqlite") });
  const server = createViewerServer({ store, token }).listen(0, "127.0.0.1");
  await new Promise((resolveListen) => server.once("listening", resolveListen));
  t.after(() => server.close());
  return { dir, store, base: `http://127.0.0.1:${server.address().port}` };
}

test("viewer receives runner exports, replaces by run_id, and renders runs", async (t) => {
  const { dir, store, base } = await startViewer(t);
  const config = { runsDir: join(dir, "runs"), project: "Customer Signals", traceWebhook: `${base}/ingest` };
  const wf = {
    name: "digest",
    steps: [{ id: "fetch", async run() { return { status: "pass", summary: "Pulled <183> tickets", evidence: [] }; } }],
  };

  const manifest = startRun(wf, false, config);
  await advanceRun(wf, manifest.runId, config);
  assert.equal((await pushRunTrace(config, manifest.runId, { silent: true })).pushed, true);

  const stored = await store.list();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].run.status, "done");
  assert.deepEqual(await store.projects(), ["Customer Signals"]);

  const list = await (await fetch(`${base}/?project=Customer%20Signals`)).text();
  assert.match(list, /Traces/);
  assert.match(list, /Customer Signals/);
  assert.match(list, /digest/);

  const run = await fetch(`${base}/runs/${encodeURIComponent(manifest.runId)}`);
  assert.equal(run.status, 200);
  const html = await run.text();
  assert.match(html, /Pulled &#60;183&#62; tickets/);
  assert.match(html, /run\.done/);

  const json = await (await fetch(`${base}/runs/${encodeURIComponent(manifest.runId)}.json`)).json();
  assert.equal(json.run.run_id, manifest.runId);
  assert.equal((await fetch(`${base}/runs/missing`)).status, 404);
});

test("viewer rejects bad documents and requires the bearer token when set", async (t) => {
  const { base, store } = await startViewer(t, "s3cret");
  const doc = {
    trace_version: "0.1",
    project: null,
    run: { run_id: "r1", workflow: "w", status: "done", trigger: "manual", started_at: "2026-01-01T00:00:00.000Z" },
    step_attempts: [],
    events: [],
  };
  const post = (body, auth) =>
    fetch(`${base}/ingest`, { method: "POST", headers: auth ? { Authorization: auth } : {}, body }).then((r) => r.status);

  assert.equal(await post(JSON.stringify(doc)), 401);
  assert.equal(await post(JSON.stringify(doc), "Bearer wrong"), 401);
  assert.equal(await post("{not json", "Bearer s3cret"), 400);
  assert.equal(await post(JSON.stringify({ run: {} }), "Bearer s3cret"), 400);
  assert.equal(await post(JSON.stringify({ ...doc, trace_version: "0.2" }), "Bearer s3cret"), 400);
  assert.equal(await post(JSON.stringify({ ...doc, run: { ...doc.run, trigger: "" } }), "Bearer s3cret"), 400);
  assert.equal(await post(JSON.stringify(doc), "Bearer s3cret"), 200);
  assert.equal((await store.list()).length, 1);
});
