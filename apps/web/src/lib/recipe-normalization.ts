/**
 * Cubby-owned recipe-text normalization shared across web, Worker, and Apple
 * via Rust (`recipebridge::parse`). Ingredient-line parsing and cleanup also
 * live in Rust (`wasm.normalize_ingredient_line`).
 */
import type { Extraction } from "@cubby/recipebridge/cookbook";

import { wasm } from "~/lib/wasm";

/**
 * Canonical recipe display name. Trims and collapses whitespace runs so EPUB
 * and PDF line wraps never mint duplicates, and re-cases ALL-CAPS cookbook
 * headings (`SABLÉ COOKIES` → `Sablé Cookies`). Any title containing a
 * lowercase letter is kept as written.
 */
export const normalizeRecipeName = (title: string): string =>
  wasm.normalize_recipe_name(title);

/** Case/whitespace-insensitive recipe-title key. */
export const normalizeTitle = (title: string): string =>
  wasm.normalize_title(title);

/**
 * Pipe-delimited table metadata that must never become an Ingredient name or
 * alias. The Rust parser strips these columns from lines it reads; this guards
 * the DB boundary against any other writer (LLM repair, arbitrary callers).
 */
export const isPipeTableMetadata = (value: string): boolean =>
  wasm.is_pipe_table_metadata(value);

/**
 * Re-case ALL-CAPS recipe names across an extracted book tree. Runs on the
 * main thread after the cookbook Web Worker finishes so `cookbook.worker.ts`
 * does not load `@cubby/recipebridge` alongside `@cubby/recipebridge/cookbook`.
 */
export const normalizeCookbookExtraction = (
  extraction: Extraction,
): Extraction => ({
  ...extraction,
  cookbook: {
    ...extraction.cookbook,
    chapters: extraction.cookbook.chapters.map((chapter) => ({
      ...chapter,
      items: chapter.items.map((item) =>
        item.kind === "recipe"
          ? { ...item, name: normalizeRecipeName(item.name) }
          : item,
      ),
    })),
  },
});
