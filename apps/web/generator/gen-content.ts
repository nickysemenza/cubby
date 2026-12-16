import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { renderAgentPromptArtifact } from "./agent-prompts.ts";
import {
  ARTIFACT_MANIFEST,
  removeExtraArtifacts,
  writeArtifacts,
} from "./artifacts.ts";
import { APPLE_ARTIFACT_MANIFEST } from "./http-api/native-ir.ts";
import { renderPlaybookArtifact } from "./playbooks.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");

async function readManifest(path: string): Promise<string[]> {
  const paths: unknown = JSON.parse(
    await readFile(resolve(ROOT, path), "utf8"),
  );
  if (
    !Array.isArray(paths) ||
    !paths.length ||
    !paths.every(
      (entry) =>
        typeof entry === "string" &&
        !entry.startsWith("/") &&
        !entry.split("/").includes(".."),
    )
  )
    throw new Error(`Invalid artifact manifest: ${path}`);
  return paths;
}

// Both cached producers must finish before pruning their shared directories.
// A missing manifest fails generation before anything can be removed.
const [contracts, apple, prompt, playbooks] = await Promise.all([
  readManifest(ARTIFACT_MANIFEST),
  readManifest(APPLE_ARTIFACT_MANIFEST),
  renderAgentPromptArtifact(ROOT),
  renderPlaybookArtifact(ROOT),
]);
const content = [prompt, playbooks];
const changed = await writeArtifacts(ROOT, content);
const removed = await removeExtraArtifacts(ROOT, [
  ...[...contracts, ...apple].map((relativePath) => ({ relativePath })),
  ...content,
]);
console.log(`Generated ${changed.length} changed content artifacts.`);
for (const path of removed) console.log(`Removed stale ${path}`);
