import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

/** Match simple glob patterns like "core/**", "*.md", or exact paths. */
function matchPattern(filePath, pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "___GLOBSTAR___")
    .replace(/\*/g, "[^/]*")
    .replace(/___GLOBSTAR___/g, ".*");
  return new RegExp(`^${escaped}$`).test(filePath);
}

/** Verify a JSON file exists, parses cleanly, and has all required top-level keys. */
export function checkJsonFields(filePath, requiredFields = []) {
  if (!existsSync(filePath)) {
    return { name: "json_exists", passed: false, detail: `Missing artifact: ${filePath}` };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    if (typeof parsed !== "object" || parsed === null) {
      return { name: "json_shape", passed: false, detail: `Artifact is not a JSON object: ${filePath}` };
    }
    const missing = requiredFields.filter(
      (k) => !(k in parsed) || parsed[k] === undefined || parsed[k] === null,
    );
    if (missing.length > 0) {
      return {
        name: "json_fields",
        passed: false,
        detail: `Missing required fields in ${filePath}: ${missing.join(", ")}`,
      };
    }
    return {
      name: "json_fields",
      passed: true,
      detail: `Valid JSON with required fields (${requiredFields.join(", ") || "none"})`,
    };
  } catch (err) {
    return { name: "json_parse", passed: false, detail: `Invalid JSON in ${filePath}: ${err?.message ?? err}` };
  }
}

/** Verify git changes stay inside allowed patterns and never touch protected paths. */
export function checkGitScope(allowed = [], protectedPaths = [], baseRef = "HEAD", cwd = undefined) {
  try {
    const raw = execFileSync("git", ["diff", "--name-only", baseRef], {
      encoding: "utf8",
      ...(cwd ? { cwd } : {}),
    }).trim();
    const changed = raw ? raw.split("\n").map((s) => s.trim()).filter(Boolean) : [];
    const hitProtected = changed.filter((f) => protectedPaths.some((p) => matchPattern(f, p)));
    if (hitProtected.length > 0) {
      return { name: "git_scope", passed: false, detail: `Touched protected paths: ${hitProtected.join(", ")}` };
    }
    if (allowed.length > 0) {
      const outOfScope = changed.filter((f) => !allowed.some((p) => matchPattern(f, p)));
      if (outOfScope.length > 0) {
        return {
          name: "git_scope",
          passed: false,
          detail: `Touched files outside allowed scope: ${outOfScope.join(", ")}`,
        };
      }
    }
    return { name: "git_scope", passed: true, detail: `All ${changed.length} changed file(s) within scope` };
  } catch (err) {
    return { name: "git_scope", passed: false, detail: `Git scope check failed: ${err?.message ?? err}` };
  }
}

/** Run a deterministic CLI command and verify its exit code is in expectedExitCodes. */
export function checkCommand(name, cmd, args, expectedExitCodes = [0], cwd = undefined) {
  try {
    execFileSync(cmd, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      ...(cwd ? { cwd } : {}),
    });
    const passed = expectedExitCodes.includes(0);
    return { name, passed, detail: `${cmd} ${args.join(" ")} exited 0` };
  } catch (err) {
    const code = typeof err?.status === "number" ? err.status : 1;
    const passed = expectedExitCodes.includes(code);
    return {
      name,
      passed,
      detail: passed
        ? `${cmd} ${args.join(" ")} exited ${code} (expected)`
        : `${cmd} ${args.join(" ")} failed with exit ${code}: ${(err?.stderr || err?.message || "").toString().slice(0, 200)}`,
    };
  }
}

/** Combine multiple checks into one GateResult. */
export function combineGates(checks) {
  return { passed: checks.every((c) => c.passed), checks };
}

function shouldSkip(rule, data) {
  const cond = rule?.skipIf;
  if (!cond || !data || typeof data !== "object") return false;
  if ("equals" in cond) return data[cond.field] === cond.equals;
  return false;
}

function readNested(obj, dottedPath) {
  return dottedPath.split(".").reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
}

