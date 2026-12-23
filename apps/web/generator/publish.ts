import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { renderAgentPromptArtifact } from "./agent-prompts.ts";
import {
  CONTRACT_SNAPSHOT,
  removeExtraArtifacts,
  writeArtifacts,
} from "./artifacts.ts";
import { renderPlaybookArtifact } from "./playbooks.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");

const snapshot = z
  .array(
    z.object({
      relativePath: z
        .string()
        .regex(
          /^(?:apps\/(?:apple|web\/src)|packages\/schemas\/src|docs\/guide)\//u,
        )
        .refine(
          (path) => !path.includes("\\") && !path.split("/").includes(".."),
        ),
      source: z.string(),
    }),
  )
  .nonempty();

async function readSnapshot() {
  // A concurrent task run can replace the private file while we open it.
  // Retry only absent or incomplete JSON. Invalid artifacts fail before pruning.
  for (let attempt = 0; ; attempt++) {
    try {
      return snapshot.parse(
        JSON.parse(await readFile(resolve(ROOT, CONTRACT_SNAPSHOT), "utf8")),
      );
    } catch (error) {
      if (
        attempt >= 4 ||
        !(
          error instanceof SyntaxError ||
          (error instanceof Error && "code" in error && error.code === "ENOENT")
        )
      )
        throw error;
      await setTimeout(10 * 2 ** attempt);
    }
  }
}

const [contracts, prompt, playbooks] = await Promise.all([
  readSnapshot(),
  renderAgentPromptArtifact(ROOT),
  renderPlaybookArtifact(ROOT),
]);
const artifacts = [...contracts, prompt, playbooks];
const changed = await writeArtifacts(ROOT, artifacts);
const removed = await removeExtraArtifacts(ROOT, artifacts);
console.log(`Published ${changed.length} changed artifacts.`);
for (const path of removed) console.log(`Removed stale ${path}`);
