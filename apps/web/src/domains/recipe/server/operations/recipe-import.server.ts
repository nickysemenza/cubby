import type { CookbookRecipe } from "@cubby/schemas/cookbook";
import {
  type CookbookId,
  parseEntityId,
  parseShortcodeFor,
  type RecipeId,
} from "@cubby/schemas/identifiers";
import {
  COOKBOOK_COMMAND_CHUNK,
  cookbookBundleMetadataSchema,
  type CookbookImportSummary,
} from "@cubby/schemas/import-recipe";
import type {
  attachCookbookRecipePhotoInput,
  attachCookbookRecipePhotoOut,
  cookbookDecideInput,
  cookbookDiffInput,
  cookbookExtractStructuredInput,
  cookbookIdInput,
  cookbookImportChunkInput,
  cookbookReprocessChunkInput,
  finishCookbookExtractionRunInput,
  importCookbookStreamInput,
  importRecipeSchema,
  parseRecipeHtmlInput,
  reportCookbookRunProgressInput,
  scrapeRecipeInput,
  setCookbookProductInput,
  startCookbookExtractionRunInput,
  upsertCookbookInput,
} from "@cubby/schemas/import-recipe";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import type { z } from "zod";

import {
  cookbookRecipesById,
  deleteCookbook,
  getCookbookByName,
  getCookbookRecipePhotoSource,
  getCookbookSource,
  getCookbookSourceCoverage,
  getStaleCookbookRecipeIds,
  prepareCookbookReprocessing,
  reprocessCookbookRecipe,
  setCookbookProduct,
  upsertCookbook,
} from "~/domains/cookbook/server/repo/cookbook";
import {
  deleteImages,
  recipeHasImages,
  recipeIdsWithImages,
} from "~/domains/image/server/repo/image";
import {
  type ImageUrlImportPort,
  importRecipeImageFromUrl,
  productionRecipeImageImportPort,
  type RecipeImageImportPort,
} from "~/domains/image/server/repo/image-import";
import { publishImageMetadataExtraction } from "~/domains/image/server/repo/image-metadata-tasks";
import {
  attachFileToEntity,
  bindStagedImageUpload,
  type BoundImageUpload,
  importImageFromUrl as importStoredImageFromUrl,
  releaseBoundImageUpload,
} from "~/domains/image/server/repo/image-storage";
import { resolveIngredientLinesBatch } from "~/domains/ingredient/server/service/ingredient-resolver.service";
import { findOrCreateByUPC } from "~/domains/product/server/repo/write/product-orchestration";
import type {
  recipeExtractFromImageInput,
  recipeExtractFromPdfInput,
  recipeExtractFromTextInput,
} from "~/domains/recipe/recipe.contract";
import {
  projectCookbookImportEvent,
  type CookbookImportProjection,
} from "~/domains/recipe/server/operations/recipe-import-projection";
import {
  getCookbookRecipeIdentities,
  getCookbookRecipesForDiff,
} from "~/domains/recipe/server/repo/crud";
import {
  type CookbookImportContext,
  indexCookbookRecipeSources,
  upsertCookbookRecipeFromCookbook,
  upsertImportRecipe,
} from "~/domains/recipe/server/repo/import-recipe-convert";
import {
  finishCookbookExtractionRun,
  reportCookbookRunProgress,
  runCookbookDecision,
  runCookbookStructuredExtraction,
  startCookbookExtractionRun,
} from "~/domains/recipe/server/service/cookbook-ai-transport.service";
import { parseIngredientLinesHybrid } from "~/domains/recipe/server/service/hybrid-ingredient-parser";
import { importSingleRecipe } from "~/domains/recipe/server/service/unified-recipe-import.service";
import {
  actorWithRun,
  cookbookRunInput,
  updateFileImportRunWorkProgress,
} from "~/domains/run/server/repo/ensure-run";
import type { BulkProgressEvent } from "~/lib/bulk-progress";
import { abortError } from "~/lib/concurrency-limiter";
import { topoLevels } from "~/lib/cookbook-graph";
import { aiCallOwner } from "~/server/ai/policy/call-owner";
import { deleteStoredObjects } from "~/server/clients/s3";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { appErrorFromUnknown, createAppError } from "~/server/errors/app-error";
import { readPublicEntityRow } from "~/server/generic/derived/service/public-read";
import {
  bindShortcodeResolver,
  resolveLiveShortcode,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { streamBulk } from "~/server/lib/bulk-stream";
import { createLogger } from "~/server/observability/log";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

const log = createLogger("cookbook.upsert");

const cookbookShortcodes = bindShortcodeResolver("cookbook");
const productShortcodes = bindShortcodeResolver("product");
const recipeShortcodes = bindShortcodeResolver("recipe");

const recipeImportAiContext = (
  context: AuthenticatedOperationContext,
  operation: string,
) => ({
  db: context.db,
  ...aiCallOwner(context.actorContext),
  operation,
  interactive: true,
});

export const scrapeWorkflow = (
  context: AuthenticatedOperationContext,
  input: z.output<typeof scrapeRecipeInput>,
) =>
  importSingleRecipe(
    { kind: "url", url: input },
    { ai: recipeImportAiContext(context, "recipe.scrape") },
  );

export const parseHtmlWorkflow = (
  context: AuthenticatedOperationContext,
  input: z.output<typeof parseRecipeHtmlInput>,
) =>
  importSingleRecipe(
    { kind: "html", html: input.html, url: input.url },
    { ai: recipeImportAiContext(context, "recipe.parseHtml") },
  );

export const extractFromTextWorkflow = (
  context: AuthenticatedOperationContext,
  input: z.output<typeof recipeExtractFromTextInput>,
) =>
  importSingleRecipe(
    { kind: "text", text: input.text, url: input.url },
    { ai: recipeImportAiContext(context, "recipe.extractFromText") },
  );

export const extractFromImageWorkflow = (
  context: AuthenticatedOperationContext,
  input: z.output<typeof recipeExtractFromImageInput>,
) =>
  importSingleRecipe(
    {
      kind: "image",
      images: input.images,
      contextText: input.contextText,
    },
    { ai: recipeImportAiContext(context, "recipe.extractFromImage") },
  );

export const extractFromPdfWorkflow = (
  context: AuthenticatedOperationContext,
  input: z.output<typeof recipeExtractFromPdfInput>,
) =>
  importSingleRecipe(
    {
      kind: "pdf",
      dataBase64: input.dataBase64,
      filename: input.filename,
    },
    { ai: recipeImportAiContext(context, "recipe.extractFromPdf") },
  );

export interface RecipeImportWorkflowPorts {
  importImageFromUrl: ImageUrlImportPort;
}

const productionRecipeImportWorkflowPorts: RecipeImportWorkflowPorts = {
  importImageFromUrl: importStoredImageFromUrl,
};

/**
 * The recipe image import behind a caller's write fence: checked before any
 * bytes are fetched, and again in the transaction that attaches the image.
 * An image the fence refuses to attach is deleted again, so a refused caller
 * leaves no recipe image behind.
 */
export function fencedRecipeImagePort(
  port: RecipeImageImportPort,
  beforeWrite: (tx: Database) => Promise<void>,
): RecipeImageImportPort {
  let created: { imageId: string } | null = null;
  return {
    ...port,
    importFromUrl: async (db, params) => {
      await withTransactionDatabase(db, beforeWrite);
      const imported = await port.importFromUrl(db, params);
      created = imported?.created ? imported : null;
      return imported;
    },
    associate: async (db, recipeId, imageIds) => {
      try {
        await withTransactionDatabase(db, async (tx) => {
          await beforeWrite(tx);
          await port.associate(tx, recipeId, imageIds);
        });
      } catch (error) {
        if (created) {
          const id = await resolveLiveShortcode(db, created.imageId, "image");
          if (id) {
            const deleted = await deleteImages(db, [
              parseEntityId("image", id),
            ]);
            // SILENT: the refusal is rethrown; an object this leaves is
            // unreferenced bytes only.
            await deleteStoredObjects(deleted.deletedKeys).catch(
              () => undefined,
            );
          }
        }
        throw error;
      }
    },
  };
}

type ImportRecipeInput = z.output<typeof importRecipeSchema>;
export async function insertImportWorkflow(
  operation: AuthenticatedOperationContext,
  input: ImportRecipeInput,
  ports: RecipeImportWorkflowPorts = productionRecipeImportWorkflowPorts,
  options: {
    /**
     * A caller's authorization fence (a revocable browser key). It runs in
     * the same transaction as, and before, every write the import makes:
     * each new Ingredient or alias, the recipe itself, and the recipe image
     * (also before its bytes are fetched).
     */
    beforeWrite?: (tx: Database) => Promise<void>;
  } = {},
) {
  const { beforeWrite } = options;
  const imported = await upsertImportRecipe(
    input,
    operation.db,
    operation.actorContext,
    {
      ...options,
      parseLines: (rawLines) =>
        parseIngredientLinesHybrid(rawLines, {
          ai: recipeImportAiContext(operation, "recipe.import"),
        }),
      resolveLines: (lines, opts) =>
        resolveIngredientLinesBatch(lines, {
          db: operation.db,
          owner: aiCallOwner(operation.actorContext),
          cookbookContext: opts.cookbookContext,
          sharedIngredientCache: opts.sharedIngredientCache,
          ...(beforeWrite ? { beforeWrite } : {}),
        }),
    },
  );
  if (input.image?.kind === "url") {
    const imagePort: RecipeImageImportPort = {
      ...productionRecipeImageImportPort,
      importFromUrl: ports.importImageFromUrl,
    };
    await importRecipeImageFromUrl(
      operation.db,
      imported.id,
      input.image.url,
      beforeWrite ? fencedRecipeImagePort(imagePort, beforeWrite) : imagePort,
    );
  }
  await operation.services.recipeCosting.dispatchRecompute([imported.id], {
    source: "recipe.import",
    entity: { entityKind: "recipe", entityId: imported.id },
  });
  return {
    id: parseShortcodeFor("recipe", imported.shortcode),
  };
}

type UpsertCookbookInput = z.output<typeof upsertCookbookInput>;
export async function upsertCookbookWorkflow(
  context: AuthenticatedOperationContext,
  input: UpsertCookbookInput,
) {
  // Before the commit: the run must not roll back with a failed upsert.
  const actor = await actorWithRun(
    context.db,
    context.actorContext,
    cookbookRunInput(input.name),
  );
  let cover: BoundImageUpload | undefined;
  if (input.coverUploadId) {
    const manifest = input.bundleManifest ?? input.rawJson.bundleManifest;
    const asset =
      manifest && input.rawJson.cover
        ? cookbookBundleMetadataSchema
            .parse({
              manifest,
              cookbook: input.rawJson,
              report: input.report,
            })
            .manifest.images.find(
              (image) => image.source_path === input.rawJson.cover?.path,
            )
        : undefined;
    if (manifest && !asset)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Bundle has no matching cover evidence",
      );
    // Bytes are verified once and copied to a server-owned key, so a reused
    // presigned PUT can no longer change what the cover shows.
    cover = await bindStagedImageUpload(context.db, input.coverUploadId, {
      entityKind: "cookbook",
      folder: "cookbook-cover",
      contentType: input.rawJson.cover?.mime,
      expectedBytes: asset?.bytes,
      expectedSha256: asset?.sha256,
    });
  }
  let upserted: Awaited<ReturnType<typeof upsertCookbook>>;
  try {
    upserted = await upsertCookbook(context.db, input, actor, cover?.record);
  } catch (error) {
    if (cover) await releaseBoundImageUpload(context.db, cover, "failed");
    throw error;
  }
  if (cover) {
    await releaseBoundImageUpload(
      context.db,
      cover,
      upserted.coverAttached ? "attached" : "unused",
    );
    if (upserted.coverAttached)
      await publishImageMetadataExtraction(
        context.db,
        cover.record.pendingImageId,
        cover.record.contentType,
        "cookbook.cover",
      );
  }
  // Preserve an already-linked Product on re-imports (e.g. a hardcover linked
  // to an EPUB re-upload with a distinct eBook ISBN).
  if (input.isbn && !upserted.productId) {
    try {
      const { product } = await findOrCreateByUPC(
        context.db,
        context.usdaClient,
        context.upcLookupClient,
        input.isbn,
        input.name,
        context.actorContext,
      );
      await setCookbookProduct(
        context.db,
        context.actorContext,
        upserted.entityId,
        await productShortcodes.one(context.db, product.id),
      );
    } catch (error) {
      log.error(
        `ISBN ${input.isbn} did not resolve to a product; link it by hand`,
        { error },
      );
    }
  }
  return upserted.output;
}

