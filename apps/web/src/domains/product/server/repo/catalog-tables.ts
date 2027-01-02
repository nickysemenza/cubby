/**
 * Catalog tables persistence, per-category undo, and bulk reads.
 * `CatalogTable` and `ProductCatalogEntry`'s table/cells columns are rebuildable
 * projections; writes hold the money lock (`groupWrite`) with no model call inside.
 */
import {
  CATALOG_HOME_MAX_COVERS,
  catalogCellsSchema,
  catalogGroupingTableSchema,
  catalogTableColumnSchema,
  type CatalogCells,
  type CatalogHomeCategory,
  type CatalogTableSectionOut,
  type CatalogUndoCategorySkip,
  type ProductCatalogHomeOut,
  type ProductCatalogOut,
} from "@cubby/schemas/catalog-table";
import type { ActorContext } from "@cubby/schemas/context";
import {
  entityIdSchema,
  productCategoryShortcode,
  productId,
  productShortcode,
  runEntityId,
  vendorId,
  type ProductCategoryId,
  type ProductCategoryShortcode,
  type ProductId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { productGroupFacts } from "@cubby/schemas/product-group";
import {
  productRatingProfileKey,
  ratingProfileFor,
} from "@cubby/schemas/product-rating-profiles";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { productFinish } from "~/domains/color/server/policy/finish";
import { loadColorBook } from "~/domains/color/server/repo/color";
import { productHasDisplayableImageSql } from "~/domains/image/server/repo/image-displayability";
import { comparisonPricePositions } from "~/domains/product/comparison-price-positions";
import { getProductCoverImageUrlsByProductIds } from "~/domains/product/server/repo/crud";
import { loadLatestProductPaidPrices } from "~/domains/product/server/repo/pricing";
import { loadProductQuantitySummaries } from "~/domains/product/server/repo/quantity-ledger";
import type { Database } from "~/server/db";
import { effectiveFieldSql } from "~/server/db/computed/effective-field";
import { namesMakerSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import { hierarchyDescendantsSql } from "~/server/generic/list/repo/hierarchy";
import { canonicalJson } from "~/server/lib/canonical-json";

import {
  catalogCellText,
  catalogColumnsWithAttributes,
  currentCatalogCellsSql,
} from "./catalog-table-cells";
import {
  catalogColor,
  productShade,
  productShadeSql,
} from "./catalog-table-color";
import {
  finalizeCatalogTableSection,
  isColorColumn,
  isFinishColumn,
  type RawCatalogRow,
} from "./catalog-table-finalize";
import {
  productGroupSlot,
  type PlannedCatalogTable,
  type VerifiedCatalogPlacement,
} from "./catalog-tables-plan";
import {
  parseSortableNumber,
  readProductGroupFacts,
  sortableScalarValue,
  sortProductGroupMembers,
} from "./product-group-facts";
import {
  loadGroupComparisonUnitPrices,
  loadProductGroupFamilies,
} from "./product-group-read";
import { groupDisplayTitle } from "./product-group-title";
import { groupWrite, inputsHashSql, wakeColorNames } from "./product-groups";
import { loadProductPurchased } from "./product-purchased";

const productCategoryId = entityIdSchema("productCategory");
const namesMaker = namesMakerSql("brand");
const LAYOUT_KEY = "catalogLayout";

const storedTableSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  columns: z.array(catalogTableColumnSchema),
  position: z.number().int(),
  runId: runEntityId.nullable(),
});
type StoredCatalogTable = z.infer<typeof storedTableSchema>;

const tableShape = (tables: readonly StoredCatalogTable[]) =>
  canonicalJson(
    tables.map(({ id, title, columns, position }) => ({
      id,
      title,
      columns,
      position,
    })),
  );

const entryStateSchema = z.object({
  tableId: z.uuid().nullable(),
  cells: catalogCellsSchema,
  cellsHash: z.string(),
  catalogAnswerHash: z.string().nullable(),
  catalogRunId: runEntityId.nullable(),
});
type EntryState = z.infer<typeof entryStateSchema>;
const EMPTY_ENTRY: EntryState = {
  tableId: null,
  cells: {},
  cellsHash: "",
  catalogAnswerHash: null,
  catalogRunId: null,
};

const inputRowSchema = z.object({
  id: productId,
  shortcode: productShortcode,
  name: z.string(),
  brandId: vendorId.nullable(),
  brand: z.string().nullable(),
  categoryId: productCategoryId.nullable(),
  categoryShortcode: productCategoryShortcode.nullable(),
  categoryName: z.string().nullable(),
  size: z.string().nullable(),
  color: z.string().nullable(),
  groupKey: z.uuid().nullable(),
  inputsHash: z.string(),
  catalogEntry: entryStateSchema.nullable(),
});
export type CatalogInput = z.infer<typeof inputRowSchema>;

