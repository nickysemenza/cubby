import type { ActorContext } from "@cubby/schemas/context";
/**
 * Cookbook repository.
 *
 * A `Cookbook` is a first-class recipe source: the book a set of EPUB-extracted
 * recipes came from. It stores the extracted book tree (`rawJson`, the
 * `cookbook` crate's `Cookbook`) so recipes can be re-derived without
 * re-running the models, the run report (`report`) with every call and cost,
 * and OPF metadata. Recipes link to it via `recipe.cookbookId`;
 * cookbook-scoped recipe queries live in the recipe repo (`~/server/domains/recipe/repo`).
 *
 * Rows written before the tree format hold an `ImportRecipe[]` in `rawJson`;
 * they are flagged `needsReextract` and cannot be imported from until the
 * EPUB is extracted again.
 */
import {
  type CookbookExtraction,
  type CookbookRecipe,
  type CookbookRunReport,
  cookbookRunReportSchema,
  cookbookExtractionSchema,
  flattenCookbookRecipes,
  isLegacyCookbookRawJson,
} from "@cubby/schemas/cookbook";
import { entityRefKey } from "@cubby/schemas/entity";
import {
  cookbookRawOut as rawCookbookOutput,
  type CookbookRawOut as RawCookbookOutput,
} from "@cubby/schemas/entity-contracts/cookbook";
import {
  type CookbookId,
  type CookbookShortcode,
  type ProductId,
  parseEntityId,
  parseShortcodeFor,
  parseEntityRef,
  type RecipeId,
} from "@cubby/schemas/identifiers";
import {
  cookbookBundleMetadataSchema,
  upsertCookbookInput,
} from "@cubby/schemas/import-recipe";
import { type CookbookUpdateInput } from "@cubby/schemas/recipe";
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { z } from "zod";

import { cookbookRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.cookbook.gen";
import type { DrizzleTransaction } from "~/server/db";
import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  unwrapDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { updateAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer, related } from "~/server/db/helpers/related";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { getRelationalDb } from "~/server/db/relational";
import { cookbook, product, recipe } from "~/server/db/schema";
import { cookbookSourceRecipeCountSql } from "~/server/domains/cookbook/repo/cookbook-source-count";
import { cookbookSearch } from "~/server/domains/cookbook/repo/search-read-cookbook";
import {
  createOrReuseAttachedImage,
  lockLiveImageForNewOwner,
} from "~/server/domains/image/repo/image";
import type { BoundImageUpload } from "~/server/domains/image/repo/image-storage";
import {
  deleteRecipesByCookbookTx,
  getCookbookRecipeCoverageRefs,
  getCookbookRecipeIdsByTitle,
  normalizeTitle,
  normalizedTitleSql,
} from "~/server/domains/recipe/repo/crud";
import {
  type CookbookImportContext,
  type CookbookRecipeConvertOptions,
  upsertCookbookRecipeFromCookbook,
} from "~/server/domains/recipe/repo/import-recipe-convert";
import { resolveEntityDisplayImages } from "~/server/entity-kernel/repo/entity-display-image";
import { createEntityCrud } from "~/server/entity-kernel/repo/repository";
import {
  replaceSingularAttachment,
  singularAttachmentImageIds,
} from "~/server/entity-kernel/repo/singular-attachment";
import { createAppError } from "~/server/errors/app-error";
import {
  isUniqueViolation,
  runWithConflictRecovery,
} from "~/server/errors/db-errors";
import { DECLARED_EDGE_DELETE_POLICIES } from "~/server/generated/declared-edges.gen";
import { DECLARED_EDGE_DELETE_HOOKS } from "~/server/generated/declared-edges.gen";
import { ENTITY_STORED_WRITES } from "~/server/generated/entity-write-bindings.gen";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import {
  loadCookbookRecipeEvidence,
  loadCookbookSourceRecipeEvidence,
} from "~/server/generic/field-explanation/repo/field-explanation-evidence";
import { listScaffold } from "~/server/generic/list/repo/list";
import { listAll } from "~/server/generic/list/repo/list-all";
import { deleteByPolicy } from "~/server/generic/removal/repo/dispositions";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

// Everything an import knows about a cookbook before its recipes are written: the
// book name plus the full extraction and OPF metadata. `author`/`subjects` default
// to empty (the power-user JSON path has no EPUB to read metadata from).
type CookbookUpsertInput = z.output<typeof upsertCookbookInput>;

/**
 * Source hashes preserve identity across renamed archives; an explicit target
 * authorizes replacement. Legacy sources without a hash retain name matching.
 * Called **once at the
 * start of an import**, before any recipe insert, so the FK target exists; a
 * re-import refreshes `rawJson` + metadata in place. A `Cookbook` only ever
 * exists fully-formed — there is no lazy, metadata-less creation.
 */
export const upsertCookbook = async (
  db: Database,
  input: CookbookUpsertInput,
  actor: ActorContext,
  /** A staged cover already verified and copied to a server-owned key; it
   * wins over `input.coverImageId`. */
  coverUpload?: BoundImageUpload["record"],
): Promise<{
  output: { id: CookbookShortcode; name: string };
  entityId: CookbookId;
  productId: ProductId | null;
  /** Whether this upsert attached the requested cover (a book that already
   * has one keeps it). */
  coverAttached: boolean;
}> => {
  const manifest = input.bundleManifest ?? input.rawJson.bundleManifest;
  const rawJson =
    manifest === undefined
      ? input.rawJson
      : {
          ...input.rawJson,
          bundleManifest: cookbookBundleMetadataSchema.parse({
            manifest,
            cookbook: input.rawJson,
            report: input.report,
          }).manifest,
        };
  const sourceHash = manifest !== undefined ? rawJson.source.sha256 : undefined;
  const resolveTarget = async (database: Database) => {
    if (input.cookbookId)
      return getCookbookById(
        database,
        await resolveOrThrow(database, "cookbook", input.cookbookId),
      );
    if (sourceHash) {
      const matches = await getRelationalDb(database).query.cookbook.findMany({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(
              table,
              and(
                sql`${cookbook.rawJson}->'source'->>'sha256' = ${sourceHash}`,
                notDeleted(cookbook),
              ),
            ),
        },
        limit: 2,
      });
      if (matches.length > 1)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "This source matches several cookbooks; choose an explicit reviewed cookbook target.",
        );
      if (matches[0]) return matches[0];
    }
    const named = await getCookbookByName(database, input.name);
    if (named && sourceHash) {
      const previous = cookbookExtractionSchema.safeParse(named.rawJson);
      if (!previous.success || previous.data.source.sha256 !== sourceHash)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `Cookbook "${input.name}" contains a different source. Choose a distinct name or enter its cookbook code as an explicit reviewed target.`,
        );
    }
    return named;
  };
  const target = await resolveTarget(db);
  if (input.cookbookId && !target)
    throw createAppError(
      "COOKBOOK_NOT_FOUND",
      "Reviewed cookbook target does not exist",
    );
  const values: Omit<typeof cookbook.$inferInsert, "shortcode"> = {
    name: target?.name ?? input.name,
    rawJson,
    report: input.report ?? null,
    author: input.author ?? [],
    subjects: input.subjects ?? [],
    sourceLabel: input.sourceLabel,
    importedAt: new Date(),
  };

  // Insert (existingId === null) or update one cookbook row, then associate the
  // cover image and log the audit entry — all in one transaction.
  const commit = (
    existingId: CookbookId | null,
  ): Promise<{
    output: { id: CookbookShortcode; name: string };
    entityId: CookbookId;
    productId: ProductId | null;
    coverAttached: boolean;
  }> =>
    withTransaction(db, async (tx) => {
      // Repeat source checks in the writer, including the name-conflict retry.
      const current = await resolveTarget(databaseForTransaction(tx));
      if (current && current.id !== existingId)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Cookbook import target changed; review and retry the import.",
        );
      // A metadata-only re-open upsert (no cover) must never clear a cover,
      // and a re-import never replaces one already chosen.
      const hasCover = existingId
        ? (await singularAttachmentImageIds(tx, [existingId], "cover")).has(
            existingId,
          )
        : false;
      const directCoverId = coverUpload ? undefined : input.coverImageId;
      // A direct id meets the attach-existing bar whether or not it lands: a
      // staged PENDING row, a failed or missing file is refused outright.
      if (directCoverId) await lockLiveImageForNewOwner(tx, directCoverId);
      const shouldAttachCover =
        (coverUpload !== undefined || directCoverId !== undefined) && !hasCover;
      const row = existingId
        ? await updateAndReturn(
            tx,
            cookbook,
            values,
            eq(cookbook.id, existingId),
          )
        : await insertWithShortcode(tx, "cookbook", values);
      const id = row.id;
      if (shouldAttachCover && coverUpload) {
        // The attachment pipeline's own promotion: the bound PENDING row
        // becomes UPLOADED with its verified metadata, then takes the slot.
        await createOrReuseAttachedImage(
          databaseForTransaction(tx),
          coverUpload,
          parseEntityRef("cookbook", id),
        );
      } else if (shouldAttachCover && directCoverId) {
        await replaceSingularAttachment(tx, id, "cover", directCoverId);
      }

      await logAuditEntry(tx, actor, {
        entityKind: "cookbook",
        entityId: id,
        action: existingId ? "update" : "create",
      });
      return {
        output: {
          id: parseShortcodeFor("cookbook", row.shortcode),
          name: row.name,
        },
        entityId: id,
        productId: row.productId,
        coverAttached: shouldAttachCover,
      };
    });

  if (target) {
    return commit(target.id);
  }

  // No match: insert. `commit(null)` runs the INSERT in its own transaction, so a
  // concurrent same-name import that wins the race makes this txn abort on
  // `Cookbook_name_key` and fully roll back; we then re-SELECT the winner and
  // update it instead of 500ing.
  return runWithConflictRecovery(
    () => commit(null),
    async (error) => {
      const winner = await resolveTarget(db);
      if (!winner) throw error;
      return commit(winner.id);
    },
    (error) => isUniqueViolation(error, "Cookbook_name_key"),
  );
};

