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
    doc?.trace_version === "0.1" &&
      run && typeof run.run_id === "string" && run.run_id && typeof run.workflow === "string" &&
      typeof run.status === "string" && typeof run.trigger === "string" && run.trigger &&
      typeof run.started_at === "string" &&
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
        const filters = Object.fromEntries(Object.keys(FACETS).map((k) => [k, url.searchParams.get(k)]));
        return send(200, listPage(await store.list({ limit: 500 }), filters));
      }
      const match = url.pathname.match(/^\/runs\/(.+?)(\.json)?$/);
      if (match) {
        const doc = await store.get(decodeURIComponent(match[1]));
        if (!doc) return send(404, page("Not found", `<a href="/" class="eye">← Traces</a><h1>Run not found</h1>`));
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
const dur = (ms) => (ms == null ? "–" : ms < 1000 ? `${Math.round(ms)}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);
const time = (iso, relative) => (iso ? `<time datetime="${esc(iso)}"${relative ? " data-rel" : ""}>${esc(iso.slice(0, 16).replace("T", " "))}</time>` : "–");
const usd = (n) => (n ? `$${n.toFixed(n < 1 ? 4 : 2)}` : "–");
const tokens = (s) => (s.input_tokens != null || s.output_tokens != null ? sum([s.input_tokens, s.output_tokens]) : s.estimated_tokens);
const num = (n) => (n ? n.toLocaleString("en-US") : "–");
const runLink = (run) => `/runs/${encodeURIComponent(run.run_id)}`;

// Status names shown to people, and the tone that picks the dot and bar color.
const LABELS = { done: "Done", succeeded: "Done", pass: "Passed", failed: "Failed", fail: "Failed", needs_input: "Needs you", waiting_for_llm: "Waiting for agent", running: "Running" };
const TONES = { done: "ok", succeeded: "ok", pass: "ok", failed: "bad", fail: "bad", needs_input: "you", waiting_for_llm: "wait", running: "wait" };
const label = (s) => LABELS[s] ?? String(s ?? "unknown").replace(/_/g, " ");
const tone = (s) => TONES[s] ?? "idle";
const status = (s) => `<span class="st ${tone(s)}" title="${esc(s)}">${esc(label(s))}</span>`;
const stat = (name, value, cls = "") => `<div><span class="eye">${name}</span><b class="${cls}">${value}</b></div>`;
const successRate = (docs) => {
  const ended = docs.filter((d) => ["ok", "bad"].includes(tone(d.run.status)));
  return ended.length ? `${Math.round((ended.filter((d) => tone(d.run.status) === "ok").length / ended.length) * 100)}%` : "–";
};

const FACETS = {
  project: (d) => d.project ?? "No project",
  workflow: (d) => d.run.workflow,
  status: (d) => label(d.run.status),
  trigger: (d) => d.run.trigger ?? "manual",
};
const matches = (d, filters, skip) => Object.keys(FACETS).every((k) => k === skip || !filters[k] || FACETS[k](d) === filters[k]);
const qs = (filters, change) => {
  const p = new URLSearchParams(Object.entries({ ...filters, ...change }).filter(([, v]) => v));
  return p.size ? `/?${p}` : "/";
};

const CSS = `
@font-face{font-family:"Replit Diatype";src:url(https://cdn.replit.com/fonts/ReplitDiatypeVariable.woff2) format("woff2");font-weight:200 1000;font-display:swap}
@font-face{font-family:"Replit Diatype Mono";src:url(https://cdn.replit.com/fonts/ReplitDiatypeMonoVariable.woff2) format("woff2");font-weight:200 1000;font-display:swap}
:root{--bg:#fff;--fg:#181818;--mute:#767270;--line:#EDEDEC;--card:#EDEDEC;--accent:#FF3C00;--ok:#1F9D55;--bad:#D92D20}
@media(prefers-color-scheme:dark){:root{--bg:#181818;--fg:#EDEDEC;--mute:#9a9694;--line:#2c2c2c;--card:#262626}}
*{box-sizing:border-box}body{margin:0 auto;max-width:1200px;padding:28px 20px 60px;background:var(--bg);color:var(--fg);font:14px/1.3 "Replit Diatype",ui-sans-serif,system-ui,sans-serif;letter-spacing:-.01em;font-variant-numeric:tabular-nums}
a{color:inherit;text-decoration:none}a:hover b,p a,dd a{text-decoration:underline}b{font-weight:500}.mute{color:var(--mute)}
h1{font-size:28px;font-weight:400;letter-spacing:-.03em;line-height:1;margin:6px 0 20px;display:flex;gap:12px;align-items:center;flex-wrap:wrap}
.eye,th{font:500 11px/1.3 "Replit Diatype Mono",ui-monospace,monospace;text-transform:uppercase;letter-spacing:.05em;color:var(--mute)}
.stats{display:flex;flex-wrap:wrap;margin:0 0 24px}.stats div{padding:0 28px 0 0;margin:0 28px 8px 0;border-right:1px solid var(--line)}.stats div:last-child{border:0}
.stats b{display:block;font-size:22px;font-weight:400;letter-spacing:-.02em;margin-top:4px}.stats .bad{color:var(--bad)}.stats .you{color:var(--accent)}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px;margin:0 0 28px}.card{background:var(--card);border-radius:8px;padding:14px;display:grid;gap:8px}
.hist{display:flex;gap:3px;align-items:flex-end;height:22px}.hist a{flex:0 0 8px;height:100%;border-radius:2px;background:var(--mute)}.hist a:hover{opacity:.6}
.ok{--c:var(--ok)}.bad{--c:var(--bad)}.you{--c:var(--accent)}.wait,.idle{--c:var(--mute)}.hist a,.bar i,.st:before{background:var(--c,var(--mute))}
.cols{display:grid;grid-template-columns:190px 1fr;gap:32px;align-items:start}@media(max-width:800px){.cols{grid-template-columns:1fr}}
aside h2{margin:0 0 6px}aside h2:not(:first-child){margin-top:20px}aside a{display:flex;justify-content:space-between;gap:8px;padding:5px 8px;margin:0 -8px;border-radius:6px;color:var(--mute)}
aside a:hover,aside a.on{background:var(--card);color:var(--fg)}aside a.on span:first-child{font-weight:500}
.scroll{overflow-x:auto}table{width:100%;border-collapse:collapse}th{text-align:left}th,td{padding:9px 14px 9px 0;border-bottom:1px solid var(--line);vertical-align:middle;white-space:nowrap}
td.w{white-space:normal;word-break:break-word}td.n,th.n,.n{text-align:right}tr[data-href]{cursor:pointer}tr[data-href]:hover td{background:color-mix(in srgb,var(--card) 45%,transparent)}
.st{display:inline-flex;align-items:center;gap:6px;line-height:1;padding:5px 7px;border-radius:5px;background:var(--card);font-size:12px;font-weight:500;letter-spacing:0}
.st:before{content:"";width:7px;height:7px;border-radius:50%}.tag{font-size:11px;color:var(--mute);background:var(--card);border-radius:4px;padding:2px 5px;line-height:1}
.mini{height:3px;background:var(--line);border-radius:2px;margin-top:4px}.mini i{display:block;height:3px;border-radius:2px;background:var(--mute)}
.note{background:var(--card);border-radius:8px;padding:14px;margin:0 0 20px;display:grid;gap:4px}.note p{margin:0;white-space:pre-wrap}
h2.sec{font-size:16px;font-weight:500;margin:28px 0 10px}
.row summary,.axis{display:grid;grid-template-columns:minmax(150px,220px) 1fr 70px 70px;gap:14px;align-items:center;padding:8px 0;border-bottom:1px solid var(--line)}
.row summary{cursor:pointer;list-style:none}.row summary::-webkit-details-marker{display:none}.row summary:hover,.row[open] summary{background:color-mix(in srgb,var(--card) 45%,transparent)}
.row .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.axis{color:var(--mute);font-size:12px}.axis span:nth-child(2){display:flex;justify-content:space-between}
.bar{position:relative;height:14px;background:color-mix(in srgb,var(--line) 60%,transparent);border-radius:3px}.bar i{position:absolute;top:0;height:14px;border-radius:3px;min-width:3px}.bar i.code.ok{background:var(--mute)}.bar i.llm.ok{background:var(--fg)}
dl{display:grid;grid-template-columns:110px 1fr;gap:6px 14px;margin:0;padding:12px 0 16px;border-bottom:1px solid var(--line)}dt{color:var(--mute)}dd{margin:0;word-break:break-word}
code{font:12px "Replit Diatype Mono",ui-monospace,monospace;color:var(--mute);word-break:break-all}code b{color:var(--fg);font-weight:400}
.legend{display:flex;gap:14px;font-size:12px;color:var(--mute);margin:8px 0 0}.legend i{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:5px}
details.ev>summary{cursor:pointer;font-size:16px;font-weight:500;margin:28px 0 10px}`;

// Local times, "2h ago" style times, and whole-row links.
const SCRIPT = `
for(const t of document.querySelectorAll("time")){const d=new Date(t.dateTime),m=(Date.now()-d)/6e4,full=d.toLocaleString([], {dateStyle:"medium",timeStyle:"short"});
t.title=full;t.textContent=!t.hasAttribute("data-rel")||m>10080?full:m<1?"just now":m<60?Math.floor(m)+"m ago":m<1440?Math.floor(m/60)+"h ago":Math.floor(m/1440)+"d ago"}
document.addEventListener("click",e=>{const r=e.target.closest("[data-href]");if(r&&!e.target.closest("a"))location=r.dataset.href})`;

function page(title, body, refresh = false) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">${refresh ? '<meta http-equiv="refresh" content="30">' : ""}
<title>${esc(title)}</title><style>${CSS}</style></head><body>${body}
<script>${SCRIPT}</script>
</body></html>`;
}

function listPage(all, filters) {
  const docs = all.filter((d) => matches(d, filters));
  const count = (t) => docs.filter((d) => tone(d.run.status) === t).length;
  const longest = Math.max(1, ...docs.map((d) => d.run.duration_ms ?? 0));

  // One card per workflow: its recent runs as a strip, oldest to newest. Dry runs are left out.
  const groups = new Map();
  for (const d of docs.filter((x) => !x.run.dry_run)) {
    const key = `${FACETS.project(d)}\n${d.run.workflow}`;
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }
  const cards = [...groups.values()].map((runs) => {
    const first = runs[0];
    const timed = runs.filter((d) => d.run.duration_ms != null);
    const strip = runs.slice(0, 24).reverse().map((d) => `<a href="${runLink(d.run)}" class="${tone(d.run.status)}" title="${esc(label(d.run.status))}" aria-label="${esc(label(d.run.status))} run"></a>`).join("");
    return `<div class="card"><div><a href="${qs(filters, { project: FACETS.project(first), workflow: first.run.workflow })}"><b>${esc(first.run.workflow)}</b></a> <span class="mute">${esc(first.project ?? "")}</span></div>
<div class="hist">${strip}</div>
<div class="mute">${successRate(runs)} success · avg ${dur(timed.length ? sum(timed.map((d) => d.run.duration_ms)) / timed.length : null)} · last ${time(first.run.started_at, true)}</div></div>`;
  }).join("");

  // Each filter group counts the runs that match the other active filters.
  const facets = Object.keys(FACETS).map((k) => {
    const counts = new Map(filters[k] ? [[filters[k], 0]] : []);
    for (const d of all) if (matches(d, filters, k)) counts.set(FACETS[k](d), (counts.get(FACETS[k](d)) ?? 0) + 1);
    const links = [...counts].sort((a, b) => b[1] - a[1]).map(([value, n]) =>
      `<a href="${qs(filters, { [k]: filters[k] === value ? null : value })}" class="${filters[k] === value ? "on" : ""}"><span>${esc(value)}</span><span>${n}</span></a>`);
    return `<h2 class="eye">${k}</h2>${links.join("")}`;
  }).join("");

  const rows = docs.map(({ project, run, step_attempts: s }) => `<tr data-href="${runLink(run)}">
<td>${status(run.status)}</td><td><a href="${runLink(run)}"><b>${esc(run.workflow)}</b></a>${run.dry_run ? ' <span class="tag">dry run</span>' : ""}</td>
<td class="mute">${esc(project ?? "–")}</td><td class="mute">${time(run.started_at, true)}</td><td class="mute">${esc(run.trigger ?? "")}</td>
<td class="n">${dur(run.duration_ms)}<div class="mini"><i style="width:${(((run.duration_ms ?? 0) / longest) * 100).toFixed(1)}%"></i></div></td>
<td class="n">${s.filter((x) => x.kind === "code").length} / ${s.filter((x) => x.kind === "llm").length}</td>
<td class="n">${num(sum(s.map(tokens)))}</td><td class="n">${usd(sum(s.map((x) => x.cost_usd)))}</td></tr>`).join("");

  const filtered = Object.values(filters).some(Boolean);
  const table = docs.length
    ? `<div class="scroll"><table><tr><th>Status</th><th>Workflow</th><th>Project</th><th>Started</th><th>Trigger</th><th class="n">Duration</th><th class="n">Code / LLM</th><th class="n">Tokens</th><th class="n">Cost</th></tr>${rows}</table></div>`
    : `<p class="mute">${filtered ? "No runs match these filters." : "No runs yet. Point a runner's traceWebhook at <code>/ingest</code>."}</p>`;
  return page("Traces", `<span class="eye">Agent Workflow</span><h1>Traces</h1>
<div class="stats">${stat("Runs", docs.length)}${stat("Success", successRate(docs))}${stat("Failed", count("bad"), count("bad") ? "bad" : "")}${stat("Need you", count("you"), count("you") ? "you" : "")}
${stat("Tokens", num(sum(docs.flatMap((d) => d.step_attempts.map(tokens)))))}${stat("Cost", usd(sum(docs.flatMap((d) => d.step_attempts.map((s) => s.cost_usd)))))}</div>
${cards ? `<div class="cards">${cards}</div>` : ""}
<div class="cols"><aside>${facets}${filtered ? '<p><a href="/">Clear filters</a></p>' : ""}</aside><div>${table}</div></div>`, true);
}

function runPage({ project, run, step_attempts: steps, events }) {
  const t0 = Date.parse(run.started_at);
  const total = Math.max(1, (run.ended_at ? Date.parse(run.ended_at) : Math.max(t0, ...steps.map((s) => Date.parse(s.ended_at ?? s.started_at)))) - t0);
  const bar = (s) => {
    const left = Math.min(99, ((Date.parse(s.started_at) - t0) / total) * 100);
    const width = Math.min(100 - left, ((s.duration_ms ?? 0) / total) * 100);
    return `<span class="bar"><i class="${esc(s.kind)} ${tone(s.status)}" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%"></i></span>`;
  };
  const field = (name, value) => (value ? `<dt>${name}</dt><dd>${value}</dd>` : "");
  const stepRows = steps.map((s) => `<details class="row"><summary>
<span class="nm">${esc(s.step_id)} <span class="tag">${s.kind === "llm" ? "LLM" : "code"}</span>${s.attempt > 1 ? ` <span class="tag">try ${s.attempt}</span>` : ""}</span>
${bar(s)}<span class="n">${dur(s.duration_ms)}</span><span class="n mute">${num(tokens(s))}</span></summary>
<dl>${field("Status", status(s.status))}${field("Summary", esc(s.summary))}${field("Model", esc(s.model))}
${field("Tokens", tokens(s) ? `${num(tokens(s))}${s.input_tokens == null && s.output_tokens == null ? " (estimated)" : ` (${num(s.input_tokens)} in, ${num(s.output_tokens)} out)`}` : "")}
${field("Cost", s.cost_usd ? usd(s.cost_usd) : "")}${field("Started", time(s.started_at))}${field("Artifact", s.artifact_path ? `<code>${esc(s.artifact_path)}</code>` : "")}</dl></details>`).join("");
  const detail = (d) => (d && typeof d === "object" && !Array.isArray(d)
    ? Object.entries(d).map(([k, v]) => `<b>${esc(k)}</b> ${esc(typeof v === "string" ? v : JSON.stringify(v))}`).join(" · ")
    : d == null ? "" : esc(JSON.stringify(d)));
  const eventRows = events.map((e) => `<tr><td class="mute">+${dur(Math.max(0, Date.parse(e.timestamp) - t0))}</td><td>${esc(e.event_type)}</td><td class="mute">${esc(e.step_id ?? "")}</td>
<td class="w"><code>${detail(e.detail)}</code></td></tr>`).join("");
  const ask = run.status === "needs_input" ? events.findLast((e) => e.event_type === "step.needs_input")?.detail : null;
  const llm = steps.filter((s) => s.kind === "llm").length;
  return page(run.workflow, `<a href="/" class="eye">← Traces</a>
<h1>${esc(run.workflow)} ${status(run.status)}${run.dry_run ? ' <span class="tag">dry run</span>' : ""}</h1>
<div class="stats">${stat("Duration", dur(run.duration_ms))}${stat("Steps", `${steps.length - llm} code · ${llm} LLM`)}${stat("Retries", steps.filter((s) => s.attempt > 1).length)}
${stat("Tokens", num(sum(steps.map(tokens))))}${stat("Cost", usd(sum(steps.map((s) => s.cost_usd))))}${stat("Started", time(run.started_at))}</div>
${ask ? `<div class="note"><span class="eye">Waiting for your answer${ask.escalation?.channel ? ` · sent by ${esc(ask.escalation.channel)}` : ""}</span><p>${esc(ask.question ?? ask.summary ?? "")}</p></div>` : ""}
${run.error ? `<div class="note"><span class="eye">Error</span><p>${esc(run.error)}</p></div>` : ""}
<h2 class="sec">Steps</h2>
<div class="scroll"><div style="min-width:560px"><div class="axis"><span>Step</span><span><span>0s</span><span>${dur(total)}</span></span><span class="n">Duration</span><span class="n">Tokens</span></div>
${stepRows || '<p class="mute">No steps recorded yet.</p>'}</div></div>
<div class="legend"><span><i style="background:var(--mute)"></i>Code</span><span><i style="background:var(--fg)"></i>LLM</span><span><i style="background:var(--bad)"></i>Failed</span><span><i style="background:var(--accent)"></i>Needs you</span><span>Click a step for details</span></div>
<details class="ev" open><summary>Events (${events.length})</summary>
<div class="scroll"><table><tr><th>Time</th><th>Event</th><th>Step</th><th>Detail</th></tr>${eventRows}</table></div></details>
<p class="mute">${[project, run.trigger, run.runner, run.git_sha && `git ${run.git_sha.slice(0, 7)}`, run.run_id].filter(Boolean).map(esc).join(" · ")} · <a href="${runLink(run)}.json">Raw JSON</a></p>`);
}