async function loadInputsWhere(db: RepositoryQueryInput, where: SQL) {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT p.id, p.shortcode, p.name, brand.id AS "brandId", brand.name AS brand,
      cat.id AS "categoryId", cat.shortcode AS "categoryShortcode", cat.name AS "categoryName",
      p.size, p.color, entry."groupKey", ${inputsHashSql} AS "inputsHash",
      CASE WHEN entry."productId" IS NULL THEN NULL ELSE jsonb_build_object(
        'tableId', entry."tableId", 'cells', entry.cells, 'cellsHash', entry."cellsHash",
        'catalogAnswerHash', entry."catalogAnswerHash", 'catalogRunId', entry."catalogRunId") END AS "catalogEntry"
    FROM "Product" p
    LEFT JOIN "ProductCatalogEntry" entry ON entry."productId" = p.id
    LEFT JOIN "Vendor" brand ON brand.id = p."brandId" AND ${namesMaker}
    LEFT JOIN "ProductCategory" cat ON cat.id = p."categoryId" AND ${notDeleted("cat")}
    WHERE ${notDeleted("p")} AND ${where}
    ORDER BY p.id`);
  return z.array(inputRowSchema).parse(rows);
}

export const loadCatalogInput = async (
  db: RepositoryQueryInput,
  id: ProductId,
) => (await loadInputsWhere(db, sql`p.id = ${id}::uuid`))[0] ?? null;

export const loadCategoryCatalogInputs = (
  db: RepositoryQueryInput,
  categoryIds?: readonly ProductCategoryId[],
) =>
  loadInputsWhere(
    db,
    categoryIds
      ? sql`cat.id = ANY(${uuidArrayParam([...categoryIds])})`
      : sql`cat.id IS NOT NULL`,
  );

export async function loadCategoryTables(
  db: RepositoryQueryInput,
  categoryId: ProductCategoryId,
): Promise<StoredCatalogTable[]> {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT id, title, columns, position, "runId"
    FROM "CatalogTable" WHERE "categoryId" = ${categoryId}::uuid
    ORDER BY position, id`);
  return z.array(storedTableSchema).parse(rows);
}

const groupingTableRows = z.array(
  catalogGroupingTableSchema.extend({ id: z.uuid() }),
);

export async function loadCatalogGroupingTables(
  db: RepositoryQueryInput,
  selected: SQL,
  includeDescendants: boolean,
) {
  const categories = includeDescendants
    ? hierarchyDescendantsSql("productCategory", selected)
    : selected;
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT t.id, t.title, c.name AS "categoryName", t.columns
    FROM "CatalogTable" t
    JOIN "ProductCategory" c ON c.id = t."categoryId"
    WHERE c.id IN ${categories} AND ${notDeleted("c")}
    ORDER BY c."sortOrder", c.name, c.id, t.position, t.id`);
  return groupingTableRows.parse(rows);
}

async function readProductCatalogGrouping(
  db: Database,
  categoryId: ProductCategoryId,
  includeDescendants: boolean,
): Promise<ProductCatalogOut> {
  const [category, groupingTables] = await Promise.all([
    repositoryQueries(db).execute<Record<string, unknown>>(sql`
      SELECT c.shortcode AS "categoryId", c.name AS "categoryName",
        (SELECT count(*)::int FROM "Product" p
          WHERE p."categoryId" = c.id AND ${notDeleted("p")}) AS "productCount"
      FROM "ProductCategory" c
      WHERE c.id = ${categoryId}::uuid AND ${notDeleted("c")}`),
    loadCatalogGroupingTables(
      db,
      sql`(${categoryId}::uuid)`,
      includeDescendants,
    ),
  ]);
  const found = z
    .object({
      categoryId: productCategoryShortcode,
      categoryName: z.string(),
      productCount: z.number().int().nonnegative(),
    })
    .safeParse(category.rows[0]);
  if (!found.success)
    throw createAppError(
      "PRODUCT_CATEGORY_NOT_FOUND",
      "Product category not found",
    );
  return {
    ...found.data,
    tables: [],
    groupingTables: groupingTables.map(({ title, categoryName, columns }) => ({
      title,
      categoryName,
      columns,
    })),
  };
}

/** True once any catalog backfill Run has been applied and not undone. */
export async function automaticCatalogPlacementOpen(db: RepositoryQueryInput) {
  const { rows } = await repositoryQueries(db).execute<Record<string, unknown>>(
    sql`SELECT 1 FROM "CatalogTable" WHERE "runId" IS NOT NULL LIMIT 1`,
  );
  return rows.length > 0;
}

export async function findGroupSiblingTableId(
  db: RepositoryQueryInput,
  row: Pick<CatalogInput, "id" | "brandId" | "groupKey" | "categoryId">,
): Promise<string | null> {
  if (!row.brandId || !row.groupKey || !row.categoryId) return null;
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT entry."tableId" FROM "Product" p
    JOIN "ProductCatalogEntry" entry ON entry."productId" = p.id
    JOIN "CatalogTable" ct ON ct.id = entry."tableId" AND ct."categoryId" = ${row.categoryId}::uuid
    WHERE ${notDeleted("p")} AND p.id <> ${row.id}::uuid
      AND p."categoryId" = ${row.categoryId}::uuid AND p."brandId" = ${row.brandId}::uuid
      AND entry."groupKey" = ${row.groupKey}::uuid
    ORDER BY ct.position, ct.id LIMIT 1`);
  return z
    .uuid()
    .nullable()
    .parse(rows[0]?.tableId ?? null);
}

