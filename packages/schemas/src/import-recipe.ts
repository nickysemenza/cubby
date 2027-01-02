import { cookbookFieldEnvelopeSchemas } from "./generated/entity-field-envelopes.cookbook.gen";
import { z } from "zod";
import { batchProgressEvent } from "./batch";
import { MAX_EXTERNAL_HTML_BYTES } from "./values/constants";
import {
  densityQualifier,
  edibleState,
  ingredientUsage,
  itemsRelation,
  recipeYieldSchema,
  storedIngredientQuantitySchema,
  storedParseQualitySchema,
  storedQuantityMeasureSchema,
} from "./recipe-shared";
import {
  cookbookShortcode,
  entityIdSchema,
  imageShortcode,
  productShortcode,
  recipeShortcode,
  runShortcode,
  sha256HexSchema,
} from "./identifier-fields";
import { cookbookExtractionSchema, cookbookRunReportSchema } from "./cookbook";

import { ALLOWED_IMAGE_TYPES, MAX_IMAGE_UPLOAD_BYTES } from "./image";

const cookbookSummary = cookbookFieldEnvelopeSchemas.output;

const bundlePath = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\\") &&
      !value.includes("\0") &&
      !value
        .split("/")
        .some((part) => part === ".." || part === "." || part === ""),
    "Unsafe bundle path",
  );
const cookbookBundleImageSchema = z.object({
  source_path: bundlePath,
  path: bundlePath,
  mime: z.enum(ALLOWED_IMAGE_TYPES),
  sha256: sha256HexSchema,
  bytes: z.int().positive().max(MAX_IMAGE_UPLOAD_BYTES),
});
export const cookbookBundleManifestSchema = z.object({
  format: z.literal("cookbook-bundle"),
  version: z.literal(1),
  extraction: bundlePath,
  preview: bundlePath,
  source_sha256: sha256HexSchema,
  run_id: z.string().min(1),
  incomplete: z.boolean(),
  images: z.array(cookbookBundleImageSchema).max(10_000),
});
export type CookbookBundleManifest = z.infer<
  typeof cookbookBundleManifestSchema
>;
export const cookbookBundleMetadataSchema = z
  .object({
    manifest: cookbookBundleManifestSchema,
    cookbook: cookbookExtractionSchema,
    report: cookbookRunReportSchema,
  })
  .superRefine(({ manifest, cookbook, report }, ctx) => {
    const problem = (message: string) =>
      ctx.addIssue({ code: "custom", message });
    if (manifest.source_sha256 !== cookbook.source.sha256)
      problem("Bundle source hash differs from its extraction");
    if (manifest.run_id !== report.run_id)
      problem("Bundle run differs from its report");
    if (manifest.incomplete !== (report.incomplete || report.cancelled))
      problem("Bundle incomplete status differs from its report");
    const bySource = new Map<
      string,
      z.infer<typeof cookbookBundleImageSchema>
    >();
    const byPath = new Map<string, z.infer<typeof cookbookBundleImageSchema>>();
    for (const asset of manifest.images) {
      if (bySource.has(asset.source_path))
        problem(`Duplicate bundle source path: ${asset.source_path}`);
      const prior = byPath.get(asset.path);
      if (
        prior &&
        (prior.sha256 !== asset.sha256 ||
          prior.mime !== asset.mime ||
          prior.bytes !== asset.bytes)
      )
        problem(`Contradictory bundle asset alias: ${asset.path}`);
      if (!asset.path.startsWith(`images/${asset.sha256}.`))
        problem(`Bundle asset path does not match its hash: ${asset.path}`);
      bySource.set(asset.source_path, asset);
      byPath.set(asset.path, asset);
    }
    const photos = [
      ...(cookbook.cover ? [cookbook.cover] : []),
      ...cookbook.chapters.flatMap((chapter) =>
        chapter.items.flatMap((item) => item.photos),
      ),
    ];
    for (const photo of photos) {
      const asset = bySource.get(photo.path);
      if (!asset || asset.mime !== photo.mime)
        problem(`Bundle is missing matching image evidence for ${photo.path}`);
    }
  });

