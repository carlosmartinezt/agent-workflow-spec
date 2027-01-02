import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  workflow TEXT NOT NULL,
  status TEXT NOT NULL,
  dry_run INTEGER NOT NULL DEFAULT 0,
  trigger TEXT NOT NULL DEFAULT 'manual',
  runner TEXT,
  git_sha TEXT,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  duration_ms INTEGER,
  error TEXT
);

CREATE TABLE IF NOT EXISTS step_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  duration_ms INTEGER,
  summary TEXT,
  artifact_path TEXT,
  model TEXT,
  input_chars INTEGER,
  output_chars INTEGER,
  estimated_tokens INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cost_usd REAL
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  step_id TEXT,
  event_type TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  detail_json TEXT
);

CREATE TABLE IF NOT EXISTS factory_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workflow TEXT NOT NULL,
  event_type TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  detail_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_runs_workflow_started ON runs(workflow, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_step_attempts_run ON step_attempts(run_id, id);
CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id, id);
CREATE INDEX IF NOT EXISTS idx_factory_events_workflow ON factory_events(workflow, id);
`;

export function getTraceStorePath(config = {}) {
  const store = config?.traceStore;
  if (store === false || store?.type === "none") return null;
  if (typeof store === "string") return resolve(store);
  if (store?.path) return resolve(store.path);
  return join(resolve(config?.runsDir ?? "workflows/.runs"), "traces.sqlite");
}

export function detectGitSha() {
  try {
    const res = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status === 0 && res.stdout) return res.stdout.trim() || null;
  } catch {
    // Ignore git lookup errors outside repositories.
  }
  return null;
}

function durationBetween(startedAt, endedAt) {
  const start = Date.parse(startedAt);
  const end = Date.parse(endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

function withTraceDb(config, fn, { create = true } = {}) {
  const dbPath = getTraceStorePath(config);
  if (!dbPath) return null;
  if (!create && !existsSync(dbPath)) return null;
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(SCHEMA_SQL);
    const cols = db.prepare("PRAGMA table_info(runs)").all();
    if (!cols.some((col) => col.name === "trigger")) {
      db.exec("ALTER TABLE runs ADD COLUMN trigger TEXT NOT NULL DEFAULT 'manual';");
    }
    const stepCols = new Set(db.prepare("PRAGMA table_info(step_attempts)").all().map((c) => c.name));
    const stepMigrations = [
      ["model", "TEXT"],
      ["input_chars", "INTEGER"],
      ["output_chars", "INTEGER"],
      ["estimated_tokens", "INTEGER"],
      ["input_tokens", "INTEGER"],
      ["output_tokens", "INTEGER"],
      ["cost_usd", "REAL"],
    ];
    for (const [name, type] of stepMigrations) {
      if (!stepCols.has(name)) {
        db.exec(`ALTER TABLE step_attempts ADD COLUMN ${name} ${type};`);
      }
    }
    return fn(db);
  } finally {
    db.close();
  }
}

function ensureRunRow(db, manifest) {
  if (!manifest?.runId) return;
  db.prepare(`
    INSERT OR IGNORE INTO runs (
      run_id, workflow, status, dry_run, trigger, runner, git_sha, started_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    manifest.runId,
    manifest.workflow ?? "unknown",
    manifest.status ?? "running",
    manifest.dryRun ? 1 : 0,
    manifest.trigger ?? "manual",
    manifest.runner ?? null,
    manifest.gitSha ?? null,
    manifest.startedAt ?? new Date().toISOString(),
    manifest.updatedAt ?? new Date().toISOString(),
  );
}