/** A non-deleted cookbook by name, or null. */
export const getCookbookByName = async (db: Database, name: string) => {
  const row = await getRelationalDb(db).query.cookbook.findFirst({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(eq(cookbook.name, name), notDeleted(cookbook)),
        ),
    },
  });
  return row ?? null;
};

/** A non-deleted cookbook by id, or null. */
const getCookbookById = async (db: Database, id: CookbookId) => {
  const row = await getRelationalDb(db).query.cookbook.findFirst({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(table, and(eq(cookbook.id, id), notDeleted(cookbook))),
    },
  });
  return row ?? null;
};

/**
 * The browse index's read: live recipe counts as a correlated count (a
 * cookbook with zero current recipes still lists), the extraction facts, and
 * the cover of the book and of its live shelf copy.
 */
export const cookbookScaffold = listScaffold("cookbook", cookbook, {
  readSchema: cookbookRepositoryReadSchema,
  derived: {
    recipeCount: related(recipe, (r) =>
      eq(r.cookbookId, outer(cookbook.id)),
    ).count(),
  },
  read: {
    search: cookbookSearch,
    evidence: {
      recipeCount: loadCookbookRecipeEvidence,
      sourceRecipeCount: loadCookbookSourceRecipeEvidence,
    },
    columns: {
      sourceRecipeCount: cookbookSourceRecipeCountSql(cookbook.rawJson),
      // Rows from before the book-tree format hold a flat array.
      needsReextract: sql<boolean>`jsonb_typeof(${cookbook.rawJson}) = 'array'`,
    },
    media: true,
    bindings: (bind) => {
      const covers = bind.ids(async ({ db, ids }) => {
        const copies = await unwrapDb(db)
          .select({
            cookbookId: cookbook.id,
            id: product.id,
            shortcode: product.shortcode,
            name: product.name,
          })
          .from(cookbook)
          .innerJoin(
            product,
            and(eq(product.id, cookbook.productId), notDeleted(product)),
          )
          .where(
            inArray(
              cookbook.id,
              ids.map((id) => parseEntityId("cookbook", id)),
            ),
          );
        const images = await resolveEntityDisplayImages(db, [
          ...ids.map((id) => ({
            entityKind: "cookbook" as const,
            entityId: id,
          })),
          ...copies.map((copy) => ({
            entityKind: "product" as const,
            entityId: copy.id,
          })),
        ]);
        return {
          images,
          copies: new Map(copies.map((copy) => [copy.cookbookId, copy])),
        };
      });
      return [
        covers.fields(
          rawCookbookOutput.pick({ coverUrl: true, product: true }),
          (row, loaded) => {
            const copy = loaded.copies.get(row.id);
            return {
              coverUrl:
                loaded.images.get(entityRefKey("cookbook", row.id))?.url ??
                null,
              product: copy
                ? {
                    id: parseShortcodeFor("product", copy.shortcode),
                    name: copy.name,
                    coverUrl:
                      loaded.images.get(entityRefKey("product", copy.id))
                        ?.url ?? null,
                  }
                : null,
            };
          },
        ),
      ];
    },
  },
});

