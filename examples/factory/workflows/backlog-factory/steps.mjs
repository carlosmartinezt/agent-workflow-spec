import { readFileSync, writeFileSync } from "node:fs";

const BACKLOG_URL = new URL("./backlog.json", import.meta.url);

function loadBacklog() {
  return JSON.parse(readFileSync(BACKLOG_URL, "utf8"));
}

export function claim(ctx) {
  const items = loadBacklog();
  const next = items.find((item) => item.status === "ready");
  if (!next) {
    return { status: "noop", summary: "Backlog is empty", evidence: [] };
  }

  if (!ctx.dryRun) {
    next.status = "claimed";
    next.claimedByRun = ctx.runId;
    writeFileSync(BACKLOG_URL, JSON.stringify(items, null, 2) + "\n");
  }

  ctx.writeArtifact("item.json", {
    id: next.id,
    title: next.title,
    branch: ctx.branch,
    workDir: ctx.workDir,
  });

  return {
    status: "pass",
    itemKey: next.id,
    summary: `Claimed ${next.id}: ${next.title}`,
    data: { itemKey: next.id },
    evidence: ["item.json"],
  };
}

export function land(ctx) {
  const item = ctx.readArtifact("item.json");
  const patch = ctx.readArtifact("patch.json");

  if (!ctx.dryRun) {
    const items = loadBacklog();
    const target = items.find((i) => i.id === item.id);
    if (target) {
      target.status = "done";
      target.landedByRun = ctx.runId;
      writeFileSync(BACKLOG_URL, JSON.stringify(items, null, 2) + "\n");
    }
  }

  ctx.writeArtifact("landed.json", {
    id: item.id,
    status: ctx.dryRun ? "preview" : "landed",
    branch: ctx.branch,
    summary: patch.summary,
    filesChanged: patch.filesChanged,
  });

  return {
    status: "pass",
    summary: ctx.dryRun ? `Previewed landing ${item.id}` : `Landed ${item.id}`,
    evidence: ["landed.json"],
  };
}
