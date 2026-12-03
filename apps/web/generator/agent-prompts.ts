import { rawSource } from "./artifacts.ts";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { generatedHeader } from "./artifacts.ts";
import type { EntityArtifacts } from "./entities/declarations.ts";

const sources = {
  extraction: ".agents/skills/purchase-import/references/extraction.md",
  extractionOutput:
    ".agents/skills/purchase-import/references/extraction-output.md",
  audit: ".agents/skills/purchase-import/references/audit.md",
  receiptExtraction:
    ".agents/skills/purchase-import/references/receipt-extraction.md",
} as const;

/** Playwright imports server modules directly; generated text keeps Markdown authoritative there. */
export async function renderAgentPromptArtifact(
  root: string,
): Promise<EntityArtifacts> {
  const entries = await Promise.all(
    Object.entries(sources).map(
      async ([key, path]) =>
        [key, await readFile(resolve(root, path), "utf8")] as const,
    ),
  );
  const prompts = Object.fromEntries(entries);
  const discounts = /\n## Discounts and tender\n([\s\S]*?)\n## /u
    .exec(prompts.extraction)?.[1]
    .trim();
  const discountLink =
    "Follow [discounts and tender](extraction.md#discounts-and-tender).";
  if (!discounts || !prompts.receiptExtraction.includes(discountLink))
    throw new Error(
      "Receipt extraction needs the shared discounts and tender rules",
    );
  prompts.receiptExtraction = prompts.receiptExtraction.replace(
    discountLink,
    discounts,
  );
  return {
    relativePath:
      "apps/web/src/server/ai/policy/prompts/purchase-import-prompt-text.gen.ts",
    source: rawSource(
      `${generatedHeader}export const purchaseImportPromptText = ${JSON.stringify(prompts)} as const;\n`,
    ),
  };
}