export function traceRunStarted(config, manifest, detail = {}) {
  return withTraceDb(config, (db) => {
    db.prepare(`
      INSERT INTO runs (
        run_id, workflow, status, dry_run, trigger, runner, git_sha, started_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        status = excluded.status,
        updated_at = excluded.updated_at
    `).run(
      manifest.runId,
      manifest.workflow,
      manifest.status,
      manifest.dryRun ? 1 : 0,
      manifest.trigger ?? "manual",
      manifest.runner ?? null,
      manifest.gitSha ?? null,
      manifest.startedAt,
      manifest.updatedAt,
    );
    db.prepare(`
      INSERT INTO events (run_id, step_id, event_type, timestamp, detail_json)
      VALUES (?, NULL, ?, ?, ?)
    `).run(
      manifest.runId,
      "run.started",
      manifest.startedAt,
      JSON.stringify({
        workflow: manifest.workflow,
        dryRun: Boolean(manifest.dryRun),
        trigger: manifest.trigger ?? "manual",
        runner: manifest.runner ?? null,
        gitSha: manifest.gitSha ?? null,
        ...detail,
      }),
    );
  });
}

export function traceRunUpdated(config, manifest, { endedAt = null, error = null } = {}) {
  return withTraceDb(config, (db) => {
    ensureRunRow(db, manifest);
    const durationMs = endedAt ? durationBetween(manifest.startedAt, endedAt) : null;
    db.prepare(`
      UPDATE runs
      SET status = ?,
          updated_at = ?,
          ended_at = COALESCE(?, ended_at),
          duration_ms = COALESCE(?, duration_ms),
          error = ?
      WHERE run_id = ?
    `).run(
      manifest.status,
      manifest.updatedAt,
      endedAt,
      durationMs,
      error,
      manifest.runId,
    );
  });
}