type CookbookIdInput = z.output<typeof cookbookIdInput>;
export async function getCookbookSourceWorkflow(
  context: AuthenticatedOperationContext,
  input: CookbookIdInput,
) {
  const source = await getCookbookSource(
    context.db,
    await cookbookShortcodes.one(context.db, input.cookbookId),
  );
  return { ...source, id: input.cookbookId };
}

type CookbookRecipePhotoInput = z.output<typeof attachCookbookRecipePhotoInput>;

export interface CookbookRecipePhotoPorts {
  attachFile: typeof attachFileToEntity;
}

const productionCookbookRecipePhotoPorts: CookbookRecipePhotoPorts = {
  attachFile: attachFileToEntity,
};

export async function attachCookbookRecipePhotoWorkflow(
  context: Pick<AuthenticatedOperationContext, "db"> &
    Partial<Pick<AuthenticatedOperationContext, "actorContext">>,
  input: CookbookRecipePhotoInput,
  ports: CookbookRecipePhotoPorts = productionCookbookRecipePhotoPorts,
): Promise<z.output<typeof attachCookbookRecipePhotoOut>> {
  const cookbookId = await cookbookShortcodes.one(context.db, input.cookbookId);
  const recipeId = await recipeShortcodes.one(context.db, input.recipeId);
  const source = await getCookbookRecipePhotoSource(
    context.db,
    cookbookId,
    recipeId,
    input.sourceRecipeId,
    input.photoPath,
  );
  // Legacy single-photo callers omit `photoPath` and expect existing photos to
  // short-circuit; multi-photo callers name `photoPath` and deduplicate per
  // `(recipeId, source.path)` via `idempotencyKey`.
  const singlePhotoMode = input.photoPath === undefined;
  if (singlePhotoMode && (await recipeHasImages(context.db, recipeId))) {
    return { status: "skipped-existing" as const };
  }
  const filename = source.path.split("/").at(-1) || "recipe-photo";
  const pathDigest = await sha256Hex(source.path);
  const request = {
    entityKind: "recipe" as const,
    entityId: input.recipeId,
    uploadId: input.uploadId,
    contentType: source.mime,
    expectedSha256:
      "expectedSha256" in source ? source.expectedSha256 : undefined,
    expectedBytes: "expectedBytes" in source ? source.expectedBytes : undefined,
    filename,
    idempotencyKey: `epub-photo:${input.recipeId}:${pathDigest}`,
    ...(singlePhotoMode ? { expectedImageCount: 0 } : {}),
  };
  try {
    const attached = await ports.attachFile(context.db, request);
    const result: z.output<typeof attachCookbookRecipePhotoOut> = {
      status: attached.reused ? "reused" : "attached",
      photoUrl: attached.url,
    };
    if (attached.cleanupWarning)
      result.cleanupWarning = attached.cleanupWarning;
    return result;
  } catch (error) {
    const appError = appErrorFromUnknown(error);
    if (appError?.reason === "IMAGE_PRECONDITION_FAILED")
      return { status: "skipped-existing" as const };
    if (appError) throw appError;
    throw createAppError(
      "IMAGE_ATTACH_FAILED",
      "Could not attach the cookbook recipe photo",
      error,
    );
  }
}