// Times arrive twice over: the prose string is verbatim what the source printed,
// the `*_minutes` count is the same duration as a number. A present string does
// NOT imply a present count — the scraper fills both from an ISO-8601 duration,
// but the EPUB extractor parses the model's freeform prose conservatively, so a
// range ("1 to 2 hours") or an open-ended phrase ("overnight") keeps its string
// and leaves the count absent. Snake-cased because these mirror the Rust
// `recipe::RecipeTimes` JSON verbatim.
const importRecipeTimes = z.object({
  active: z.string().optional(),
  total: z.string().optional(),
  prep: z.string().optional(),
  cook: z.string().optional(),
  active_minutes: z.number().int().nonnegative().optional(),
  total_minutes: z.number().int().nonnegative().optional(),
  prep_minutes: z.number().int().nonnegative().optional(),
  cook_minutes: z.number().int().nonnegative().optional(),
});

const importRecipeMeta = z.object({
  title: z.string(),
  description: z.string().optional(),
  // Yield is either a freeform line ("Makes 1 loaf", from EPUB — re-parsed
  // at import) or already-structured v2 `RecipeYield` (from the URL scraper).
  recipe_yield: z.union([z.string(), recipeYieldSchema]).optional(),
  times: importRecipeTimes.optional(),
  equipment: z.array(z.string()).optional(),
  notes: z.array(z.string()).optional(),
  category: z.string().optional(),
  cuisine: z.string().optional(),
  keywords: z.array(z.string()).optional(),
  author: z.string().optional(),
  page: z.string().optional(),
});

export const composeNotesMarkdown = (
  description: string | undefined | null,
  notes: readonly string[] | undefined | null,
): string | null => {
  const parts: string[] = [];
  const headnote = description?.trim();
  if (headnote) parts.push(headnote);
  const bullets = (notes ?? []).map((n) => n.trim()).filter(Boolean);
  if (bullets.length > 0) parts.push(bullets.map((n) => `- ${n}`).join("\n"));
  return parts.length > 0 ? parts.join("\n\n") : null;
};

const importedParsedIngredientItem = z.object({
  name: z.string(),
  canonical_name: z.string(),
  form: z.string().optional(),
  prep: z.array(z.string()).optional(),
  edible_state: edibleState.optional(),
  brand: z.string().optional(),
});

const importedParsedIngredient = z.object({
  parser_version: z.string(),
  raw: z.string(),
  items: z.array(importedParsedIngredientItem),
  items_relation: itemsRelation,
  quantity: storedIngredientQuantitySchema,
  effective_amounts: z.array(storedQuantityMeasureSchema),
  modifier: z.string().optional(),
  optional: z.boolean().optional(),
  usage: ingredientUsage,
  density_qualifier: densityQualifier.optional(),
  sub_recipe_hint: z
    .object({
      referenced_title: z.string(),
      page: z.number().int().nonnegative().optional(),
      method: z.enum([
        "page_ref",
        "this_page",
        "recipe_follows",
        "batch_unit",
        "see_note",
      ]),
    })
    .optional(),
  parse_notes: storedParseQualitySchema,
});

const importRecipeSection = z
  .object({
    name: z.string().optional(),
    ingredients: z.array(z.string()),
    parsedIngredients: z.array(importedParsedIngredient).optional(),
    instructions: z.array(z.string()).default([]),
  })
  .superRefine((section, ctx) => {
    if (
      section.parsedIngredients &&
      section.parsedIngredients.length !== section.ingredients.length
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["parsedIngredients"],
        message: "Parsed ingredients must align one-for-one with raw lines",
      });
    }
  });

const publicRecipeImageUrl = z
  .url()
  .refine(
    (value) => /^https?:\/\//iu.test(value),
    "Recipe image URL must use HTTP or HTTPS",
  );

// A scraped recipe's image is always a public URL. Cookbook photos
// live in the EPUB archive and are attached by source recipe id instead.
const recipeImageSourceSchema = z.object({
  kind: z.literal("url"),
  url: publicRecipeImageUrl,
});

