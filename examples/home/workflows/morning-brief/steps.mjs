import { readFileSync } from "node:fs";

export function prepare(ctx) {
  ctx.writeArtifact("news.json", [
    { title: "Ferry service resumes for morning commuters", url: "https://example.org/ferry" },
    { title: "Library announces summer reading list", url: "https://example.org/library" },
  ]);
  return { status: "pass", summary: "Loaded sample news", evidence: [] };
}

export function preview(ctx) {
  const brief = ctx.readArtifact("brief.json");
  if (!ctx.readArtifact("news.json").some(story => story.url === brief.url)) {
    throw new Error("The selected URL must appear in the source news.");
  }
  const { destinations } = JSON.parse(readFileSync(new URL("./settings.json", import.meta.url), "utf8"));
  ctx.writeArtifact("preview.json", { brief, destinations });
  return { status: "pass", summary: "Prepared delivery preview", evidence: [] };
}