export function traceEvent(config, manifest, { stepId = null, eventType, timestamp, detail = null }) {
  return withTraceDb(config, (db) => {
    ensureRunRow(db, manifest);
    db.prepare(`
      INSERT INTO events (run_id, step_id, event_type, timestamp, detail_json)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      manifest.runId,
      stepId,
      eventType,
      timestamp,
      detail == null ? null : JSON.stringify(detail),
    );
  });
}

export function traceStepStart(
  config,
  manifest,
  { stepId, kind, status = "running", startedAt, artifactPath = null, inputChars = null, model = null, detail = null },
) {
  return withTraceDb(config, (db) => {
    ensureRunRow(db, manifest);
    if (kind === "llm") {
      const open = db.prepare(`
        SELECT id, attempt FROM step_attempts
        WHERE run_id = ? AND step_id = ? AND ended_at IS NULL
        ORDER BY id DESC LIMIT 1
      `).get(manifest.runId, stepId);
      if (open) return { attemptId: Number(open.id), attempt: Number(open.attempt), reused: true };
    }

    const row = db.prepare(`
      SELECT COALESCE(MAX(attempt), 0) AS max_attempt
      FROM step_attempts
      WHERE run_id = ? AND step_id = ?
    `).get(manifest.runId, stepId);
    const attempt = Number(row?.max_attempt ?? 0) + 1;

    const info = db.prepare(`
      INSERT INTO step_attempts (
        run_id, step_id, kind, attempt, status, started_at, artifact_path, model, input_chars
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(manifest.runId, stepId, kind, attempt, status, startedAt, artifactPath, model, inputChars);

    db.prepare(`
      INSERT INTO events (run_id, step_id, event_type, timestamp, detail_json)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      manifest.runId,
      stepId,
      "step.started",
      startedAt,
      JSON.stringify({ kind, attempt, ...(detail ?? {}) }),
    );

    return { attemptId: Number(info.lastInsertRowid), attempt, reused: false };
  });
}

export function traceStepFinish(
  config,
  manifest,
  {
    stepId,
    attemptId = null,
    kind,
    status,
    endedAt,
    summary = null,
    artifactPath = null,
    model = null,
    inputChars = null,
    outputChars = null,
    estimatedTokens = null,
    inputTokens = null,
    outputTokens = null,
    costUsd = null,
  },
) {
  return withTraceDb(config, (db) => {
    ensureRunRow(db, manifest);
    let target = null;
    if (attemptId != null) {
      target = db.prepare(`SELECT id, attempt, started_at, input_chars FROM step_attempts WHERE id = ?`).get(attemptId);
    } else {
      target = db.prepare(`
        SELECT id, attempt, started_at, input_chars FROM step_attempts
        WHERE run_id = ? AND step_id = ? AND ended_at IS NULL
        ORDER BY id DESC LIMIT 1
      `).get(manifest.runId, stepId);
    }

    if (target) {
      const durationMs = durationBetween(target.started_at, endedAt);
      const finalInputChars = inputChars ?? (target.input_chars == null ? null : Number(target.input_chars));
      const finalEstimatedTokens =
        estimatedTokens ??
        (finalInputChars != null || outputChars != null
          ? Math.ceil(((finalInputChars ?? 0) + (outputChars ?? 0)) / 4)
          : null);
      db.prepare(`
        UPDATE step_attempts
        SET status = ?,
            ended_at = ?,
            duration_ms = ?,
            summary = ?,
            artifact_path = COALESCE(?, artifact_path),
            model = COALESCE(?, model),
            input_chars = COALESCE(?, input_chars),
            output_chars = COALESCE(?, output_chars),
            estimated_tokens = COALESCE(?, estimated_tokens),
            input_tokens = COALESCE(?, input_tokens),
            output_tokens = COALESCE(?, output_tokens),
            cost_usd = COALESCE(?, cost_usd)
        WHERE id = ?
      `).run(
        status,
        endedAt,
        durationMs,
        summary,
        artifactPath,
        model,
        finalInputChars,
        outputChars,
        finalEstimatedTokens,
        inputTokens,
        outputTokens,
        costUsd,
        target.id,
      );
      return { attemptId: Number(target.id), attempt: Number(target.attempt), durationMs };
    }

    const prev = db.prepare(`
      SELECT attempt, ended_at, input_chars FROM step_attempts
      WHERE run_id = ? AND step_id = ?
      ORDER BY id DESC LIMIT 1
    `).get(manifest.runId, stepId);
    const attempt = Number(prev?.attempt ?? 0) + 1;
    const startedAt = prev?.ended_at ?? manifest.updatedAt ?? endedAt;
    const durationMs = durationBetween(startedAt, endedAt);
    const finalInputChars = inputChars ?? (prev?.input_chars == null ? null : Number(prev.input_chars));
    const finalEstimatedTokens =
      estimatedTokens ??
      (finalInputChars != null || outputChars != null
        ? Math.ceil(((finalInputChars ?? 0) + (outputChars ?? 0)) / 4)
        : null);

    const info = db.prepare(`
      INSERT INTO step_attempts (
        run_id, step_id, kind, attempt, status, started_at, ended_at, duration_ms, summary, artifact_path,
        model, input_chars, output_chars, estimated_tokens, input_tokens, output_tokens, cost_usd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      manifest.runId,
      stepId,
      kind,
      attempt,
      status,
      startedAt,
      endedAt,
      durationMs,
      summary,
      artifactPath,
      model,
      finalInputChars,
      outputChars,
      finalEstimatedTokens,
      inputTokens,
      outputTokens,
      costUsd,
    );

    return { attemptId: Number(info.lastInsertRowid), attempt, durationMs };
  });
}

function mapRunRow(row) {
  return {
    runId: row.run_id,
    workflow: row.workflow,
    status: row.status,
    dryRun: Boolean(row.dry_run),
    trigger: row.trigger ?? "manual",
    runner: row.runner,
    gitSha: row.git_sha,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    llmAttempts: row.llm_attempts == null ? 0 : Number(row.llm_attempts),
    estimatedTokens: row.estimated_tokens == null ? null : Number(row.estimated_tokens),
    inputTokens: row.input_tokens == null ? null : Number(row.input_tokens),
    outputTokens: row.output_tokens == null ? null : Number(row.output_tokens),
    costUsd: row.cost_usd == null ? null : Number(row.cost_usd),
    error: row.error,
  };
}

function mapStepRow(row) {
  return {
    id: Number(row.id),
    runId: row.run_id,
    stepId: row.step_id,
    kind: row.kind,
    attempt: Number(row.attempt),
    status: row.status,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    summary: row.summary,
    artifactPath: row.artifact_path,
    model: row.model ?? null,
    inputChars: row.input_chars == null ? null : Number(row.input_chars),
    outputChars: row.output_chars == null ? null : Number(row.output_chars),
    estimatedTokens: row.estimated_tokens == null ? null : Number(row.estimated_tokens),
    inputTokens: row.input_tokens == null ? null : Number(row.input_tokens),
    outputTokens: row.output_tokens == null ? null : Number(row.output_tokens),
    costUsd: row.cost_usd == null ? null : Number(row.cost_usd),
  };
}

function mapEventRow(row) {
  let detail = null;
  if (row.detail_json) {
    try {
      detail = JSON.parse(row.detail_json);
    } catch {
      detail = row.detail_json;
    }
  }
  return {
    id: Number(row.id),
    runId: row.run_id,
    stepId: row.step_id,
    eventType: row.event_type,
    timestamp: row.timestamp,
    detail,
  };
}

const RUN_SELECT_SQL = `
  SELECT r.*,
    (SELECT COUNT(*) FROM step_attempts s WHERE s.run_id = r.run_id AND s.kind = 'llm') AS llm_attempts,
    (SELECT SUM(s.estimated_tokens) FROM step_attempts s WHERE s.run_id = r.run_id) AS estimated_tokens,
    (SELECT SUM(s.input_tokens) FROM step_attempts s WHERE s.run_id = r.run_id) AS input_tokens,
    (SELECT SUM(s.output_tokens) FROM step_attempts s WHERE s.run_id = r.run_id) AS output_tokens,
    (SELECT SUM(s.cost_usd) FROM step_attempts s WHERE s.run_id = r.run_id) AS cost_usd
  FROM runs r
`;

export function listTraceRuns(config = {}, { workflow, limit = 20 } = {}) {
  const rows = withTraceDb(
    config,
    (db) => {
      if (workflow) {
        return db.prepare(`
          ${RUN_SELECT_SQL}
          WHERE r.workflow = ?
          ORDER BY r.started_at DESC
          LIMIT ?
        `).all(workflow, limit);
      }
      return db.prepare(`
        ${RUN_SELECT_SQL}
        ORDER BY r.started_at DESC
        LIMIT ?
      `).all(limit);
    },
    { create: false },
  );
  return (rows ?? []).map(mapRunRow);
}

export function getRunTrace(config = {}, runId) {
  return withTraceDb(
    config,
    (db) => {
      const runRow = db.prepare(`${RUN_SELECT_SQL} WHERE r.run_id = ?`).get(runId);
      if (!runRow) return null;
      const stepRows = db.prepare(`
        SELECT * FROM step_attempts
        WHERE run_id = ?
        ORDER BY id ASC
      `).all(runId);
      const eventRows = db.prepare(`
        SELECT * FROM events
        WHERE run_id = ?
        ORDER BY id ASC
      `).all(runId);
      return {
        run: mapRunRow(runRow),
        steps: stepRows.map(mapStepRow),
        events: eventRows.map(mapEventRow),
      };
    },
    { create: false },
  );
}

// ---------------------------------------------------------------------------
// Remote trace export (SPEC.md "Remote trace export", trace.schema.json)
// ---------------------------------------------------------------------------

export const TRACE_VERSION = "0.1";
const DEFAULT_TRACE_TOKEN_ENV = "AGENT_WORKFLOW_TRACE_WEBHOOK_TOKEN";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Resolve the optional trace webhook from config.json or the environment.
 *   - config.traceWebhook = "https://.../traces"
 *   - config.traceWebhook = { url, tokenEnv?, timeoutMs? }
 *   - config.traceWebhook = false disables export (an explicit override URL still works)
 *   - AGENT_WORKFLOW_TRACE_WEBHOOK_URL supplies the URL when config does not.
 * The bearer token is read from the environment variable named by tokenEnv
 * (default AGENT_WORKFLOW_TRACE_WEBHOOK_TOKEN). Tokens never live in config.json.
 */
export function resolveTraceWebhook(config = {}, overrides = {}) {
  const setting = config?.traceWebhook;
  const raw = typeof setting === "string" ? { url: setting } : setting && typeof setting === "object" ? setting : {};
  const configured = setting === false ? "" : (raw.url ?? process.env.AGENT_WORKFLOW_TRACE_WEBHOOK_URL ?? "");
  const url = String(overrides.url ?? configured).trim();
  if (!url) return null;

  const tokenEnv = raw.tokenEnv ?? DEFAULT_TRACE_TOKEN_ENV;
  const token = String(overrides.token ?? process.env[tokenEnv] ?? "").trim() || null;
  const timeoutRaw = Number(overrides.timeoutMs ?? raw.timeoutMs);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? Math.max(500, timeoutRaw) : 5000;
  return { url, tokenEnv, token, timeoutMs };
}

/** Exports must use HTTPS. Plain HTTP is allowed only for localhost receivers. */
export function checkTraceWebhookUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: `invalid URL: ${url}` };
  }
  if (parsed.protocol === "https:") return { ok: true };
  if (parsed.protocol === "http:" && LOCAL_HOSTS.has(parsed.hostname)) return { ok: true };
  return { ok: false, reason: `must use https (http is allowed only for localhost): ${parsed.origin}` };
}