/** Every cookbook, by title: the `cookbook.list` roster the recipe pickers read. */
export const listCookbooks = async (
  db: Database,
): Promise<RawCookbookOutput[]> =>
  (
    await listAll((pagination) =>
      cookbookScaffold.read(db, {
        filters: {},
        sorts: [{ orderBy: "name", direction: "asc" }],
        pagination,
      }),
    )
  ).data.map((row) => rawCookbookOutput.parse(row));

/** The audited cookbook edits: title/author/subjects plus the shelf-copy link. */
type CookbookEdit = CookbookUpdateInput & { productId?: ProductId | null };

const cookbookCrud = createEntityCrud({
  table: cookbook,
  entity: "cookbook",
  scaffold: cookbookScaffold,
  output: rawCookbookOutput,
  toUpdate: (data: CookbookEdit) => buildPartialUpdateValues(data),
  auditUpdateFields: ["name", "author", "subjects", "productId"],
  // The live title is unique, so a taken title is refused up front naming the
  // holder; the unique index backstops a race.
  prepare: async (tx, id, data) => {
    if (data.name === undefined) return;
    const [holder] = await tx
      .select({ shortcode: cookbook.shortcode })
      .from(cookbook)
      .where(
        and(
          eq(cookbook.name, data.name),
          ne(cookbook.id, id),
          notDeleted(cookbook),
        ),
      )
      .limit(1);
    if (holder) {
      throw createAppError(
        "DUPLICATE_RECORD",
        `Cookbook title "${data.name}" is already used by ${holder.shortcode}; pick another title.`,
      );
    }
  },
});

/** One live cookbook by public code, or null. */
export const readCookbook = cookbookCrud.getByShortcode;

const cookbookSummaryOrThrow = async (db: Database, shortcode: string) => {
  const summary = await readCookbook(db, shortcode);
  if (!summary) {
    throw createAppError(
      "COOKBOOK_NOT_FOUND",
      `Cookbook ${shortcode} not found`,
    );
  }
  return summary;
};

/**
 * Point a cookbook at the physical copy on the shelf, or clear the link
 * (`productId: null`). Always operator-driven and always one book at a time:
 * matching by title is unsafe (see the `Cookbook.productId` column comment —
 * "Tartine Book No. 3" and "Tartine: A Classic Revisited" are different books),
 * so nothing in the codebase writes this without a human choosing the product.
 *
 * No uniqueness guard on the product side. Two cookbooks claiming one copy is
 * odd but harmless — nothing derives money or stock from this edge.
 */
