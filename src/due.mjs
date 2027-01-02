import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const MONTH_NAMES = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const DOW_NAMES = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const WEEKDAY_MAP = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function parseAtom(raw, min, max, aliases) {
  const token = raw.trim().toLowerCase();
  if (aliases && Object.prototype.hasOwnProperty.call(aliases, token)) {
    return aliases[token];
  }
  if (!/^\d+$/.test(token)) {
    throw new Error(`Invalid cron token "${raw}".`);
  }
  const value = Number.parseInt(token, 10);
  if (value < min || value > max) {
    throw new Error(`Cron value "${raw}" out of range (${min}-${max}).`);
  }
  return value;
}

function parseCronField(raw, min, max, { aliases = null, wrapSevenToZero = false } = {}) {
  const text = String(raw).trim();
  if (!text) throw new Error("Empty cron field.");

  const values = new Set();
  const wildcard = text === "*";

  for (const part of text.split(",")) {
    const piece = part.trim();
    if (!piece) throw new Error(`Invalid cron field "${raw}".`);

    const slashParts = piece.split("/");
    if (slashParts.length > 2) {
      throw new Error(`Invalid cron step syntax "${piece}".`);
    }

    const base = slashParts[0];
    const step = slashParts.length === 2 ? Number.parseInt(slashParts[1], 10) : 1;
    if (slashParts.length === 2 && (!/^\d+$/.test(slashParts[1]) || step <= 0)) {
      throw new Error(`Invalid cron step "${slashParts[1]}" in "${piece}".`);
    }

    let start;
    let end;
    if (base === "*") {
      start = min;
      end = wrapSevenToZero ? 6 : max;
    } else if (base.includes("-")) {
      const bounds = base.split("-");
      if (bounds.length !== 2) throw new Error(`Invalid cron range "${base}".`);
      start = parseAtom(bounds[0], min, max, aliases);
      end = parseAtom(bounds[1], min, max, aliases);
      if (start > end) {
        throw new Error(`Invalid cron range "${base}": start exceeds end.`);
      }
    } else {
      const single = parseAtom(base, min, max, aliases);
      if (slashParts.length === 2) {
        start = single;
        end = wrapSevenToZero ? 6 : max;
      } else {
        values.add(wrapSevenToZero && single === 7 ? 0 : single);
        continue;
      }
    }

    for (let v = start; v <= end; v += step) {
      values.add(wrapSevenToZero && v === 7 ? 0 : v);
    }
  }

  return { wildcard, values };
}

/** Parse a standard 5-field cron expression (minute hour dayOfMonth month dayOfWeek). */
export function parseCron(expression) {
  const fields = String(expression ?? "").trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Invalid cron expression "${expression}". Expected 5 fields (minute hour day month weekday).`);
  }
  return {
    expression: fields.join(" "),
    minute: parseCronField(fields[0], 0, 59),
    hour: parseCronField(fields[1], 0, 23),
    dayOfMonth: parseCronField(fields[2], 1, 31),
    month: parseCronField(fields[3], 1, 12, { aliases: MONTH_NAMES }),
    dayOfWeek: parseCronField(fields[4], 0, 7, { aliases: DOW_NAMES, wrapSevenToZero: true }),
  };
}

function getFormatter(timeZone, cache) {
  let fmt = cache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    cache.set(timeZone, fmt);
  }
  return fmt;
}

function getZonedParts(date, timeZone, cache) {
  const parts = getFormatter(timeZone, cache).formatToParts(date);
  let year = "";
  let monthStr = "";
  let dayStr = "";
  let hourStr = "";
  let minuteStr = "";
  let weekday = "";
  for (const p of parts) {
    if (p.type === "year") year = p.value;
    else if (p.type === "month") monthStr = p.value;
    else if (p.type === "day") dayStr = p.value;
    else if (p.type === "hour") hourStr = p.value;
    else if (p.type === "minute") minuteStr = p.value;
    else if (p.type === "weekday") weekday = p.value;
  }
  const hourRaw = Number.parseInt(hourStr, 10);
  const hour = hourRaw === 24 ? 0 : hourRaw;
  const minute = Number.parseInt(minuteStr, 10);
  const month = Number.parseInt(monthStr, 10);
  const day = Number.parseInt(dayStr, 10);
  const dayOfWeek = WEEKDAY_MAP[weekday];
  const localTime = `${year}-${monthStr}-${dayStr} ${String(hour).padStart(2, "0")}:${minuteStr}`;
  return { month, day, dayOfWeek, hour, minute, localTime };
}

/** Test whether a Date matches a parsed (or string) 5-field cron expression in a timezone. */
export function matchesCron(cronOrExpr, date, timeZone = "UTC", cache = new Map()) {
  const cron = typeof cronOrExpr === "string" ? parseCron(cronOrExpr) : cronOrExpr;
  const parts = getZonedParts(date, timeZone, cache);
  if (!cron.minute.values.has(parts.minute)) return false;
  if (!cron.hour.values.has(parts.hour)) return false;
  if (!cron.month.values.has(parts.month)) return false;

  const domMatch = cron.dayOfMonth.values.has(parts.day);
  const dowMatch = cron.dayOfWeek.values.has(parts.dayOfWeek);
  if (!cron.dayOfMonth.wildcard && !cron.dayOfWeek.wildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

function findCronMatchInWindow(expression, nowDate, windowMinutes, timeZone, cache) {
  const cron = parseCron(expression);
  const endMinuteMs = Math.floor(nowDate.getTime() / 60_000) * 60_000;
  for (let i = 0; i < windowMinutes; i++) {
    const candidate = new Date(endMinuteMs - i * 60_000);
    if (matchesCron(cron, candidate, timeZone, cache)) {
      const parts = getZonedParts(candidate, timeZone, cache);
      return {
        matchedAt: candidate.toISOString(),
        localTime: parts.localTime,
      };
    }
  }
  return null;
}

function normalizeNow(now) {
  const date = now instanceof Date ? new Date(now.getTime()) : new Date(now ?? Date.now());
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid --now timestamp "${now}". Expected an ISO-8601 date string.`);
  }
  return date;
}