/** Evaluate declarative YAML gate rules against a step's output artifact and context. */
export function evaluateDeclarativeGates(gateSpecs = [], ctx, step) {
  const checks = [];
  let data = null;
  if (step.outputFile && existsSync(join(ctx.runDir, step.outputFile))) {
    try {
      data = ctx.readArtifact(step.outputFile);
    } catch {
      data = null;
    }
  }

  for (const spec of gateSpecs) {
    if (!spec || typeof spec !== "object") continue;

    if ("nonEmpty" in spec) {
      const fields = Array.isArray(spec.nonEmpty) ? spec.nonEmpty : [spec.nonEmpty];
      for (const field of fields) {
        const val = data?.[field];
        const ok = typeof val === "string" && val.trim().length > 0;
        checks.push({
          name: `non_empty:${field}`,
          passed: ok,
          detail: ok ? `${field} is non-empty` : `${field} must be a non-empty string`,
        });
      }
    }

    if ("arrays" in spec) {
      const fields = Array.isArray(spec.arrays) ? spec.arrays : [spec.arrays];
      const bad = fields.filter((f) => !Array.isArray(data?.[f]));
      checks.push({
        name: "arrays_valid",
        passed: bad.length === 0,
        detail: bad.length === 0 ? `${fields.join(", ")} are arrays` : `Expected array(s) for: ${bad.join(", ")}`,
      });
    }

    if ("maxLength" in spec && spec.maxLength && typeof spec.maxLength === "object") {
      for (const [field, max] of Object.entries(spec.maxLength)) {
        const val = data?.[field];
        const ok = Array.isArray(val) && val.length <= Number(max);
        checks.push({
          name: `max_length:${field}`,
          passed: ok,
          detail: `${field} has ${Array.isArray(val) ? val.length : "non-array"} item(s) (max ${max})`,
        });
      }
    }

    if ("maxChars" in spec && spec.maxChars && typeof spec.maxChars === "object") {
      for (const [field, max] of Object.entries(spec.maxChars)) {
        const val = data?.[field];
        const ok = typeof val === "string" && val.length <= Number(max);
        checks.push({
          name: `max_chars:${field}`,
          passed: ok,
          detail: `${field} length is ${typeof val === "string" ? val.length : "non-string"} chars (max ${max})`,
        });
      }
    }

    if ("fileExists" in spec) {
      const files = Array.isArray(spec.fileExists) ? spec.fileExists : [spec.fileExists];
      for (const file of files) {
        const ok = existsSync(join(ctx.runDir, file));
        checks.push({
          name: `file_exists:${file}`,
          passed: ok,
          detail: ok ? `${file} exists in run directory` : `Missing file in run directory: ${file}`,
        });
      }
    }

    if ("mapValuesIn" in spec && spec.mapValuesIn && typeof spec.mapValuesIn === "object") {
      const rule = spec.mapValuesIn;
      const mapObj = data?.[rule.field] ?? {};
      const allowed = new Set((rule.allowed ?? []).map(String));
      let keys = Array.isArray(rule.keys) ? rule.keys : [];
      if (typeof rule.keysFrom === "string" && rule.keysFrom.includes("#")) {
        const [artFile, keyPath] = rule.keysFrom.split("#");
        const srcArt = ctx.readArtifact(artFile);
        const resolved = readNested(srcArt, keyPath);
        if (Array.isArray(resolved)) keys = resolved;
      }
      if (keys.length === 0 && mapObj && typeof mapObj === "object") {
        keys = Object.keys(mapObj);
      }
      const bad = keys.filter((k) => !allowed.has(String(mapObj?.[k] ?? "")));
      checks.push({
        name: `map_values_in:${rule.field}`,
        passed: bad.length === 0,
        detail:
          bad.length === 0
            ? `All ${keys.length} key(s) in ${rule.field} have valid values`
            : `Missing or invalid ${rule.field} for: ${bad.join(", ")} (expected ${[...allowed].join(", ")})`,
      });
    }

    if ("gitScope" in spec) {
      const rule = spec.gitScope === true ? {} : spec.gitScope;
      if (shouldSkip(rule, data)) {
        checks.push({ name: "git_scope", passed: true, detail: "Skipped git_scope gate" });
      } else {
        const scope = ctx.config?.scope ?? {};
        checks.push(
          checkGitScope(
            rule.allowed ?? scope.allowed ?? [],
            rule.protected ?? scope.protected ?? [],
            rule.baseRef ?? "HEAD",
            ctx.workDir,
          ),
        );
      }
    }

    if ("command" in spec && spec.command && typeof spec.command === "object") {
      const rule = spec.command;
      if (shouldSkip(rule, data)) {
        checks.push({ name: rule.name ?? "command", passed: true, detail: `Skipped ${rule.name ?? "command"} gate` });
      } else {
        const cmd = rule.cmd === "node" ? process.execPath : rule.cmd;
        checks.push(checkCommand(rule.name ?? rule.cmd, cmd, rule.args ?? [], rule.expectedExitCodes ?? [0], ctx.workDir));
      }
    }
  }

  return combineGates(checks);
}
