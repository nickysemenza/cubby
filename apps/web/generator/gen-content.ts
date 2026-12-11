import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { renderAgentPromptArtifact } from "./agent-prompts.ts";
import { writeArtifacts } from "./artifacts.ts";
import { renderPlaybookArtifact } from "./playbooks.ts";

export const CONTENT_ARTIFACT_MANIFEST =
  "apps/web/src/lib/generated/content-artifacts.gen.json";

export const CONTENT_GENERATED_FILES = new Set([
  "apps/web/src/server/ai/policy/prompts/purchase-import-prompt-text.gen.ts",
  "apps/web/src/server/generated/playbooks.gen.ts",
]);

const ROOT = resolve(import.meta.dirname, "..", "..", "..");

async function main() {
  const artifacts = await Promise.all([
    renderAgentPromptArtifact(ROOT),
    renderPlaybookArtifact(ROOT),
  ]);
  const changed = await writeArtifacts(ROOT, artifacts);
  const manifestPath = resolve(ROOT, CONTENT_ARTIFACT_MANIFEST);
  await mkdir(dirname(manifestPath), { recursive: true });
  await writeFile(
    manifestPath,
    `${JSON.stringify(artifacts.map(({ relativePath }) => relativePath).sort(), null, 2)}\n`,
  );
  console.log(
    changed.length === 0
      ? "Generated content artifacts are unchanged."
      : `Generated ${changed.length} changed content artifacts.`,
  );
}

if (import.meta.main) {
  await main();
}