const importedImageSource = z
  .union([
    recipeImageSourceSchema,
    publicRecipeImageUrl.transform((url) => ({ kind: "url" as const, url })),
  ])
  .pipe(recipeImageSourceSchema);

export const importRecipeSchema = z.object({
  meta: importRecipeMeta,
  sections: z.array(importRecipeSection),
  // Provenance label (a site); never a cookbook now.
  source: z.string().optional(),
  url: z.string().optional(),
  servings: z.number().optional(),
  image: importedImageSource.optional(),
});
export type ImportRecipe = z.infer<typeof importRecipeSchema>;

export const scrapeRecipeInput = z.url();

export const parseRecipeHtmlInput = z.object({
  html: z.string().min(1).max(MAX_EXTERNAL_HTML_BYTES),
  url: z.url(),
});

const recipeCoverageGap = z.enum(["price", "weight", "nutrients"]);

/**
 * Per costed recipe line, which of price / weight / nutrients cannot be
 * derived. Explicit `recipe_import` operations attach this diagnostic;
 * generic entity mutations return bounded receipts and leave coverage to reads.
 */
export const recipeLineCoverageOut = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    missing: z.array(recipeCoverageGap),
  }),
);

export const recipeImportIdOut = z.object({
  id: recipeShortcode,
});

export const upsertCookbookInput = z.object({
  name: z.string().min(1),
  // The whole extracted book tree, verbatim from the `cookbook` crate.
  rawJson: cookbookExtractionSchema,
  /** Explicit reviewed target when a different extraction replaces saved source. */
  cookbookId: cookbookShortcode.optional(),
  bundleManifest: cookbookBundleManifestSchema.optional(),
  // The run's diagnostics: every call, chunk, cost. Absent for the JSON path.
  report: cookbookRunReportSchema.nullable().optional(),
  author: z.array(z.string()).optional(),
  subjects: z.array(z.string()).optional(),
  sourceLabel: z.string(),
  coverImageId: entityIdSchema("image").optional(),
  coverUploadId: imageShortcode.optional(),
  /**
   * The book's ISBN as a canonical GTIN-14, picked out of the EPUB's OPF
   * `<dc:identifier>` values by `wasm.isbn_from_epub_identifiers`. Absent when the book
   * declares no valid ISBN (plenty declare only a Calibre UUID).
   *
   * Transient: it is NOT stored on the Cookbook. The importer resolves it to a
   * Product — matching an existing one by barcode, or minting one — and keeps
   * only `Cookbook.productId`. Barcodes live on `EntityExternalId`, and a
   * second copy on Cookbook would be a second thing to keep in agreement.
   */
  isbn: z.string().optional(),
});

export const cookbookIdOut = z.object({
  id: cookbookShortcode,
  name: z.string().optional(),
});

export const cookbookIdInput = z.object({
  cookbookId: cookbookShortcode,
});

export const cookbookReprocessEventSchema = z.discriminatedUnion("type", [
  batchProgressEvent,
  z.object({
    type: z.literal("done"),
    result: z.object({
      reprocessed: z.number().int().nonnegative(),
      importableExtras: z.array(z.string()),
    }),
  }),
]);

// Link (or, with a null productId, unlink) a cookbook's physical copy. Always
// operator-driven: see the `Cookbook.productId` column comment for why nothing
// resolves a title to a product without a human confirming it.
export const setCookbookProductInput = z.object({
  cookbookId: cookbookShortcode,
  productId: productShortcode.nullable(),
});

export const cookbookSourceOut = z.object({
  id: cookbookShortcode,
  name: z.string(),
  cookbook: cookbookExtractionSchema,
  report: cookbookRunReportSchema.nullable(),
});

// Recipes are addressed by the tree's stable item ids (`Recipe.id`), never by
// array position: the tree is nested and re-extraction keeps ids stable.
export const importCookbookStreamInput = z.object({
  cookbookId: cookbookShortcode,
  recipeIds: z.array(z.string().min(1)).min(1),
});