const COOKBOOK_IMPORT_CONCURRENCY = 4;

type CookbookImportItem = {
  readonly sourceRecipeId: string;
  readonly recipe:
    | { readonly recipe: CookbookRecipe; readonly chapter: string | null }
    | undefined;
  readonly cookbook: {
    readonly id: CookbookId;
    readonly name: string;
    readonly sourceRecipeId?: string | null;
    readonly extractionRevision?: string | null;
  };
  readonly importContext: CookbookImportContext;
};

const cookbookImportPorts = {
  resolveCookbook: cookbookShortcodes.one,
  getCookbookSource,
  actorWithRun,
  getCookbookRecipeIdentities: async (
    db: AuthenticatedOperationContext["db"],
    id: CookbookId,
  ) => getCookbookRecipeIdentities(db, id),
  recipeIdsWithImages,
  upsertCookbookRecipeFromCookbook,
  updateFileImportRunWorkProgress,
};

export async function* importCookbookWorkflow(
  context: AuthenticatedOperationContext,
  input: z.output<typeof importCookbookStreamInput>,
  signal?: AbortSignal,
  ports: typeof cookbookImportPorts = cookbookImportPorts,
): AsyncGenerator<
  BulkProgressEvent<CookbookImportProjection["event"], CookbookImportSummary>,
  void