export const catalogUnmoved = (
  before: CatalogInput,
  now: CatalogInput | undefined,
) =>
  now?.inputsHash === before.inputsHash &&
  now.categoryId === before.categoryId &&
  now.groupKey === before.groupKey &&
  canonicalJson(now.catalogEntry ?? EMPTY_ENTRY) ===
    canonicalJson(before.catalogEntry ?? EMPTY_ENTRY);

export const catalogPlacementChanges = (
  row: CatalogInput,
  tableId: string | null,
  cells: CatalogCells,
  cellsHash: string = row.inputsHash,
) =>
  (row.catalogEntry?.tableId ?? null) !== tableId ||
  canonicalJson(row.catalogEntry?.cells ?? {}) !== canonicalJson(cells) ||
  (Object.keys(cells).length > 0 &&
    (row.catalogEntry?.cellsHash === row.inputsHash) !==
      (cellsHash === row.inputsHash));

/** Upserts only catalog columns; never touches groupKey, facts, factsHash, answerHash or runId. */
async function upsertEntries(
  tx: Database,
  entries: readonly (EntryState & { productId: ProductId })[],
) {
  if (!entries.length) return;
  await repositoryQueries(tx).execute(sql`
    INSERT INTO "ProductCatalogEntry"
      ("productId", "factsHash", "tableId", cells, "cellsHash", "catalogAnswerHash", "catalogRunId")
    SELECT "productId", '', "tableId", cells, "cellsHash", "catalogAnswerHash", "catalogRunId"
    FROM jsonb_to_recordset(${JSON.stringify(entries)}::jsonb) AS e(
      "productId" uuid, "tableId" uuid, cells jsonb, "cellsHash" text,
      "catalogAnswerHash" text, "catalogRunId" uuid)
    ORDER BY "productId"
    ON CONFLICT ("productId") DO UPDATE SET
      "tableId" = excluded."tableId", cells = excluded.cells, "cellsHash" = excluded."cellsHash",
      "catalogAnswerHash" = excluded."catalogAnswerHash", "catalogRunId" = excluded."catalogRunId",
      "updatedAt" = now()`);
}

async function syncTables(
  tx: Database,
  categoryId: ProductCategoryId,
  before: readonly StoredCatalogTable[],
  after: readonly StoredCatalogTable[],
) {
  const keep = new Set(after.map((t) => t.id));
  const drop = before.map((t) => t.id).filter((id) => !keep.has(id));
  if (drop.length) {
    await repositoryQueries(tx).execute(sql`
      DELETE FROM "CatalogTable"
      WHERE "categoryId" = ${categoryId}::uuid AND id = ANY(${uuidArrayParam(drop)})`);
  }
  if (!after.length) return;
  await repositoryQueries(tx).execute(sql`
    INSERT INTO "CatalogTable" (id, "categoryId", title, columns, position, "runId")
    SELECT id, ${categoryId}::uuid, title, columns, position, "runId"
    FROM jsonb_to_recordset(${JSON.stringify(after)}::jsonb) AS t(
      id uuid, title text, columns jsonb, position int, "runId" uuid)
    ORDER BY position, id
    ON CONFLICT (id) DO UPDATE SET
      title = excluded.title, columns = excluded.columns, position = excluded.position,
      "runId" = excluded."runId", "updatedAt" = now()`);
}