export const setCookbookProduct = async (
  db: Database,
  actor: ActorContext,
  id: CookbookId,
  productId: ProductId | null,
): Promise<RawCookbookOutput> => {
  const shortcode = await cookbookCrud.update(
    db,
    id,
    { productId },
    actor,
    async (_tx, receipt) => receipt.shortcode,
  );
  // Re-read through the shared projection outside the transaction so the
  // caller gets the same hydrated shape as the browse index without loading
  // every cookbook for a one-row mutation result.
  return cookbookSummaryOrThrow(db, shortcode);
};

/**
 * Rename a cookbook or edit its author/subject lists (`cookbook.update`);
 * the caller's transaction (the kernel's) rolls back on a refused title.
 */
export const updateCookbook = cookbookCrud.updateWriter(
  ENTITY_STORED_WRITES.cookbook.update,
  (output, entityId) => ({ output, entityId }),
);

/**
 * The stored book tree, parsed. A legacy flat array (pre-tree rows) is a
 * `COOKBOOK_SOURCE_STALE` error: those books must be re-extracted from the
 * EPUB before anything can be imported from them.
 */
const parseStoredExtraction = (
  id: CookbookId,
  rawJson: CookbookExtraction,
): CookbookExtraction => {
  if (isLegacyCookbookRawJson(rawJson)) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Cookbook ${id} was extracted with a retired format; re-extract it from the EPUB`,
    );
  }
  return cookbookExtractionSchema.parse(rawJson);
};

/**
 * The cookbook's stored extraction (`rawJson`) + report + identity, so the
 * importer can re-open it for selective re-import. No recipe writes here —
 * importing reuses the `importCookbookStream` path with these recipe ids.
 */
export const getCookbookSource = async (
  db: Database,
  id: CookbookId,
): Promise<{
  id: CookbookId;
  name: string;
  cookbook: CookbookExtraction;
  report: CookbookRunReport | null;
}> => {
  const cb = await getCookbookById(db, id);
  if (!cb) {
    throw createAppError("COOKBOOK_NOT_FOUND", `Cookbook ${id} not found`);
  }
  return {
    id,
    name: cb.name,
    cookbook: parseStoredExtraction(id, cb.rawJson),
    report: cb.report ? cookbookRunReportSchema.parse(cb.report) : null,
  };
};

/** `Recipe.id` → recipe item, for every recipe in the tree. */
export const cookbookRecipesById = (
  extraction: CookbookExtraction,
): Map<string, { recipe: CookbookRecipe; chapter: string | null }> =>
  new Map(
    flattenCookbookRecipes(extraction).map((entry) => [entry.recipe.id, entry]),
  );

const COOKBOOK_RECIPE_ITEM_KIND = "recipe";

const cookbookPhotoRefSchema = z.object({
  path: z.string().min(1),
  mime: z.string().min(1),
});

const cookbookRecipePhotoMetaSchema = z.object({
  name: z.string().min(1),
  photos: z.array(cookbookPhotoRefSchema).default([]),
});

const bundleImageAssetSchema = z.object({
  source_path: z.string(),
  mime: z.string(),
  sha256: z.string(),
  bytes: z.number().int().nonnegative(),
});

/**
 * Resolve a source recipe's photo only when it still belongs to the requested
 * live recipe (matched by the item's unique `name`, which the import stamps
 * as the recipe name). When `photoPath` is provided, resolves that exact photo
 * in `source.recipe.photos`; otherwise defaults to the hero photo (`photos[0]`).
 *
 * Extracts only the single matching recipe item and optional bundle asset
 * inside Postgres instead of loading and Zod-parsing the entire multi-MB
 * `Cookbook.rawJson` on every photo attachment.
 */
export const getCookbookRecipePhotoSource = async (
  db: Database,
  cookbookId: CookbookId,
  recipeId: RecipeId,
  sourceRecipeId: string,
  photoPath?: string,
) => {
  const rows = await getDb(db)
    .select({
      id: cookbook.id,
      rawType: sql<string | null>`jsonb_typeof(${cookbook.rawJson})`,
      sourceSha256: sql<
        string | null
      >`${cookbook.rawJson}->'source'->>'sha256'`,
      hasBundleManifest: sql<boolean>`(${cookbook.rawJson} ? 'bundleManifest')`,
      bundleSourceSha256: sql<
        string | null
      >`${cookbook.rawJson}->'bundleManifest'->>'source_sha256'`,
      recipeItem: sql<unknown>`(
        SELECT jsonb_build_object(
          'name', item->>'name',
          'photos', coalesce(item->'photos', '[]'::jsonb)
        )
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(${cookbook.rawJson}->'chapters') = 'array'
            THEN ${cookbook.rawJson}->'chapters'
            ELSE '[]'::jsonb
          END
        ) AS ch(chapter),
        LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(ch.chapter->'items') = 'array'
            THEN ch.chapter->'items'
            ELSE '[]'::jsonb
          END
        ) AS it(item)
        WHERE it.item->>'kind' = ${COOKBOOK_RECIPE_ITEM_KIND}
          AND it.item->>'id' = ${sourceRecipeId}
        LIMIT 1
      )`,
      bundleAsset: sql<unknown>`CASE WHEN ${cookbook.rawJson} ? 'bundleManifest' THEN (
        SELECT asset
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(${cookbook.rawJson}->'bundleManifest'->'images') = 'array'
            THEN ${cookbook.rawJson}->'bundleManifest'->'images'
            ELSE '[]'::jsonb
          END
        ) AS a(asset)
        WHERE a.asset->>'source_path' = coalesce(
          ${photoPath ?? null}::text,
          (
            SELECT it.item->'photos'->0->>'path'
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(${cookbook.rawJson}->'chapters') = 'array'
                THEN ${cookbook.rawJson}->'chapters'
                ELSE '[]'::jsonb
              END
            ) AS ch(chapter),
            LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(ch.chapter->'items') = 'array'
                THEN ch.chapter->'items'
                ELSE '[]'::jsonb
              END
            ) AS it(item)
            WHERE it.item->>'kind' = ${COOKBOOK_RECIPE_ITEM_KIND}
              AND it.item->>'id' = ${sourceRecipeId}
            LIMIT 1
          )
        )
        LIMIT 1
      ) ELSE NULL END`,
    })
    .from(cookbook)
    .where(and(eq(cookbook.id, cookbookId), notDeleted(cookbook)))
    .limit(1);

  const row = rows[0];
  if (!row) {
    throw createAppError("COOKBOOK_NOT_FOUND", "Cookbook not found");
  }
  if (row.rawType === "array") {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Cookbook ${cookbookId} was extracted with a retired format; re-extract it from the EPUB`,
    );
  }
  if (!row.recipeItem) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Recipe ${sourceRecipeId} is not in this cookbook's extraction`,
    );
  }
  const parsedItem = cookbookRecipePhotoMetaSchema.safeParse(row.recipeItem);
  if (!parsedItem.success) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Stored extraction for cookbook ${cookbookId} is malformed`,
    );
  }
  const heroPhoto = parsedItem.data.photos[0];
  const photo = photoPath
    ? parsedItem.data.photos.find((candidate) => candidate.path === photoPath)
    : heroPhoto;
  if (!photo) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      photoPath
        ? `Photo ${photoPath} is not in the selected cookbook recipe`
        : "The selected cookbook recipe has no photo in the EPUB",
    );
  }
  const isHero = photo === heroPhoto;

  const target = await getRelationalDb(db).query.recipe.findFirst({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(
            eq(recipe.id, recipeId),
            eq(recipe.cookbookId, cookbookId),
            or(
              eq(recipe.cookbookSourceRecipeId, sourceRecipeId),
              and(
                isNull(recipe.cookbookSourceRecipeId),
                eq(
                  normalizedTitleSql(recipe.name),
                  normalizeTitle(parsedItem.data.name),
                ),
              ),
            ),
            notDeleted(recipe),
          ),
        ),
    },
    columns: { id: true },
  });
  if (!target) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Recipe does not match the selected cookbook source",
    );
  }

  if (row.hasBundleManifest) {
    const asset = bundleImageAssetSchema.safeParse(row.bundleAsset).data;
    if (
      !asset ||
      asset.mime !== photo.mime ||
      !row.bundleSourceSha256 ||
      row.bundleSourceSha256 !== row.sourceSha256
    ) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Saved bundle image evidence differs from cookbook source",
      );
    }
    return {
      path: photo.path,
      mime: photo.mime,
      isHero,
      expectedSha256: asset.sha256,
      expectedBytes: asset.bytes,
    };
  }
  return { path: photo.path, mime: photo.mime, isHero };
};

/**
 * Delete a cookbook and everything imported from it, in one transaction: the
 * `"Recipe.cookbookId"` edge is overridden to run the recipe cascade
 * ({@link deleteRecipesByCookbookTx} — sections / ingredients / images /
 * embeddings / audit) instead of the policy's default per-column soft-delete,
 * and the `Cookbook` row itself (plus its cover attachment, per
 * {@link DECLARED_EDGE_DELETE_POLICIES.cookbook}) is removed by the same
 * {@link deleteByPolicy} call. Returns the deleted recipe ids so the caller
 * can run mutation side-effects and recompute the surviving parent recipes.
 */
export const deleteCookbook = async (
  db: Database,
  id: CookbookId,
  actor: ActorContext,
): Promise<{ deletedRecipeIds: RecipeId[]; detachedImageKeys: string[] }> => {
  const cb = await getCookbookById(db, id);
  if (!cb) {
    throw createAppError("COOKBOOK_NOT_FOUND", `Cookbook ${id} not found`);
  }

  // The override can't return a value, so the recipe cascade's ids/detached
  // keys are captured here and merged with the root removal's own result
  // below.
  let deletedRecipeIds: RecipeId[] = [];
  let recipeImageKeys: string[] = [];

  const { detachedImageKeys } = await deleteByPolicy(db, {
    entity: "cookbook",
    policy: DECLARED_EDGE_DELETE_POLICIES.cookbook,
    ids: [id],
    actor,
    overrides: (
      await DECLARED_EDGE_DELETE_HOOKS.cookbook({
        id,
        actor,
        onDeleted: (result) => {
          deletedRecipeIds = result.recipeIds;
          recipeImageKeys = result.detachedImageKeys;
        },
      })
    ).overrides,
  });

  return {
    deletedRecipeIds,
    detachedImageKeys: [...recipeImageKeys, ...detachedImageKeys],
  };
};

export type CookbookReprocessSelection = {
  readonly recipes: readonly {
    readonly recipe: CookbookRecipe;
    readonly chapter: string | null;
  }[];
  readonly cookbook: { readonly id: CookbookId; readonly name: string };
  readonly importContext: CookbookImportContext;
  readonly importableExtras: readonly string[];
};

/**
 * Re-derive a cookbook's already-imported recipes from its stored `rawJson` —
 * re-running the ingredient/yield parser (and hybrid LLM repair when supplied
 * by the workflow) so parser upgrades apply without re-uploading the EPUB.
 * Recipes are matched by source ID or whitespace-normalized title; recipes in
 * `rawJson` that were never imported are returned as `importableExtras` rather
 * than auto-created, preserving the user's original selection.
 *
 * Selection is separate from each reprocess write so a declarative stream can
 * keep the same honest total without inventing an item for importable extras.
 */
export const prepareCookbookReprocessing = async (
  db: Database,
  id: CookbookId,
): Promise<CookbookReprocessSelection> => {
  const cb = await getCookbookById(db, id);
  if (!cb) {
    throw createAppError("COOKBOOK_NOT_FOUND", `Cookbook ${id} not found`);
  }

  const existingRefs = await getCookbookRecipeCoverageRefs(db, id);
  const importedSourceIds = new Set(
    existingRefs.flatMap((row) =>
      row.cookbookSourceRecipeId ? [row.cookbookSourceRecipeId] : [],
    ),
  );
  const legacyImportedTitles = new Set(
    existingRefs
      .filter((row) => row.cookbookSourceRecipeId === null)
      .map((row) => normalizeTitle(row.name)),
  );
  const cookbook = { id, name: cb.name };
  const extraction = parseStoredExtraction(id, cb.rawJson);
  const all = flattenCookbookRecipes(extraction);
  const matched = (entry: (typeof all)[number]) =>
    importedSourceIds.has(entry.recipe.id) ||
    legacyImportedTitles.has(normalizeTitle(entry.recipe.name));

  // Already-imported recipes get re-derived; the rest are reported as extras.
  const toReprocess = all.filter(matched);
  const importableExtras = all
    .filter((entry) => !matched(entry))
    .map((entry) => entry.recipe.name);

  // Shared context for the loop: running title map (forward refs in-memory),
  // the tree (item id → name, for sub-recipe links) and an ingredient id
  // cache (resolve a repeated ingredient once).
  const importCtx: CookbookImportContext = {
    titleToId: await getCookbookRecipeIdsByTitle(db, id),
    extraction,
    ingredientIdByName: new Map(),
  };
  return {
    recipes: toReprocess,
    cookbook,
    importContext: importCtx,
    importableExtras,
  };
};

/** Reprocess one selected recipe against the shared title and ingredient maps. */
export const reprocessCookbookRecipe = async (
  db: Database,
  selection: CookbookReprocessSelection,
  entry: CookbookReprocessSelection["recipes"][number],
  actor: ActorContext,
  options: Omit<CookbookRecipeConvertOptions, "reparseIngredients"> = {},
): Promise<RecipeId> =>
  (
    await upsertCookbookRecipeFromCookbook(
      entry.recipe,
      entry.chapter,
      selection.cookbook,
      db,
      actor,
      selection.importContext,
      { ...options, reparseIngredients: true },
    )
  ).id;

/**
 * The source recipes a book does not hold yet (matched by name, as the import and reprocess do)
 * and how many it does. One rule for the report's list, a chunk's `remaining` and the commands.
 */
export const getCookbookSourceCoverage = async (
  db: Database,
  id: CookbookId,
) => {
  const source = await getCookbookSource(db, id);
  const existingRefs = await getCookbookRecipeCoverageRefs(db, id);
  const importedSourceIds = new Set(
    existingRefs.flatMap((row) =>
      row.cookbookSourceRecipeId ? [row.cookbookSourceRecipeId] : [],
    ),
  );
  const legacyImportedTitles = new Set(
    existingRefs
      .filter((row) => row.cookbookSourceRecipeId === null)
      .map((row) => normalizeTitle(row.name)),
  );
  const all = flattenCookbookRecipes(source.cookbook);
  const missing = all.filter(
    (entry) =>
      !importedSourceIds.has(entry.recipe.id) &&
      !legacyImportedTitles.has(normalizeTitle(entry.recipe.name)),
  );
  return { total: all.length, missing };
};

/** Live recipes of a book whose totals were never (re)computed: an interrupted call's leftovers. */
export const getStaleCookbookRecipeIds = async (
  db: Database,
  id: CookbookId,
): Promise<RecipeId[]> =>
  (
    await getDb(db)
      .select({ id: recipe.id })
      .from(recipe)
      .where(
        and(
          eq(recipe.cookbookId, id),
          notDeleted(recipe),
          isNull(recipe.totalsComputedAt),
        ),
      )
  ).map((row) => row.id);

interface CookbookDeleteEdgeContext {
  id: CookbookId;
  actor: ActorContext;
  onDeleted: (result: {
    recipeIds: RecipeId[];
    detachedImageKeys: string[];
  }) => void;
}
export const cookbookDeleteEdgeHandlers = (
  context: CookbookDeleteEdgeContext,
) => {
  const { id, actor, onDeleted } = context;
  return {
    cascadeRecipes: async (tx: DrizzleTransaction): Promise<void> => {
      const result = await deleteRecipesByCookbookTx(tx, id, actor);
      onDeleted(result);
    },
  };
};