/**
 * A client with no stream imports and reprocesses a book in bounded calls: more recipes in one
 * request could outlive the Worker and leave the ones that landed without fresh totals. The server
 * enforces the cap; a client reads it from the command it was given.
 */
export const COOKBOOK_COMMAND_CHUNK = 20;

export const cookbookImportChunkInput = importCookbookStreamInput.extend({
  recipeIds: z.array(z.string().min(1)).min(1).max(COOKBOOK_COMMAND_CHUNK),
});

export const cookbookReprocessChunkInput = z.object({
  cookbookId: cookbookShortcode,
  /** Where the previous call stopped (`nextStart`); 0 starts over. */
  start: z.number().int().nonnegative(),
});

const recipeImportCompletionEvent = z.object({
  type: z.literal("done"),
  result: z.object({
    succeeded: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }),
});

export const cookbookImportEventSchema = z.discriminatedUnion("type", [
  batchProgressEvent.extend({
    item: z
      .union([
        z.object({
          sourceRecipeId: z.string(),
          ok: z.literal(true),
          id: z.string(),
          hasImage: z.boolean(),
        }),
        z.object({
          sourceRecipeId: z.string(),
          ok: z.literal(false),
          error: z.string(),
        }),
      ])
      .optional(),
  }),
  recipeImportCompletionEvent,
]);

type CookbookImportEvent = z.output<typeof cookbookImportEventSchema>;
export type CookbookImportItemResult = NonNullable<
  Extract<CookbookImportEvent, { type: "progress" }>["item"]
>;
export type CookbookImportSummary = Extract<
  CookbookImportEvent,
  { type: "done" }
>["result"];

export const cookbookDiffInput = z.object({
  book: z.string().min(1),
});

export const cookbookDiffOut = z.array(
  z.object({
    title: z.string(),
    id: recipeShortcode,
    sig: z.string(),
    hasImage: z.boolean(),
  }),
);

export const cookbookSummariesOut = z.array(cookbookSummary);

export const deleteCookbookOut = z.object({
  deletedRecipes: z.number().int().nonnegative(),
});

const cookbookPhotoTarget = {
  cookbookId: cookbookShortcode,
  recipeId: recipeShortcode,
  /** The tree item id of the source recipe whose photo this is. */
  sourceRecipeId: z.string().min(1),
  /** Specific photo path within `recipe.photos`; omitted targets the hero photo (`photos[0]`). */
  photoPath: z.string().min(1).optional(),
};
export const attachCookbookRecipePhotoInput = z.strictObject({
  ...cookbookPhotoTarget,
  uploadId: imageShortcode,
});

export const attachCookbookRecipePhotoOut = z.object({
  status: z.enum(["attached", "reused", "skipped-existing"]),
  cleanupWarning: z.string().optional(),
  photoUrl: z.url().optional(),
});

export const startCookbookExtractionRunInput = z.object({
  sourceLabel: z.string().min(1),
  title: z.string().optional(),
  sha256: z.string().min(1),
});

export const startCookbookExtractionRunOut = z.object({
  runId: runShortcode,
});

export const finishCookbookExtractionRunInput = z.object({
  runId: runShortcode,
  status: z.enum(["completed", "failed"]),
  summary: z.string().optional(),
});

export const finishCookbookExtractionRunOut = z.object({
  ok: z.literal(true),
});

export const reportCookbookRunProgressInput = z.object({
  runId: runShortcode,
  phase: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  unit: z.string().min(1).max(32),
  processed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative().nullable(),
  failures: z.number().int().nonnegative().default(0),
  detail: z.string().max(240).optional(),
  finished: z.boolean().default(false),
});

export const reportCookbookRunProgressOut = z.object({
  ok: z.literal(true),
});

export const cookbookSectionClassSchema = z.enum([
  "single_recipe",
  "multi_recipe",
  "essay_or_technique",
  "toc_or_index",
  "front_or_back_matter",
]);

export const cookbookImageClassSchema = z.enum([
  "finished_dish",
  "process_step",
  "decorative_or_logo",
]);