export async function writeCatalogEntries(
  tx: Database,
  runId: RunId | null,
  placements: readonly (VerifiedCatalogPlacement<CatalogInput> & {
    cellsHash?: string;
  })[],
  tables?: readonly Pick<StoredCatalogTable, "id" | "columns">[],
): Promise<number> {
  const next = placements.map((p) => {
    const cellsHash = p.cellsHash ?? p.row.inputsHash;
    const changed = catalogPlacementChanges(
      p.row,
      p.tableId,
      p.cells,
      cellsHash,
    );
    return {
      changed,
      productId: p.row.id,
      tableId: p.tableId,
      cells: p.cells,
      cellsHash,
      catalogAnswerHash: p.answerHash,
      catalogRunId:
        (changed && runId) || (p.row.catalogEntry?.catalogRunId ?? null),
    };
  });
  await upsertEntries(tx, next);

  const labelByTableAndKey = new Map<string, Map<string, string>>();
  const recordTableLabels = (
    items: readonly Pick<StoredCatalogTable, "id" | "columns">[],
  ) => {
    for (const table of items) {
      labelByTableAndKey.set(
        table.id,
        new Map(table.columns.map((column) => [column.key, column.label])),
      );
    }
  };
  if (tables) {
    recordTableLabels(tables);
  } else {
    const neededTableIds = [
      ...new Set(
        placements.flatMap(({ row, tableId, cells }) =>
          !row.color?.trim() && tableId && Object.keys(cells).length > 0
            ? [tableId]
            : [],
        ),
      ),
    ];
    if (neededTableIds.length > 0) {
      const { rows } = await repositoryQueries(tx).execute<
        Record<string, unknown>
      >(sql`
        SELECT id, columns
        FROM "CatalogTable"
        WHERE id = ANY(${uuidArrayParam(neededTableIds)})`);
      const tableColumnsSchema = z.object({
        id: z.uuid(),
        columns: z.array(catalogTableColumnSchema),
      });
      recordTableLabels(z.array(tableColumnsSchema).parse(rows));
    }
  }

  await wakeColorNames(
    tx,
    placements.flatMap(({ row, tableId, cells }) => {
      if (row.color?.trim()) return [];
      const { catalogEntry: entry } = row;
      // Tables ignore cells read from older columns, so those showed nothing.
      const shown = entry?.cellsHash === row.inputsHash ? entry.cells : {};
      const labels = tableId ? labelByTableAndKey.get(tableId) : undefined;
      return Object.entries(cells).some(
        ([key, { value }]) =>
          isColorColumn({ label: labels?.get(key) ?? key }) &&
          value !== shown[key]?.value,
      )
        ? [row.id]
        : [];
    }),
  );
  return next.filter((n) => n.changed).length;
}

const savedEntrySchema = entryStateSchema.extend({
  productId,
  inputsHash: z.string(),
});

/** Write one category whole-or-nothing and record one per-category audit snapshot for undo. */
export async function writeCategoryCatalog(
  tx: Database,
  actor: ActorContext,
  runId: RunId | null,
  categoryId: ProductCategoryId,
  beforeTables: readonly StoredCatalogTable[],
  plannedTables: readonly PlannedCatalogTable[],
  placements: readonly VerifiedCatalogPlacement<CatalogInput>[],
): Promise<number> {
  const prevById = new Map(beforeTables.map((t) => [t.id, t]));
  const afterTables: StoredCatalogTable[] = plannedTables.map((t) => {
    const prev = prevById.get(t.id);
    const diff =
      !prev ||
      prev.title !== t.title ||
      prev.position !== t.position ||
      canonicalJson(prev.columns) !== canonicalJson(t.columns);
    return { ...t, runId: (diff && runId) || (prev?.runId ?? null) };
  });
  const tablesChanged =
    canonicalJson([...beforeTables]) !== canonicalJson(afterTables);
  if (tablesChanged)
    await syncTables(tx, categoryId, beforeTables, afterTables);

  const changedCount = await writeCatalogEntries(
    tx,
    runId,
    placements,
    afterTables,
  );
  if (tablesChanged || changedCount > 0) {
    const beforeEntries = placements.map(({ row }) => ({
      productId: row.id,
      ...(row.catalogEntry ?? EMPTY_ENTRY),
      inputsHash: row.inputsHash,
    }));
    await logAuditEntries(tx, runId ? { ...actor, runId } : actor, [
      {
        entityKind: "productCategory",
        entityId: categoryId,
        action: "update",
        changes: {
          [LAYOUT_KEY]: {
            from: { tables: beforeTables, entries: beforeEntries },
            to: { tables: afterTables },
          },
        },
      },
    ]);
  }
  return changedCount;
}

const categoryAuditSchema = z.object({
  categoryId: productCategoryId,
  shortcode: productCategoryShortcode,
  name: z.string(),
  deletedAt: z.unknown().nullable(),
  from: z.object({
    tables: z.array(storedTableSchema),
    entries: z.array(savedEntrySchema),
  }),
  to: z.object({ tables: z.array(storedTableSchema) }),
});