function normalizeWindowMinutes(windowMinutes) {
  const value = windowMinutes == null ? 60 : Number(windowMinutes);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid --window-minutes value "${windowMinutes}". Expected a positive integer.`);
  }
  return value;
}

const READY_STATUSES = new Set(["ready", "queued", "pending"]);
const DONE_STATUSES = new Set(["done", "completed"]);

function inspectLocalQueue(source, cwd) {
  const looksLikeFile = source.endsWith(".json") || source.includes("/") || source.includes("\\");
  const fullPath = resolve(cwd, source);
  if (!existsSync(fullPath)) {
    return looksLikeFile ? { isLocalFile: true, readyCount: 0 } : { isLocalFile: false, readyCount: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(fullPath, "utf8"));
    const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : null;
    if (!items) return { isLocalFile: true, readyCount: 0 };

    const hasStatus = items.some((item) => item && typeof item === "object" && typeof item.status === "string");
    if (!hasStatus) {
      return { isLocalFile: true, readyCount: items.length };
    }

    const doneIds = new Set(
      items
        .filter((item) => item && typeof item === "object" && DONE_STATUSES.has(String(item.status).toLowerCase()))
        .map((item) => item.id)
        .filter((id) => id != null),
    );

    const readyCount = items.filter((item) => {
      if (!item || typeof item !== "object") return false;
      if (!READY_STATUSES.has(String(item.status ?? "").toLowerCase())) return false;
      const deps = Array.isArray(item.dependsOn) ? item.dependsOn : [];
      return deps.every((dep) => doneIds.has(dep));
    }).length;

    return { isLocalFile: true, readyCount };
  } catch {
    return { isLocalFile: true, readyCount: 0 };
  }
}

/**
 * Evaluate loaded workflows and return triggers that are due within the window
 * ending at `now` (schedule crons in their configured timezone, polling event
 * triggers, and queue triggers with ready work).
 */
export function evaluateDueWorkflows(
  workflows,
  { now = new Date(), windowMinutes = 60, cwd = process.cwd(), checkEligibility = null } = {},
) {
  const nowDate = normalizeNow(now);
  const windowMins = normalizeWindowMinutes(windowMinutes);
  const cache = new Map();
  const due = [];

  const sorted = Object.values(workflows).sort((a, b) => a.name.localeCompare(b.name));
  for (const wf of sorted) {
    const triggers = Array.isArray(wf.triggers) ? [...wf.triggers] : [];
    const hasScheduleTrigger = triggers.some((t) => t?.type === "schedule");
    if (!hasScheduleTrigger && typeof wf.schedule === "string" && wf.schedule.trim()) {
      triggers.push({ type: "schedule", cron: wf.schedule, timezone: wf.timezone });
    }

    for (const trigger of triggers) {
      if (!trigger || typeof trigger !== "object") continue;

      if (trigger.type === "schedule" && typeof trigger.cron === "string" && trigger.cron.trim()) {
        const timeZone = trigger.timezone ?? wf.timezone ?? "UTC";
        const match = findCronMatchInWindow(trigger.cron, nowDate, windowMins, timeZone, cache);
        if (match && (!checkEligibility || checkEligibility(wf, "schedule", nowDate))) {
          due.push({
            workflow: wf.name,
            trigger: "schedule",
            reason: `cron "${trigger.cron}" matched ${match.localTime} (${timeZone})`,
            cron: trigger.cron,
            timezone: timeZone,
            matchedAt: match.matchedAt,
          });
        }
      } else if (trigger.type === "event") {
        const mode = String(trigger.mode ?? "push").trim().toLowerCase();
        if (mode === "poll" && (!checkEligibility || checkEligibility(wf, "event", nowDate))) {
          const source = trigger.source ?? "unknown";
          due.push({
            workflow: wf.name,
            trigger: "event",
            reason: `polling event trigger (source: ${source})`,
            source,
            mode: "poll",
          });
        }
      } else if (trigger.type === "queue") {
        if (checkEligibility && !checkEligibility(wf, "queue", nowDate)) continue;
        const source = typeof trigger.source === "string" && trigger.source.trim() ? trigger.source.trim() : null;
        if (source) {
          const queue = inspectLocalQueue(source, cwd);
          if (queue.isLocalFile) {
            if (queue.readyCount > 0) {
              due.push({
                workflow: wf.name,
                trigger: "queue",
                reason: `queue "${source}" has ${queue.readyCount} ready item${queue.readyCount === 1 ? "" : "s"}`,
                source,
                readyCount: queue.readyCount,
              });
            }
          } else {
            due.push({
              workflow: wf.name,
              trigger: "queue",
              reason: `queue trigger (source: ${source})`,
              source,
            });
          }
        } else {
          due.push({
            workflow: wf.name,
            trigger: "queue",
            reason: "queue trigger",
          });
        }
      }
    }
  }

  return {
    now: nowDate.toISOString(),
    windowMinutes: windowMins,
    due,
  };
}