> {
  const checkAborted = () => {
    if (signal?.aborted) throw abortError();
  };
  checkAborted();
  const cookbookId = await ports.resolveCookbook(context.db, input.cookbookId);
  const source = await ports.getCookbookSource(context.db, cookbookId);
  const byId = cookbookRecipesById(source.cookbook);
  // Before any recipe commit: compute the cookbook's `file_import` Run once up
  // front instead of per item.
  const actor = await ports.actorWithRun(
    context.db,
    context.actorContext,
    cookbookRunInput(source.name),
  );
  const existingRecipes = await ports.getCookbookRecipeIdentities(
    context.db,
    cookbookId,
  );
  const existingImageIds = await ports.recipeIdsWithImages(
    context.db,
    existingRecipes.map(({ id }) => id),
  );
  const importContext: CookbookImportContext = {
    sourceToId: indexCookbookRecipeSources(source.cookbook, existingRecipes),
    extraction: source.cookbook,
    ingredientIdByName: new Map(),
    cookbookId,
  };
  // Dependency levels: every sub-recipe level commits before any dependent
  // level starts, while independent recipes within a level run in a sliding
  // concurrency pool so fast recipes never stall behind one slow item.
  const levels = topoLevels(source.cookbook, input.recipeIds).map((level) =>
    level.map((sourceRecipeId): CookbookImportItem => ({
      sourceRecipeId,
      recipe: byId.get(sourceRecipeId),
      cookbook: {
        id: cookbookId,
        name: source.name,
        sourceRecipeId,
        extractionRevision: source.cookbook.source.sha256,
      },
      importContext,
    })),
  );
  const total = levels.reduce((sum, level) => sum + level.length, 0);
  const committedIds = new Set<RecipeId>();
  let succeeded = 0;
  let failed = 0;
  let finalized = false;
  let streamedCount = 0;
  let progressWrite = Promise.resolve();
  let lastRunProgressAt = 0;

  const reportRunImportProgress = (finished = false) => {
    const nowMs = Date.now();
    if (!finished && nowMs - lastRunProgressAt < 2_500) return progressWrite;
    lastRunProgressAt = nowMs;
    const processed = succeeded + failed;
    const failures = failed;
    progressWrite = progressWrite.then(async () => {
      try {
        await ports.updateFileImportRunWorkProgress(context.db, actor.runId, {
          phase: "import_recipes",
          label: "Importing recipes",
          unit: "recipes",
          processed,
          total,
          failures,
          detail: `${processed} of ${total} recipes`,
          finished,
        });
      } catch {
        // SILENT: progress telemetry must never fail a recipe import stream.
      }
    });
    return progressWrite;
  };

  const runItem = async (item: CookbookImportItem) => {
    if (!item.recipe) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Recipe ${item.sourceRecipeId} is not in this cookbook's extraction`,
      );
    }
    const imported = await ports.upsertCookbookRecipeFromCookbook(
      item.recipe.recipe,
      item.recipe.chapter,
      item.cookbook,
      context.db,
      actor,
      item.importContext,
      {
        parseLines: (rawLines) =>
          parseIngredientLinesHybrid(rawLines, {
            ai: {
              db: context.db,
              ...aiCallOwner(actor),
              operation: "recipe.importCookbook",
              interactive: false,
            },
          }),
        resolveLines: (lines, opts) =>
          resolveIngredientLinesBatch(lines, {
            db: context.db,
            owner: aiCallOwner(actor),
            cookbookContext: opts.cookbookContext,
            sharedIngredientCache: opts.sharedIngredientCache,
          }),
      },
    );
    committedIds.add(imported.id);
    return projectCookbookImportEvent(
      item.sourceRecipeId,
      imported,
      Promise.resolve(existingImageIds.has(imported.id)),
    );
  };

  type LevelOutcome =
    | {
        status: "fulfilled";
        item: CookbookImportItem;
        result: CookbookImportProjection;
      }
    | {
        status: "rejected";
        item: CookbookImportItem;
        error: unknown;
      };

  async function* runLevelSliding(
    level: readonly CookbookImportItem[],
  ): AsyncGenerator<LevelOutcome, void> {
    if (level.length === 0) return;
    const queue: LevelOutcome[] = [];
    let notify: (() => void) | null = null;
    let nextIndex = 0;
    let remaining = level.length;
    let closed = false;
    const workerCount = Math.min(COOKBOOK_IMPORT_CONCURRENCY, level.length);

    const workers = Array.from({ length: workerCount }, async () => {
      for (;;) {
        if (closed || signal?.aborted) break;
        const index = nextIndex++;
        if (index >= level.length) break;
        const item = level[index]!;
        let outcome: LevelOutcome;
        try {
          const result = await runItem(item);
          outcome = { status: "fulfilled", item, result };
          if (result.event.ok) succeeded += 1;
          else failed += 1;
        } catch (error) {
          outcome = { status: "rejected", item, error };
          failed += 1;
        }
        void reportRunImportProgress();
        queue.push(outcome);
        remaining -= 1;
        notify?.();
        notify = null;
      }
    });

    const allDone = Promise.all(workers).finally(() => {
      remaining = 0;
      notify?.();
      notify = null;
    });

    try {
      for (;;) {
        if (remaining <= 0 && queue.length === 0) break;
        checkAborted();
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
          continue;
        }
        while (queue.length > 0) {
          checkAborted();
          yield queue.shift()!;
        }
      }
    } finally {
      closed = true;
      await allDone;
    }
  }

  const runFinalize = async (): Promise<CookbookImportSummary> => {
    finalized = true;
    try {
      if (committedIds.size > 0) {
        await context.services.recipeCosting.dispatchRecompute(
          [...committedIds],
          {
            source: "recipe.importCookbookStream",
          },
        );
      }
    } finally {
      await reportRunImportProgress(true);
    }
    return { succeeded, failed };
  };

  try {
    checkAborted();
    await reportRunImportProgress(false);
    yield { type: "progress", done: 0, total };
    for (const level of levels) {
      for await (const outcome of runLevelSliding(level)) {
        checkAborted();
        streamedCount += 1;
        const event =
          outcome.status === "fulfilled"
            ? outcome.result.event
            : {
                sourceRecipeId: outcome.item.sourceRecipeId,
                ok: false as const,
                error: getErrorMessage(outcome.error),
              };
        yield {
          type: "progress",
          done: streamedCount,
          total,
          item: event,
        };
      }
    }
    const result = await runFinalize();
    checkAborted();
    yield { type: "done", result };
  } finally {
    if (!finalized) {
      await runFinalize();
    }
  }
}