/**
 * Per-category undo for one `layoutCatalog` Run.
 * Skips any category whose tables no longer match what the Run left (by id,
 * title, columns, position). Otherwise restores its tables, restores unchanged
 * Products whose prior table exists again, and clears every other live Product
 * in that category (`tableId: null, cells: {}, cellsHash: ''`) for upkeep.
 */
export async function undoCatalogLayoutRun(
  db: Database,
  actor: ActorContext,
  runId: RunId,
  dryRun: boolean,
): Promise<{
  categoriesRestored: { id: ProductCategoryShortcode; name: string }[];
  categoriesSkipped: {
    id: ProductCategoryShortcode;
    name: string;
    reason: CatalogUndoCategorySkip;
  }[];
  productsRestored: number;
  productsCleared: number;
}> {
  return groupWrite(db, async (tx) => {
    const { rows } = await repositoryQueries(tx).execute<
      Record<string, unknown>
    >(sql`
      SELECT cat.id AS "categoryId", cat.shortcode, cat.name, cat."deletedAt",
        audit.changes->${LAYOUT_KEY}->'from' AS "from",
        audit.changes->${LAYOUT_KEY}->'to' AS "to"
      FROM "AuditLog" audit
      JOIN "ProductCategory" cat ON cat.id = audit."entityId"
      WHERE audit."runId" = ${runId}::uuid
        AND audit."entityKind" = ${"productCategory"}
        AND audit.changes ? ${LAYOUT_KEY}
      ORDER BY cat.id, audit."createdAt" DESC, audit.id DESC`);

    const seen = new Set<ProductCategoryId>();
    const changes = z
      .array(categoryAuditSchema)
      .parse(rows)
      .filter((row) => {
        if (seen.has(row.categoryId)) return false;
        seen.add(row.categoryId);
        return true;
      });

    const categoriesRestored: { id: ProductCategoryShortcode; name: string }[] =
      [];
    const categoriesSkipped: {
      id: ProductCategoryShortcode;
      name: string;
      reason: CatalogUndoCategorySkip;
    }[] = [];
    let productsRestored = 0;
    let productsCleared = 0;

    for (const change of changes) {
      if (change.deletedAt !== null) {
        categoriesSkipped.push({
          id: change.shortcode,
          name: change.name,
          reason: "category_removed",
        });
        continue;
      }
      const currentTables = await loadCategoryTables(tx, change.categoryId);
      if (tableShape(currentTables) !== tableShape(change.to.tables)) {
        categoriesSkipped.push({
          id: change.shortcode,
          name: change.name,
          reason: "tables_changed_since",
        });
        continue;
      }

      const liveProducts = await loadCategoryCatalogInputs(tx, [
        change.categoryId,
      ]);
      const savedByProduct = new Map(
        change.from.entries.map((entry) => [entry.productId, entry]),
      );
      const restoredTableIds = new Set(change.from.tables.map((t) => t.id));
      const nextEntries: (EntryState & { productId: ProductId })[] = [];

      for (const product of liveProducts) {
        const saved = savedByProduct.get(product.id);
        const canRestore =
          saved &&
          saved.inputsHash === product.inputsHash &&
          (saved.tableId === null || restoredTableIds.has(saved.tableId));
        if (canRestore) {
          productsRestored += 1;
          nextEntries.push({
            productId: product.id,
            tableId: saved.tableId,
            cells: saved.cells,
            cellsHash: saved.cellsHash,
            catalogAnswerHash: saved.catalogAnswerHash,
            catalogRunId:
              saved.catalogRunId === runId ? null : saved.catalogRunId,
          });
        } else {
          productsCleared += 1;
          nextEntries.push({
            productId: product.id,
            ...EMPTY_ENTRY,
          });
        }
      }

      categoriesRestored.push({ id: change.shortcode, name: change.name });

      if (!dryRun) {
        const missingFrom = change.from.tables.filter(
          (t) => !currentTables.some((c) => c.id === t.id),
        );
        if (missingFrom.length) {
          await syncTables(tx, change.categoryId, currentTables, [
            ...currentTables,
            ...missingFrom,
          ]);
        }
        await upsertEntries(tx, nextEntries);
        await syncTables(
          tx,
          change.categoryId,
          currentTables,
          change.from.tables,
        );
        await repositoryQueries(tx).execute(sql`
          UPDATE "CatalogTable" SET "runId" = NULL
          WHERE "categoryId" = ${change.categoryId}::uuid AND "runId" = ${runId}::uuid`);
        const savedIds = change.from.entries.map((e) => e.productId);
        await repositoryQueries(tx).execute(sql`
          UPDATE "ProductCatalogEntry" SET "catalogRunId" = NULL
          WHERE "catalogRunId" = ${runId}::uuid
            AND (${savedIds.length ? sql`"productId" = ANY(${uuidArrayParam(savedIds)})` : sql`false`}
              OR "productId" IN (SELECT id FROM "Product" WHERE "categoryId" = ${change.categoryId}::uuid))`);
        await logAuditEntries(tx, actor, [
          {
            entityKind: "productCategory",
            entityId: change.categoryId,
            action: "update",
            changes: {
              undoCatalogLayout: {
                from: currentTables,
                to: change.from.tables,
              },
            },
          },
        ]);
      }
    }

    return {
      categoriesRestored,
      categoriesSkipped,
      productsRestored,
      productsCleared,
    };
  });
}

