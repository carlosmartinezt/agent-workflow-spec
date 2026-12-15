import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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

CREATE INDEX IF NOT EXISTS idx_runs_workflow_started ON runs(workflow, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_step_attempts_run ON step_attempts(run_id, id);
CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id, id);
`;

export function getTraceStorePath(config = {}) {
  const store = config?.traceStore;
  if (store === false || store?.type === "none") return null;
  if (typeof store === "string") return resolve(store);
  if (store?.path) return resolve(store.path);
  return join(resolve(config?.runsDir ?? "runs"), "traces.sqlite");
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

/**
 * Resolve optional remote trace webhook configuration from config.json or environment variables.
 * Supports:
 *   - config.traceWebhook = "https://.../api/ingest"
 *   - config.traceWebhook = { url, routineName?, token?, tokenEnv?, timeoutMs? }
 *   - AGENT_WORKFLOW_TRACE_WEBHOOK_URL, AGENT_WORKFLOW_ROUTINE_NAME, AGENT_WORKFLOW_TRACE_WEBHOOK_TOKEN
 */
export function resolveTraceWebhook(config = {}, overrides = {}) {
  if (config?.traceWebhook === false && !overrides.url) return null;
  const raw = typeof config?.traceWebhook === "string"
    ? { url: config.traceWebhook }
    : (config?.traceWebhook && typeof config.traceWebhook === "object" ? config.traceWebhook : {});

  const url = (overrides.url ?? raw.url ?? process.env.AGENT_WORKFLOW_TRACE_WEBHOOK_URL ?? "").trim();
  if (!url) return null;

  const routineName = (
    overrides.routineName ??
    raw.routineName ??
    process.env.AGENT_WORKFLOW_ROUTINE_NAME ??
    config?.project ??
    ""
  ).trim() || null;

  const tokenFromEnv = raw.tokenEnv ? process.env[raw.tokenEnv] : undefined;
  const token = (
    overrides.token ??
    raw.token ??
    tokenFromEnv ??
    process.env.AGENT_WORKFLOW_TRACE_WEBHOOK_TOKEN ??
    ""
  ).trim() || null;

  const timeoutMs = Number.isFinite(Number(overrides.timeoutMs ?? raw.timeoutMs))
    ? Math.max(500, Number(overrides.timeoutMs ?? raw.timeoutMs))
    : 5000;

  return { url, routineName, token, timeoutMs };
}

/**
 * Push a recorded run trace from SQLite to an HTTP trace webhook endpoint.
 * Never throws when strict is false (default) so webhook downtime cannot break a workflow run.
 */
export async function pushRunTrace(config = {}, runId, options = {}) {
  const webhook = resolveTraceWebhook(config, options);
  if (!webhook) return { pushed: false, skipped: true, reason: "unconfigured" };

  const trace = getRunTrace(config, runId);
  if (!trace) return { pushed: false, skipped: false, reason: "not_found" };

  const headers = { "Content-Type": "application/json" };
  if (webhook.token) {
    headers.Authorization = `Bearer ${webhook.token}`;
  }

  const body = JSON.stringify({
    ...(webhook.routineName ? { routineName: webhook.routineName } : {}),
    ...trace,
  });

  try {
    const res = await fetch(webhook.url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(webhook.timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const detail = `HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`;
      if (!options.silent) {
        console.error(`WARN  traceWebhook push failed for ${runId} (${detail})`);
      }
      return { pushed: false, status: res.status, error: detail };
    }
    return { pushed: true, status: res.status, runId };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!options.silent) {
      console.error(`WARN  traceWebhook push failed for ${runId} (${message})`);
    }
    return { pushed: false, status: null, error: message };
  }
}