type CookbookDiffInput = z.output<typeof cookbookDiffInput>;
export async function getCookbookDiffWorkflow(
  context: AuthenticatedOperationContext,
  input: CookbookDiffInput,
) {
  const cookbook = await getCookbookByName(context.db, input.book);
  return cookbook ? getCookbookRecipesForDiff(context.db, cookbook.id) : [];
}

type SetCookbookProductInput = z.output<typeof setCookbookProductInput>;
export async function setCookbookProductWorkflow(
  context: AuthenticatedOperationContext,
  input: SetCookbookProductInput,
) {
  const cookbookId = await cookbookShortcodes.one(context.db, input.cookbookId);
  const productId = input.productId
    ? await productShortcodes.one(context.db, input.productId)
    : null;
  return readPublicEntityRow({
    db: context.db,
    entity: "cookbook",
    projection: "output",
    row: await setCookbookProduct(
      context.db,
      context.actorContext,
      cookbookId,
      productId,
    ),
  });
}

type DeleteCookbookInput = z.output<typeof cookbookIdInput>;
export async function deleteCookbookWorkflow(
  context: AuthenticatedOperationContext,
  input: DeleteCookbookInput,
) {
  const cookbookId = await cookbookShortcodes.one(context.db, input.cookbookId);
  const deleted = await deleteCookbook(
    context.db,
    cookbookId,
    context.actorContext,
  );
  await deleteStoredObjects(deleted.detachedImageKeys);
  return {
    deletedRecipes: deleted.deletedRecipeIds.length,
  };
}