// ---------------------------------------------------------------------------
// Reads: product.catalog & product.catalogHome
// ---------------------------------------------------------------------------

const catalogProductSchema = productShade.extend({
  id: productId,
  shortcode: productShortcode,
  name: z.string(),
  brandId: vendorId.nullable(),
  brand: z.string().nullable(),
  size: z.string().nullable(),
  color: z.string().nullable(),
  groupKey: z.uuid().nullable(),
  facts: productGroupFacts,
  tableId: z.uuid().nullable(),
  cells: catalogCellsSchema,
});
type CatalogProductRow = z.infer<typeof catalogProductSchema>;

const cmp = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
const slugId = (pos: number, title: string) =>
  `t-${pos}-${title
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 32)}`;

export async function readProductCatalog(
  db: Database,
  categoryId: ProductCategoryId,
  groupingScope?: "category" | "subtree",
): Promise<ProductCatalogOut> {
  if (groupingScope)
    return readProductCatalogGrouping(
      db,
      categoryId,
      groupingScope === "subtree",
    );
  const [catRes, tables, prodRes] = await Promise.all([
    repositoryQueries(db).execute<Record<string, unknown>>(sql`
      SELECT id, shortcode, name, ${effectiveFieldSql("productCategory", "ratingProfile")} AS "ratingProfile"
      FROM "ProductCategory"
      WHERE id = ${categoryId}::uuid AND ${notDeleted("ProductCategory")} LIMIT 1`),
    loadCategoryTables(db, categoryId),
    repositoryQueries(db).execute<Record<string, unknown>>(sql`
      SELECT p.id, p.shortcode, p.name, brand.id AS "brandId", brand.name AS brand,
        p.size, p.color, entry."groupKey", coalesce(entry.facts, '{}'::jsonb) AS facts,
        entry."tableId", ${productShadeSql},
        ${currentCatalogCellsSql} AS cells
      FROM "Product" p
      LEFT JOIN "ProductCatalogEntry" entry ON entry."productId" = p.id
      LEFT JOIN "Vendor" brand ON brand.id = p."brandId" AND ${namesMaker}
      WHERE p."categoryId" = ${categoryId}::uuid AND ${notDeleted("p")}
      ORDER BY p.name, p.id`),
  ]);
  const category = z
    .object({
      id: productCategoryId,
      shortcode: productCategoryShortcode,
      name: z.string(),
      ratingProfile: productRatingProfileKey.nullable(),
    })
    .safeParse(catRes.rows[0]);
  if (!category.success)
    throw createAppError(
      "PRODUCT_CATEGORY_NOT_FOUND",
      "Product category not found",
    );

  const products = z
    .array(catalogProductSchema)
    .parse(prodRes.rows)
    .map((row) => ({ ...row, facts: readProductGroupFacts(row) }));
  if (!products.length)
    return {
      categoryId: category.data.shortcode,
      categoryName: category.data.name,
      productCount: 0,
      tables: [],
    };

  const ids = products.map((p) => p.id);
  const [
    colors,
    covers,
    quantities,
    purchased,
    [familyGroups, lastPaid, unitPricesByFamily],
  ] = await Promise.all([
    loadColorBook(db),
    getProductCoverImageUrlsByProductIds(db, ids),
    loadProductQuantitySummaries(db, ids),
    loadProductPurchased(db, ids),
    loadProductGroupFamilies(db, products).then(async (families) => {
      const groups = [...families.values()];
      const priceIds = new Set(ids);
      for (const members of groups)
        for (const member of members) priceIds.add(member.id);
      const [paid, unitPrices] = await Promise.all([
        loadLatestProductPaidPrices(db, [...priceIds]),
        loadGroupComparisonUnitPrices(db, groups),
      ]);
      return [groups, paid, unitPrices] as const;
    }),
  ]);
  const familyPrices = new Map(
    familyGroups.flatMap((members, groupIndex) => {
      const unitPrices = unitPricesByFamily[groupIndex] ?? new Map();
      const prices = members.map(({ id, shortcode }) => ({
        id,
        lastPaid: lastPaid.get(shortcode),
        unitPrice: unitPrices.get(id),
      }));
      const positions = comparisonPricePositions(prices);
      return prices.map(
        ({ id, unitPrice }) =>
          [
            id,
            {
              lastPricePosition: positions.lastPaid.get(id),
              unitPrice,
              unitPricePosition: positions.unitPrice.get(id),
            },
          ] as const,
      );
    }),
  );

  const profile = ratingProfileFor(category.data.ratingProfile);
  const validTableIds = new Set(tables.map((t) => t.id));
  const byTable = new Map<string, CatalogProductRow[]>();
  const unplaced: CatalogProductRow[] = [];
  for (const p of products) {
    if (p.tableId && validTableIds.has(p.tableId))
      byTable.set(p.tableId, [...(byTable.get(p.tableId) ?? []), p]);
    else unplaced.push(p);
  }

  const buildSection = (
    id: string,
    title: string,
    cols: StoredCatalogTable["columns"],
    rows: CatalogProductRow[],
  ): CatalogTableSectionOut => {
    const specColumns = catalogColumnsWithAttributes(cols, rows, profile)
      .filter((col) => rows.some((r) => catalogCellText(r, col.key)))
      .map((col) => ({
        ...col,
        align: col.kind === "text" ? ("start" as const) : ("end" as const),
      }));
    const colorColumn = specColumns.find(isColorColumn);
    const finishColumn = specColumns.find(isFinishColumn);
    const buckets = new Map<string, CatalogProductRow[]>();
    for (const r of rows) {
      const slot = productGroupSlot(r.brandId, r.groupKey);
      if (slot) buckets.set(slot, [...(buckets.get(slot) ?? []), r]);
    }
    const seen = new Set<string>();
    const units: {
      label: string;
      tie: string;
      group: { id: string; title: string } | null;
      members: CatalogProductRow[];
    }[] = [];
    for (const r of rows) {
      const slot = productGroupSlot(r.brandId, r.groupKey);
      const b = slot ? buckets.get(slot) : undefined;
      if (slot && b && b.length >= 2) {
        if (seen.has(slot)) continue;
        seen.add(slot);
        const members = sortProductGroupMembers(b);
        const label = groupDisplayTitle(members);
        units.push({
          label,
          tie: members[0]!.id,
          group: { id: `group-${members[0]!.shortcode}`, title: label },
          members,
        });
      } else {
        units.push({ label: r.name, tie: r.id, group: null, members: [r] });
      }
    }
    units.sort((a, b) => cmp(a.label, b.label) || a.tie.localeCompare(b.tie));
    const outRows: RawCatalogRow[] = units.flatMap(({ group, members }) =>
      members.map((m) => {
        const paidInfo = lastPaid.get(m.shortcode);
        const color = catalogColor(
          colors,
          m,
          m.color ||
            m.facts.color?.value ||
            (colorColumn ? catalogCellText(m, colorColumn.key) : null),
        );
        const finish =
          (finishColumn && catalogCellText(m, finishColumn.key)) ||
          productFinish({
            name: m.name,
            color: color?.name ?? null,
            filedUnder: [category.data.name, title],
          });
        const specs: Record<
          string,
          { text: string | null; sortValue: number | null }
        > = {};
        for (const col of specColumns) {
          const text =
            col === finishColumn ? finish : catalogCellText(m, col.key);
          specs[col.key] = {
            text,
            sortValue: text ? parseSortableNumber(text, col.kind) : null,
          };
        }
        return {
          id: m.shortcode,
          name: m.name,
          brand: m.brand,
          color,
          finish,
          size: m.size,
          sizeSortValue: sortableScalarValue(m),
          lastPrice: paidInfo?.price ?? null,
          lastPriceDate: paidInfo?.date ?? null,
          ...familyPrices.get(m.id),
          purchased: purchased.get(m.id),
          onHandUnits: quantities.get(m.id)?.onHandUnits ?? null,
          onHandUnitsLabel: quantities.get(m.id)?.onHandUnitsLabel,
          photoUrl: covers.get(m.id) ?? null,
          specs,
          group,
        };
      }),
    );
    return finalizeCatalogTableSection({
      id,
      title,
      specColumns,
      rows: outRows,
    });
  };

  const sections = tables.flatMap((t) => {
    const rows = byTable.get(t.id);
    return rows?.length
      ? [buildSection(slugId(t.position, t.title), t.title, t.columns, rows)]
      : [];
  });
  if (unplaced.length)
    sections.push(buildSection("other", "Other", [], unplaced));
  return {
    categoryId: category.data.shortcode,
    categoryName: category.data.name,
    productCount: products.length,
    tables: sections,
  };
}