function resolveTraceProject(config = {}, overrides = {}) {
  const value = overrides.project ?? process.env.AGENT_WORKFLOW_PROJECT ?? config?.project ?? "";
  return String(value).trim() || null;
}

function portableArtifactPath(config, artifactPath) {
  if (!artifactPath) return null;
  if (!isAbsolute(artifactPath)) return artifactPath;
  const rel = relative(resolve(config?.runsDir ?? "workflows/.runs"), artifactPath);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split(sep).join("/") : basename(artifactPath);
}

/**
 * Build the portable trace document for one run: a complete snapshot of the
 * run, its step attempts, and its events, using the trace store field names.
 * Returns null when the run is not in the local trace store.
 */
export function exportRunTrace(config = {}, runId, options = {}) {
  const trace = getRunTrace(config, runId);
  if (!trace) return null;
  const { run, steps, events } = trace;
  return {
    trace_version: TRACE_VERSION,
    project: resolveTraceProject(config, options),
    run: {
      run_id: run.runId,
      workflow: run.workflow,
      status: run.status,
      dry_run: run.dryRun,
      trigger: run.trigger,
      runner: run.runner ?? null,
      git_sha: run.gitSha ?? null,
      started_at: run.startedAt,
      updated_at: run.updatedAt,
      ended_at: run.endedAt ?? null,
      duration_ms: run.durationMs,
      error: run.error ?? null,
    },
    step_attempts: steps.map((s) => ({
      step_id: s.stepId,
      kind: s.kind,
      attempt: s.attempt,
      status: s.status,
      started_at: s.startedAt,
      ended_at: s.endedAt ?? null,
      duration_ms: s.durationMs,
      summary: s.summary ?? null,
      artifact_path: portableArtifactPath(config, s.artifactPath),
      model: s.model,
      input_chars: s.inputChars,
      output_chars: s.outputChars,
      estimated_tokens: s.estimatedTokens,
      input_tokens: s.inputTokens,
      output_tokens: s.outputTokens,
      cost_usd: s.costUsd,
    })),
    events: events.map((e) => ({
      step_id: e.stepId ?? null,
      event_type: e.eventType,
      timestamp: e.timestamp,
      detail: e.detail ?? null,
    })),
  };
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const RETRYABLE_STATUS = (status) => status === 429 || status >= 500;

/**
 * Send a run's trace document to the configured trace webhook.
 * Best effort: never throws, retries once on network errors, 429, or 5xx,
 * and prints a warning (unless silent) so a failed export never changes the run outcome.
 */
export async function pushRunTrace(config = {}, runId, options = {}) {
  const webhook = resolveTraceWebhook(config, options);
  if (!webhook) return { pushed: false, skipped: true, reason: "unconfigured", runId };

  const warn = (message) => {
    if (!options.silent) console.error(`WARN  trace export failed for ${runId} (${message})`);
  };

  const urlCheck = checkTraceWebhookUrl(webhook.url);
  if (!urlCheck.ok) {
    warn(`traceWebhook ${urlCheck.reason}`);
    return { pushed: false, status: null, error: `traceWebhook ${urlCheck.reason}`, runId };
  }

  const doc = exportRunTrace(config, runId, options);
  if (!doc) return { pushed: false, skipped: false, reason: "not_found", runId };

  const headers = { "Content-Type": "application/json" };
  if (webhook.token) headers.Authorization = `Bearer ${webhook.token}`;
  const body = JSON.stringify(doc);

  let lastError = null;
  let lastStatus = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const res = await fetch(webhook.url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(webhook.timeoutMs),
      });
      if (res.ok) return { pushed: true, status: res.status, runId };
      const text = await res.text().catch(() => "");
      lastStatus = res.status;
      lastError = `HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`;
      if (!RETRYABLE_STATUS(res.status)) break;
    } catch (err) {
      lastStatus = null;
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (attempt < 2) await sleep(250);
  }

  warn(lastError);
  return { pushed: false, status: lastStatus, error: lastError, runId };
}