export const cookbookQaVerdictSchema = z.enum(["pass", "escalate"]);

export const cookbookDecideInput = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("triage_section"),
    runId: runShortcode,
    doc_index: z.number().int().nonnegative(),
    doc_path: z.string(),
    first_line: z.number().int().nonnegative(),
    line_count: z.number().int().nonnegative(),
    char_count: z.number().int().nonnegative(),
    quantity_lines: z.number().int().nonnegative(),
    has_yield: z.boolean(),
    headings: z.array(z.string()),
    preview: z.string(),
  }),
  z.object({
    kind: z.literal("triage_image"),
    runId: runShortcode,
    path: z.string(),
    mime: z.string(),
    alt: z.string().nullish(),
    caption: z.string().nullish(),
    item_title: z.string(),
    imageBase64: z.string().min(1).optional(),
    imageMime: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal("qa_chunk"),
    runId: runShortcode,
    chunk_id: z.string(),
    chunk_index: z.number().int().nonnegative(),
    lines: z.number().int().nonnegative(),
    chars: z.number().int().nonnegative(),
    recipes: z.number().int().nonnegative(),
    items: z.number().int().nonnegative(),
    ingredient_lines: z.number().int().nonnegative(),
    step_lines: z.number().int().nonnegative(),
    ignored_quantity_lines: z.number().int().nonnegative(),
    flags: z.array(z.string()),
    titles: z.array(z.string()),
  }),
]);
export type CookbookDecideInput = z.infer<typeof cookbookDecideInput>;

export const cookbookDecideOut = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("section"),
    class: cookbookSectionClassSchema,
  }),
  z.object({
    kind: z.literal("image"),
    class: cookbookImageClassSchema,
  }),
  z.object({
    kind: z.literal("qa"),
    verdict: cookbookQaVerdictSchema,
  }),
]);
export type CookbookDecideOut = z.infer<typeof cookbookDecideOut>;

export const cookbookExtractStructuredInput = z.object({
  runId: runShortcode,
  model: z.string().min(1),
  system: z.string().min(1),
  user: z.string().min(1),
  toolName: z.string().min(1),
  maxTokens: z.number().int().positive(),
  reasoning: z.enum(["default", "off", "low", "medium", "high"]).optional(),
});
export type CookbookExtractStructuredInput = z.infer<
  typeof cookbookExtractStructuredInput
>;

export const cookbookExtractStructuredOut = z.object({
  input: z.json(),
  usage: z
    .object({
      input_tokens: z.number().int().nonnegative(),
      output_tokens: z.number().int().nonnegative(),
      cache_read_tokens: z.number().int().nonnegative().default(0),
      cache_write_tokens: z.number().int().nonnegative().default(0),
    })
    .optional(),
  truncated: z.boolean().optional(),
  actual_model: z.string().optional(),
});
export type CookbookExtractStructuredOut = z.infer<
  typeof cookbookExtractStructuredOut
>;

const mcpRecipeCreateFromTextSection = z.object({
  name: z
    .string()
    .optional()
    .describe("Section name, e.g. 'Sauce' (omit for a single unnamed section)"),
  ingredients: z
    .array(z.string())
    .describe(
      "Raw ingredient lines, e.g. '1 cup jasmine rice' — NOT ingredient IDs",
    ),
  instructions: z
    .array(z.string())
    .default([])
    .describe("Instruction step lines, one string per step"),
});

export const mcpRecipeCreateFromTextInput = z.object({
  name: z.string().min(1).describe("Recipe name"),
  servings: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Number of servings"),
  yield: z
    .string()
    .optional()
    .describe(
      "Freeform yield, e.g. '2 loaves' or 'Makes 12 pancakes' (parsed server-side)",
    ),
  notes: z.string().optional().describe("Headnote / notes markdown"),
  sections: z
    .array(mcpRecipeCreateFromTextSection)
    .min(1)
    .describe(
      "Recipe sections; each holds raw ingredient lines and instruction steps",
    ),
});