const homeCategoryRow = z.object({
  id: productCategoryId,
  shortcode: productCategoryShortcode,
  name: z.string(),
  emoji: z.string().nullable(),
  parentId: productCategoryId.nullable(),
  groupOnly: z.boolean(),
  directProductCount: z.number().int(),
});

export async function readProductCatalogHome(
  db: Database,
): Promise<ProductCatalogHomeOut> {
  const [catRes, tableRes, coverRes] = await Promise.all([
    repositoryQueries(db).execute<Record<string, unknown>>(sql`
      SELECT c.id, c.shortcode, c.name, c.emoji, c."parentId", c."groupOnly",
        coalesce(pc.cnt, 0)::int AS "directProductCount"
      FROM "ProductCategory" c
      LEFT JOIN (
        SELECT p."categoryId", count(*)::int AS cnt FROM "Product" p
        WHERE ${notDeleted("p")} AND p."categoryId" IS NOT NULL GROUP BY p."categoryId"
      ) pc ON pc."categoryId" = c.id
      WHERE ${notDeleted("c")}
      ORDER BY c."sortOrder" ASC, c.name ASC, c.shortcode ASC`),
    repositoryQueries(db).execute<Record<string, unknown>>(sql`
      SELECT ct."categoryId", ct.title
      FROM "CatalogTable" ct
      WHERE EXISTS (
        SELECT 1
        FROM "ProductCatalogEntry" entry
        JOIN "Product" p ON p.id = entry."productId"
        WHERE entry."tableId" = ct.id
          AND p."categoryId" = ct."categoryId"
          AND ${notDeleted("p")}
      )
      ORDER BY ct."categoryId", ct.position, ct.id`),
    repositoryQueries(db).execute<Record<string, unknown>>(sql`
      WITH ranked AS (
        SELECT p."categoryId", p.id AS "productId",
          row_number() OVER (PARTITION BY p."categoryId" ORDER BY p."updatedAt" DESC, p.id ASC) AS rn
        FROM "Product" p
        WHERE ${notDeleted("p")} AND p."categoryId" IS NOT NULL
          AND ${productHasDisplayableImageSql(sql`p.id`)}
      )
      SELECT "categoryId", "productId" FROM ranked WHERE rn <= ${CATALOG_HOME_MAX_COVERS} ORDER BY "categoryId", rn`),
  ]);

  const rows = z.array(homeCategoryRow).parse(catRes.rows);
  const tableRows = z
    .array(z.object({ categoryId: productCategoryId, title: z.string() }))
    .parse(tableRes.rows);
  const picks = z
    .array(z.object({ categoryId: productCategoryId, productId }))
    .parse(coverRes.rows);
  const covers = picks.length
    ? await getProductCoverImageUrlsByProductIds(
        db,
        picks.map((p) => p.productId),
      )
    : new Map<ProductId, string>();

  const titlesByCat = new Map<ProductCategoryId, string[]>();
  for (const { categoryId, title } of tableRows)
    titlesByCat.set(categoryId, [
      ...(titlesByCat.get(categoryId) ?? []),
      title,
    ]);
  const coversByCat = new Map<ProductCategoryId, string[]>();
  for (const { categoryId, productId: pid } of picks) {
    const url = covers.get(pid);
    const list = coversByCat.get(categoryId) ?? [];
    if (url && !list.includes(url)) coversByCat.set(categoryId, [...list, url]);
  }

  const byId = new Map(rows.map((r) => [r.id, r]));
  const byParent = new Map<
    ProductCategoryId | null,
    z.infer<typeof homeCategoryRow>[]
  >();
  for (const r of rows) {
    const parent = r.parentId && byId.has(r.parentId) ? r.parentId : null;
    byParent.set(parent, [...(byParent.get(parent) ?? []), r]);
  }
  type Node = Omit<CatalogHomeCategory, "children"> & { children: Node[] };
  const build = (r: z.infer<typeof homeCategoryRow>, depth: number): Node => {
    const children =
      depth < 2
        ? (byParent.get(r.id) ?? []).map((c) => build(c, depth + 1))
        : [];
    const coverUrls = [...(coversByCat.get(r.id) ?? [])];
    for (const c of children)
      for (const u of c.coverUrls)
        if (
          coverUrls.length < CATALOG_HOME_MAX_COVERS &&
          !coverUrls.includes(u)
        )
          coverUrls.push(u);
    return {
      id: r.shortcode,
      name: r.name,
      emoji: r.emoji,
      parentId: r.parentId ? (byId.get(r.parentId)?.shortcode ?? null) : null,
      groupOnly: r.groupOnly,
      directProductCount: r.directProductCount,
      productCount:
        r.directProductCount + children.reduce((s, c) => s + c.productCount, 0),
      tableTitles: titlesByCat.get(r.id) ?? [],
      coverUrls,
      children,
    };
  };
  return { categories: (byParent.get(null) ?? []).map((r) => build(r, 0)) };
}