/** A bounded slice of the imported recipes; absent means all of them (the stream). */
type ReprocessWindow = { readonly offset: number; readonly limit: number };

export async function* reprocessCookbookWorkflow(
  context: AuthenticatedOperationContext,
  input: z.output<typeof cookbookIdInput>,
  signal?: AbortSignal,
  window?: ReprocessWindow,
) {
  if (signal?.aborted) throw abortError();
  const cookbookId = await cookbookShortcodes.one(context.db, input.cookbookId);
  const selection = await prepareCookbookReprocessing(context.db, cookbookId);
  const recipes = window
    ? selection.recipes.slice(window.offset, window.offset + window.limit)
    : selection.recipes;
  yield* streamBulk<
    (typeof selection.recipes)[number],
    RecipeId,
    never,
    { reprocessed: number; importableExtras: string[] }
  >({
    items: recipes,
    signal,
    initialProgress: false,
    onItemError: "stop",
    runItem: (recipe) =>
      reprocessCookbookRecipe(
        context.db,
        selection,
        recipe,
        context.actorContext,
        {
          parseLines: (rawLines) =>
            parseIngredientLinesHybrid(rawLines, {
              ai: {
                db: context.db,
                ...aiCallOwner(context.actorContext),
                operation: "recipe.reprocessCookbook",
                interactive: false,
              },
            }),
          resolveLines: (lines, opts) =>
            resolveIngredientLinesBatch(lines, {
              db: context.db,
              owner: aiCallOwner(context.actorContext),
              cookbookContext: opts.cookbookContext,
              sharedIngredientCache: opts.sharedIngredientCache,
            }),
        },
      ),
    finalize: async ({ succeeded }) => {
      await context.services.recipeCosting.dispatchRecompute(
        succeeded.map(({ result }) => result),
        { source: "recipe.reprocessCookbook" },
      );
      return {
        reprocessed: succeeded.length,
        importableExtras: [...selection.importableExtras],
      };
    },
  });
}
/**
 * What a chunked call does after its bulk workflow: stamp stale and re-dispatch costing for the
 * book's recipes an earlier interrupted call left without fresh totals, with the side effects a
 * finished import runs. The workflow's own finalize covers the recipes that landed this call.
 */