/** Record a workflow-level factory/limit/concurrency event in traces.sqlite. */
export function traceFactoryEvent(config, { workflow, eventType, timestamp = new Date().toISOString(), detail = null }) {
  return withTraceDb(config, (db) => {
    db.prepare(`
      INSERT INTO factory_events (workflow, event_type, timestamp, detail_json)
      VALUES (?, ?, ?, ?)
    `).run(workflow, eventType, timestamp, detail == null ? null : JSON.stringify(detail));
  });
}

/** List workflow-level factory events from traces.sqlite. */
export function listFactoryEvents(config = {}, { workflow, limit = 50 } = {}) {
  const rows = withTraceDb(
    config,
    (db) => {
      if (workflow) {
        return db.prepare(`
          SELECT * FROM factory_events
          WHERE workflow = ?
          ORDER BY id DESC
          LIMIT ?
        `).all(workflow, limit);
      }
      return db.prepare(`
        SELECT * FROM factory_events
        ORDER BY id DESC
        LIMIT ?
      `).all(limit);
    },
    { create: false },
  );
  return (rows ?? []).map((row) => {
    let detail = null;
    if (row.detail_json) {
      try {
        detail = JSON.parse(row.detail_json);
      } catch {
        detail = row.detail_json;
      }
    }
    return {
      id: Number(row.id),
      workflow: row.workflow,
      eventType: row.event_type,
      timestamp: row.timestamp,
      detail,
    };
  });
}

