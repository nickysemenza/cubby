import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { tsModule } from "./artifacts.ts";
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
  const discounts = prompts.extraction
    ?.match(/\n## Discounts and tender\n([\s\S]*?)\n## /u)?.[1]
    ?.trim();
  const receipt = prompts.receiptExtraction;
  const discountLink =
    "Follow [discounts and tender](extraction.md#discounts-and-tender).";
  if (!discounts || !receipt?.includes(discountLink))
    throw new Error(
      "Receipt extraction needs the shared discounts and tender rules",
    );
  prompts.receiptExtraction = receipt.replace(discountLink, discounts);
  return {
    relativePath:
      "apps/web/src/server/ai/policy/prompts/purchase-import-prompt-text.gen.ts",
    source: tsModule({
      consts: [{ name: "purchaseImportPromptText", value: prompts }],
    }),
  };
}
