// Minimal trace viewer and reference receiver for remote trace export.
// Stores trace documents (trace.schema.json) by run_id and renders plain HTML.
// Storage: SQLite file by default, Postgres when DATABASE_URL is set (requires `pg`).
import { timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const TABLE = `CREATE TABLE IF NOT EXISTS traces (
  run_id TEXT PRIMARY KEY, project TEXT, workflow TEXT NOT NULL, status TEXT NOT NULL,
  started_at TEXT NOT NULL, doc TEXT NOT NULL)`;
const UPSERT = `INSERT INTO traces (run_id, project, workflow, status, started_at, doc) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT (run_id) DO UPDATE SET project = excluded.project, workflow = excluded.workflow,
  status = excluded.status, started_at = excluded.started_at, doc = excluded.doc`;

/** Open the viewer store: Postgres when databaseUrl is given, otherwise a SQLite file. */
export async function openViewerStore({ databaseUrl, sqlitePath = "runs/viewer.sqlite" } = {}) {
  let query;
  if (databaseUrl) {
    let pg;
    try {
      pg = (await import("pg")).default;
    } catch {
      throw new Error("DATABASE_URL is set, so the viewer needs the pg package: npm install pg");
    }
    const pool = new pg.Pool({ connectionString: databaseUrl });
    query = async (sql, params = []) => {
      let i = 0;
      return (await pool.query(sql.replace(/\?/g, () => `$${++i}`), params)).rows;
    };
  } else {
    mkdirSync(dirname(sqlitePath), { recursive: true });
    const db = new DatabaseSync(sqlitePath);
    query = async (sql, params = []) => db.prepare(sql).all(...params);
  }
  await query(TABLE);

  return {
    async put(doc) {
      const { run } = doc;
      await query(UPSERT, [run.run_id, doc.project ?? null, run.workflow, run.status, run.started_at, JSON.stringify(doc)]);
    },
    async list({ project, workflow, status, limit = 200 } = {}) {
      const filters = Object.entries({ project, workflow, status }).filter(([, val]) => val);
      const where = filters.map(([col]) => `${col} = ?`);
      const params = filters.map(([, val]) => val);
      const sql = `SELECT doc FROM traces ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY started_at DESC LIMIT ${Number(limit)}`;
      return (await query(sql, params)).map((r) => JSON.parse(r.doc));
    },
    async projects() {
      return (await query("SELECT DISTINCT project FROM traces WHERE project IS NOT NULL ORDER BY project")).map((r) => r.project);
    },
    async get(runId) {
      const [row] = await query("SELECT doc FROM traces WHERE run_id = ?", [runId]);
      return row ? JSON.parse(row.doc) : null;
    },
  };
}

function validDocument(doc) {
  const run = doc?.run;
  return Boolean(
    run && typeof run.run_id === "string" && run.run_id && typeof run.workflow === "string" &&
      typeof run.status === "string" && typeof run.started_at === "string" &&
      Array.isArray(doc.step_attempts) && Array.isArray(doc.events),
  );
}

function sameToken(expected, header) {
  const given = Buffer.from(String(header ?? "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

/**
 * HTTP server: POST /ingest stores a trace document (replacing the same run_id),
 * GET / lists runs, GET /runs/<id> shows one run, GET /runs/<id>.json returns the document.
 * When token is set, POST /ingest requires Authorization: Bearer <token>.
 */
export function createViewerServer({ store, token } = {}) {
  return createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const send = (status, body, type = "text/html; charset=utf-8") => {
      res.writeHead(status, { "Content-Type": type });
      res.end(body);
    };
    try {
      if (req.method === "POST" && url.pathname === "/ingest") {
        if (token && !sameToken(token, req.headers.authorization)) return send(401, '{"error":"unauthorized"}', "application/json");
        let body = "";
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 5_000_000) return send(413, '{"error":"too large"}', "application/json");
        }
        let doc;
        try {
          doc = JSON.parse(body);
        } catch {
          return send(400, '{"error":"invalid JSON"}', "application/json");
        }
        if (!validDocument(doc)) return send(400, '{"error":"not a trace document"}', "application/json");
        await store.put(doc);
        return send(200, JSON.stringify({ ok: true, run_id: doc.run.run_id }), "application/json");
      }
      if (req.method !== "GET") return send(405, "Method not allowed", "text/plain");
      if (url.pathname === "/") {
        const filters = Object.fromEntries(["project", "workflow", "status"].map((k) => [k, url.searchParams.get(k)]));
        return send(200, listPage(await store.list(filters), await store.projects(), filters));
      }
      const match = url.pathname.match(/^\/runs\/(.+?)(\.json)?$/);
      if (match) {
        const doc = await store.get(decodeURIComponent(match[1]));
        if (!doc) return send(404, page("Not found", `<p><a href="/">← Runs</a></p><p>Run not found.</p>`));
        return match[2] ? send(200, JSON.stringify(doc, null, 2), "application/json") : send(200, runPage(doc));
      }
      return send(404, "Not found", "text/plain");
    } catch (err) {
      send(500, String(err?.message ?? err), "text/plain");
    }
  });
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const sum = (xs) => xs.reduce((a, b) => a + (b ?? 0), 0);
const dur = (ms) => (ms == null ? "–" : ms < 1000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);
const time = (iso) => (iso ? `<time datetime="${esc(iso)}">${esc(iso.slice(0, 16).replace("T", " "))}</time>` : "–");
const usd = (n) => (n ? `$${n.toFixed(n < 1 ? 4 : 2)}` : "–");
const tokens = (s) => (s.input_tokens != null || s.output_tokens != null ? sum([s.input_tokens, s.output_tokens]) : s.estimated_tokens);
const num = (n) => (n ? n.toLocaleString("en-US") : "–");
const status = (s) => `<span class="st ${esc(s)}">${esc(s)}</span>`;
const qs = (filters, change) => {
  const p = new URLSearchParams(Object.entries({ ...filters, ...change }).filter(([, v]) => v));
  return p.size ? `/?${p}` : "/";
};

function page(title, body, refresh = false) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">${refresh ? '<meta http-equiv="refresh" content="30">' : ""}
<title>${esc(title)}</title><style>
:root{--bg:#fff;--fg:#111;--mute:#777;--line:#eee;--ok:#16a34a;--bad:#dc2626;--wait:#d97706;--bar:#111}
@media(prefers-color-scheme:dark){:root{--bg:#0b0b0b;--fg:#eee;--mute:#888;--line:#222;--bar:#eee}}
*{box-sizing:border-box}body{margin:0 auto;max-width:1100px;padding:32px 20px;background:var(--bg);color:var(--fg);font:14px/1.5 ui-sans-serif,system-ui,sans-serif}
h1{font-size:18px;margin:0 0 4px}a{color:inherit}nav a{margin-right:12px;color:var(--mute);text-decoration:none}nav a.on{color:var(--fg);font-weight:600}
.mute{color:var(--mute)}table{width:100%;border-collapse:collapse;margin:16px 0 32px}th{text-align:left;font-weight:500;color:var(--mute)}
th,td{padding:7px 12px 7px 0;border-bottom:1px solid var(--line);vertical-align:top;white-space:nowrap}td.w{white-space:normal}td.n,th.n{text-align:right}
.st:before{content:"";display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:6px;background:var(--mute)}
.st.done:before,.st.pass:before{background:var(--ok)}.st.failed:before,.st.fail:before{background:var(--bad)}.st.needs_input:before,.st.waiting_for_llm:before{background:var(--wait)}
.bar{position:relative;height:6px;min-width:120px;background:var(--line);border-radius:3px;margin-top:7px}.bar i{position:absolute;height:6px;border-radius:3px;background:var(--bar)}
.err{border-left:3px solid var(--bad);padding:6px 12px;margin:12px 0}code{font:12px ui-monospace,monospace;color:var(--mute);word-break:break-all}
</style></head><body>${body}
<script>for(const t of document.querySelectorAll("time"))t.textContent=new Date(t.dateTime).toLocaleString([], {dateStyle:"medium",timeStyle:"short"})</script>
</body></html>`;
}

function listPage(docs, projects, filters) {
  const failed = docs.filter((d) => d.run.status === "failed").length;
  const waiting = docs.filter((d) => d.run.status === "needs_input").length;
  const cost = sum(docs.flatMap((d) => d.step_attempts.map((s) => s.cost_usd)));
  const nav = [`<a href="${qs(filters, { project: null })}" class="${filters.project ? "" : "on"}">All</a>`]
    .concat(projects.map((p) => `<a href="${qs(filters, { project: p })}" class="${filters.project === p ? "on" : ""}">${esc(p)}</a>`))
    .join("");
  const active = ["workflow", "status"].filter((k) => filters[k]).map((k) => `${k}: ${esc(filters[k])} <a href="${qs(filters, { [k]: null })}">×</a>`);
  const rows = docs.map(({ project, run, step_attempts: s }) => `<tr>
<td>${time(run.started_at)}</td><td class="mute">${esc(project ?? "–")}</td>
<td><a href="${qs(filters, { workflow: run.workflow })}">${esc(run.workflow)}</a>${run.dry_run ? ' <span class="mute">dry</span>' : ""}</td>
<td><a href="/runs/${encodeURIComponent(run.run_id)}">${status(run.status)}</a></td><td class="mute">${esc(run.trigger)}</td>
<td class="n">${dur(run.duration_ms)}</td><td class="n">${s.filter((x) => x.kind === "code").length} / ${s.filter((x) => x.kind === "llm").length}</td>
<td class="n">${num(sum(s.map(tokens)))}</td><td class="n">${usd(sum(s.map((x) => x.cost_usd)))}</td></tr>`).join("");
  return page("Runs", `<h1>Runs</h1>
<p class="mute">${docs.length} runs · ${failed} failed · ${waiting} need input · ${usd(cost)}${active.length ? ` · ${active.join(" · ")}` : ""}</p>
<nav>${nav}</nav>
${docs.length ? `<table><tr><th>Started</th><th>Project</th><th>Workflow</th><th>Status</th><th>Trigger</th><th class="n">Duration</th><th class="n">Code / LLM</th><th class="n">Tokens</th><th class="n">Cost</th></tr>${rows}</table>` : '<p class="mute">No runs yet. Point a runner\'s traceWebhook at <code>/ingest</code>.</p>'}`, true);
}

function runPage({ project, run, step_attempts: steps, events }) {
  const t0 = Date.parse(run.started_at);
  const total = Math.max(1, (run.ended_at ? Date.parse(run.ended_at) : Math.max(t0, ...steps.map((s) => Date.parse(s.ended_at ?? s.started_at)))) - t0);
  const bar = (s) => {
    const left = ((Date.parse(s.started_at) - t0) / total) * 100;
    const width = Math.max(0.5, ((s.duration_ms ?? 0) / total) * 100);
    return `<div class="bar"><i style="left:${Math.min(99.5, left).toFixed(2)}%;width:${Math.min(100 - left, width).toFixed(2)}%"></i></div>`;
  };
  const meta = [project, run.trigger, run.dry_run && "dry run", dur(run.duration_ms), run.runner, run.git_sha && `git ${run.git_sha.slice(0, 7)}`].filter(Boolean).map(esc);
  const stepRows = steps.map((s) => `<tr><td>${esc(s.step_id)}${s.attempt > 1 ? ` <span class="mute">#${s.attempt}</span>` : ""}</td>
<td class="mute">${esc(s.kind)}</td><td>${status(s.status)}</td><td>${bar(s)}</td><td class="n">${dur(s.duration_ms)}</td>
<td class="mute">${esc(s.model ?? "")}</td><td class="n">${num(tokens(s))}</td><td class="n">${usd(s.cost_usd)}</td><td class="mute w">${esc(s.summary ?? "")}</td></tr>`).join("");
  const eventRows = events.map((e) => `<tr><td>${time(e.timestamp)}</td><td>${esc(e.event_type)}</td><td class="mute">${esc(e.step_id ?? "")}</td>
<td class="w"><code>${e.detail == null ? "" : esc(JSON.stringify(e.detail))}</code></td></tr>`).join("");
  return page(run.workflow, `<p><a href="/" class="mute">← Runs</a></p>
<h1>${esc(run.workflow)} ${status(run.status)}</h1>
<p class="mute">${meta.join(" · ")} · started ${time(run.started_at)} · <a href="/runs/${encodeURIComponent(run.run_id)}.json">json</a></p>
${run.error ? `<div class="err">${esc(run.error)}</div>` : ""}
<table><tr><th>Step</th><th>Kind</th><th>Status</th><th style="width:22%">Timeline</th><th class="n">Duration</th><th>Model</th><th class="n">Tokens</th><th class="n">Cost</th><th>Summary</th></tr>${stepRows}</table>
<table><tr><th>Time</th><th>Event</th><th>Step</th><th>Detail</th></tr>${eventRows}</table>`);
}