async function refinalizeStrandedRecipes(
  context: AuthenticatedOperationContext,
  cookbookId: Awaited<ReturnType<typeof cookbookShortcodes.one>>,
  source: string,
) {
  const stranded = await getStaleCookbookRecipeIds(context.db, cookbookId);
  if (stranded.length === 0) return;
  await context.services.recipeCosting.dispatchRecompute(stranded, { source });
}

/** `importCookbookWorkflow` for one bounded call: counts, raw errors and what is still missing. */
export async function importCookbookChunkWorkflow(
  context: AuthenticatedOperationContext,
  input: z.output<typeof cookbookImportChunkInput>,
) {
  const failures: { sourceRecipeId: string; error: string }[] = [];
  let summary = { succeeded: 0, failed: 0 };
  for await (const event of importCookbookWorkflow(context, input)) {
    if (event.type === "progress" && event.item?.ok === false)
      failures.push({
        sourceRecipeId: event.item.sourceRecipeId,
        error: event.item.error,
      });
    if (event.type === "done") summary = event.result;
  }
  const id = await cookbookShortcodes.one(context.db, input.cookbookId);
  await refinalizeStrandedRecipes(
    context,
    id,
    "recipe.importCookbookRecipesOnce",
  );
  const { missing } = await getCookbookSourceCoverage(context.db, id);
  return {
    imported: summary.succeeded,
    failed: summary.failed,
    failures,
    remaining: missing.length,
  };
}