/** Compute daily run count, last run start time, and trailing consecutive failures for a workflow. */
export function getWorkflowLimitStats(config = {}, workflow, { now = Date.now() } = {}) {
  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const dayStartIso = dayStart.toISOString();

  const stats = withTraceDb(
    config,
    (db) => {
      const todayRow = db.prepare(`
        SELECT COUNT(*) AS count
        FROM runs
        WHERE workflow = ? AND started_at >= ? AND status != 'noop'
      `).get(workflow, dayStartIso);

      const lastRow = db.prepare(`
        SELECT started_at
        FROM runs
        WHERE workflow = ?
        ORDER BY started_at DESC
        LIMIT 1
      `).get(workflow);

      const recentTerminal = db.prepare(`
        SELECT status
        FROM runs
        WHERE workflow = ? AND status IN ('done', 'failed')
        ORDER BY started_at DESC
        LIMIT 100
      `).all(workflow);

      let consecutiveFailures = 0;
      for (const row of recentTerminal) {
        if (row.status === "failed") consecutiveFailures += 1;
        else break;
      }

      return {
        runsToday: Number(todayRow?.count ?? 0),
        lastStartedAt: lastRow?.started_at ?? null,
        consecutiveFailures,
      };
    },
    { create: false },
  );

  return stats ?? { runsToday: 0, lastStartedAt: null, consecutiveFailures: 0 };
}