/**
 * `reprocessCookbookWorkflow` for one bounded window of the imported recipes. `nextOffset` is
 * where the next call starts, or null once a window came up short (a full window may be followed
 * by an empty one).
 */
export async function reprocessCookbookChunkWorkflow(
  context: AuthenticatedOperationContext,
  input: z.output<typeof cookbookReprocessChunkInput>,
  limit: number = COOKBOOK_COMMAND_CHUNK,
) {
  let reprocessed = 0;
  for await (const event of reprocessCookbookWorkflow(
    context,
    { cookbookId: input.cookbookId },
    undefined,
    { offset: input.start, limit },
  ))
    if (event.type === "done") reprocessed = event.result.reprocessed;
  const id = await cookbookShortcodes.one(context.db, input.cookbookId);
  await refinalizeStrandedRecipes(context, id, "recipe.reprocessCookbookOnce");
  return {
    reprocessed,
    nextStart: reprocessed === limit ? input.start + limit : null,
  };
}

export async function startCookbookExtractionRunWorkflow(
  context: AuthenticatedOperationContext,
  input: z.output<typeof startCookbookExtractionRunInput>,
) {
  return startCookbookExtractionRun(context.db, context.actorContext, input);
}

export async function finishCookbookExtractionRunWorkflow(
  context: AuthenticatedOperationContext,
  input: z.output<typeof finishCookbookExtractionRunInput>,
) {
  return finishCookbookExtractionRun(context.db, context.actorContext, input);
}

export async function reportCookbookRunProgressWorkflow(
  context: AuthenticatedOperationContext,
  input: z.output<typeof reportCookbookRunProgressInput>,
) {
  return reportCookbookRunProgress(context.db, context.actorContext, input);
}

export async function cookbookDecideWorkflow(
  context: AuthenticatedOperationContext,
  input: z.output<typeof cookbookDecideInput>,
) {
  return runCookbookDecision(
    { db: context.db, actorContext: context.actorContext },
    input,
  );
}

export async function cookbookExtractStructuredWorkflow(
  context: AuthenticatedOperationContext,
  input: z.output<typeof cookbookExtractStructuredInput>,
) {
  return runCookbookStructuredExtraction(
    { db: context.db, actorContext: context.actorContext },
    input,
  );
}
