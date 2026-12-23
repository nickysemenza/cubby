/**
 * Catalog tables persistence, undo, and bulk reads.
 * `CatalogTable` and `ProductCatalogEntry`'s table/cells columns are rebuildable
 * projections; writes hold the money lock (`groupWrite`) with no model call inside.
 */
import {
  catalogCellsSchema,
  catalogTableColumnSchema,
  type CatalogCells,
  type CatalogHomeCategory,
  type CatalogLayoutUndoSkip,
  type CatalogRowOut,
  type CatalogTableSectionOut,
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
  type ProductId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { productGroupFacts } from "@cubby/schemas/product-group";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { getProductCoverImageUrlsByProductIds } from "~/domains/product/server/repo/crud";
import { loadProductPaidPrices } from "~/domains/product/server/repo/pricing";
import { loadProductQuantitySummaries } from "~/domains/product/server/repo/quantity-ledger";
import type { Database } from "~/server/db";
import { namesMakerSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import { canonicalJson } from "~/server/lib/canonical-json";

import {
  groupDisplayTitle,
  productGroupSlot,
  type PlannedCatalogTable,
  type VerifiedCatalogPlacement,
} from "./catalog-tables-plan";
import {
  parseSortableNumber,
  sortableScalarValue,
  sortProductGroupMembers,
  verifiedColumns,
} from "./product-group-facts";
import { groupWrite, inputsHashSql } from "./product-groups";

const productCategoryId = entityIdSchema("productCategory");
const namesMaker = namesMakerSql("brand");
const LAYOUT_KEY = "catalogLayout";
const ENTRY_KEY = "catalogEntry";

const storedTableSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  columns: z.array(catalogTableColumnSchema),
  position: z.number().int(),
  runId: runEntityId.nullable(),
});
export type StoredCatalogTable = z.infer<typeof storedTableSchema>;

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

/** True once any catalog backfill Run has been applied and not undone. */
export async function automaticCatalogPlacementOpen(db: RepositoryQueryInput) {
  const { rows } = await repositoryQueries(db).execute<Record<string, unknown>>(
    sql`SELECT 1 FROM "CatalogTable" WHERE "runId" IS NOT NULL
        UNION ALL SELECT 1 FROM "ProductCatalogEntry" WHERE "catalogRunId" IS NOT NULL
        LIMIT 1`,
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
  canonicalJson(now.catalogEntry ?? EMPTY_ENTRY) ===
    canonicalJson(before.catalogEntry ?? EMPTY_ENTRY);

export const catalogPlacementChanges = (
  row: CatalogInput,
  tableId: string | null,
  cells: CatalogCells,
) =>
  (row.catalogEntry?.tableId ?? null) !== tableId ||
  canonicalJson(row.catalogEntry?.cells ?? {}) !== canonicalJson(cells);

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
  actor: ActorContext,
  runId: RunId | null,
  placements: readonly (VerifiedCatalogPlacement<CatalogInput> & {
    cellsHash?: string;
  })[],
): Promise<number> {
  const next = placements.map((p) => {
    const changed = catalogPlacementChanges(p.row, p.tableId, p.cells);
    return {
      row: p.row,
      changed,
      entry: {
        tableId: p.tableId,
        cells: p.cells,
        cellsHash: p.cellsHash ?? p.row.inputsHash,
        catalogAnswerHash: p.answerHash,
        catalogRunId:
          (changed && runId) || (p.row.catalogEntry?.catalogRunId ?? null),
      },
    };
  });
  await upsertEntries(
    tx,
    next.map(({ row, entry }) => ({ productId: row.id, ...entry })),
  );
  const changed = next.filter((n) => n.changed);
  if (changed.length) {
    await logAuditEntries(
      tx,
      runId ? { ...actor, runId } : actor,
      changed.map(({ row, entry }) => ({
        entityKind: "product",
        entityId: row.id,
        action: "update",
        changes: {
          [ENTRY_KEY]: { from: row.catalogEntry ?? EMPTY_ENTRY, to: entry },
        },
      })),
    );
  }
  return changed.length;
}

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
  if (canonicalJson([...beforeTables]) !== canonicalJson(afterTables)) {
    await syncTables(tx, categoryId, beforeTables, afterTables);
    await logAuditEntries(tx, runId ? { ...actor, runId } : actor, [
      {
        entityKind: "productCategory",
        entityId: categoryId,
        action: "update",
        changes: { [LAYOUT_KEY]: { from: beforeTables, to: afterTables } },
      },
    ]);
  }
  return writeCatalogEntries(tx, actor, runId, placements);
}

const layoutAuditSchema = z.object({
  categoryId: productCategoryId,
  from: z.array(storedTableSchema),
  to: z.array(storedTableSchema),
});
const entryAuditSchema = z.object({
  productId,
  name: z.string(),
  shortcode: productShortcode,
  from: entryStateSchema,
  to: entryStateSchema,
});

const stillStatesCells = (row: CatalogInput, cells: CatalogCells) => {
  const keys = Object.keys(cells);
  if (!keys.length) return true;
  const restated = verifiedColumns(
    row,
    keys,
    Object.fromEntries(keys.map((k) => [k, cells[k]!.value])),
  );
  return keys.every((k) => restated[k]?.value === cells[k]!.value);
};

/** Reverse one `layoutCatalog` Run, skipping rows or layouts changed since. */
export async function undoCatalogLayoutRun(
  db: Database,
  actor: ActorContext,
  runId: RunId,
  dryRun: boolean,
): Promise<{
  tablesRestored: number;
  restored: Pick<CatalogInput, "shortcode" | "name">[];
  skipped: (Pick<CatalogInput, "shortcode" | "name"> & {
    reason: CatalogLayoutUndoSkip;
  })[];
}> {
  return groupWrite(db, async (tx) => {
    const [{ rows: layoutRows }, { rows: entryRows }] = await Promise.all([
      repositoryQueries(tx).execute<Record<string, unknown>>(sql`
        SELECT audit."entityId" AS "categoryId",
          audit.changes->${LAYOUT_KEY}->'from' AS "from", audit.changes->${LAYOUT_KEY}->'to' AS "to"
        FROM "AuditLog" audit
        WHERE audit."runId" = ${runId}::uuid AND audit."entityKind" = ${"productCategory"}
          AND audit.changes ? ${LAYOUT_KEY}
        ORDER BY audit."createdAt" DESC, audit.id DESC`),
      repositoryQueries(tx).execute<Record<string, unknown>>(sql`
        SELECT p.id AS "productId", p.name, p.shortcode,
          audit.changes->${ENTRY_KEY}->'from' AS "from", audit.changes->${ENTRY_KEY}->'to' AS "to"
        FROM "AuditLog" audit JOIN "Product" p ON p.id = audit."entityId"
        WHERE audit."runId" = ${runId}::uuid AND audit."entityKind" = ${"product"}
          AND audit.changes->${ENTRY_KEY}->'to'->>'catalogRunId' = ${runId}
        ORDER BY p.id`),
    ]);
    const layoutChanges = z.array(layoutAuditSchema).parse(layoutRows);
    const written = z.array(entryAuditSchema).parse(entryRows);
    if (!layoutChanges.length && !written.length)
      return { tablesRestored: 0, restored: [], skipped: [] };

    const ids = written.map((c) => c.productId);
    const live = new Map(
      (ids.length
        ? await loadInputsWhere(tx, sql`p.id = ANY(${uuidArrayParam(ids)})`)
        : []
      ).map((r) => [r.id, r]),
    );
    const layouts = new Map<
      ProductCategoryId,
      {
        from: StoredCatalogTable[];
        to: StoredCatalogTable[];
        current: StoredCatalogTable[];
        unchanged: boolean;
      }
    >();
    const validTables = new Set<string>();
    for (const c of layoutChanges) {
      if (layouts.has(c.categoryId)) continue;
      const current = await loadCategoryTables(tx, c.categoryId);
      const unchanged = canonicalJson(current) === canonicalJson(c.to);
      layouts.set(c.categoryId, { ...c, current, unchanged });
      for (const t of current) validTables.add(t.id);
      if (unchanged) for (const t of c.from) validTables.add(t.id);
    }
    const fromTableIds = [
      ...new Set(written.flatMap((c) => c.from.tableId ?? [])),
    ];
    if (fromTableIds.length) {
      const { rows } = await repositoryQueries(tx).execute<
        Record<string, unknown>
      >(
        sql`SELECT id FROM "CatalogTable" WHERE id = ANY(${uuidArrayParam(fromTableIds)})`,
      );
      for (const r of rows) validTables.add(String(r.id));
    }

    const skipped: (Pick<CatalogInput, "shortcode" | "name"> & {
      reason: CatalogLayoutUndoSkip;
    })[] = [];
    const restorable: {
      productId: ProductId;
      shortcode: CatalogInput["shortcode"];
      name: string;
      entry: EntryState;
      to: EntryState;
    }[] = [];
    for (const c of written) {
      const row = live.get(c.productId);
      const reason: CatalogLayoutUndoSkip | null = !row
        ? "product_removed"
        : row.inputsHash !== c.to.cellsHash ||
            canonicalJson(row.catalogEntry ?? EMPTY_ENTRY) !==
              canonicalJson(c.to)
          ? "changed_since"
          : !stillStatesCells(row, c.from.cells)
            ? "cells_changed"
            : c.from.tableId && !validTables.has(c.from.tableId)
              ? "table_changed"
              : null;
      if (reason)
        skipped.push({ shortcode: c.shortcode, name: c.name, reason });
      else
        restorable.push({
          productId: c.productId,
          shortcode: c.shortcode,
          name: c.name,
          entry: { ...c.from, cellsHash: c.to.cellsHash },
          to: c.to,
        });
    }

    const restoringIds = new Set(restorable.map((r) => r.productId));
    const tablePlans: {
      categoryId: ProductCategoryId;
      before: StoredCatalogTable[];
      after: StoredCatalogTable[];
      restoredCount: number;
    }[] = [];
    for (const [categoryId, info] of layouts) {
      if (!info.unchanged) continue;
      const fromIds = new Set(info.from.map((t) => t.id));
      const dropIds = info.to
        .filter((t) => !fromIds.has(t.id))
        .map((t) => t.id);
      const retained = new Set<string>();
      if (dropIds.length) {
        const { rows } = await repositoryQueries(tx).execute<
          Record<string, unknown>
        >(
          sql`SELECT "productId", "tableId" FROM "ProductCatalogEntry" WHERE "tableId" = ANY(${uuidArrayParam(dropIds)})`,
        );
        for (const h of rows)
          if (!restoringIds.has(productId.parse(h.productId)))
            retained.add(String(h.tableId));
      }
      const after = [
        ...info.from,
        ...info.current
          .filter((t) => retained.has(t.id))
          .map((t, i) => ({
            ...t,
            runId: null,
            position: info.from.length + i,
          })),
      ];
      const restoredCount =
        info.from.filter(
          (t) =>
            canonicalJson(info.current.find((c) => c.id === t.id) ?? null) !==
            canonicalJson(t),
        ).length + dropIds.filter((id) => !retained.has(id)).length;
      if (restoredCount)
        tablePlans.push({
          categoryId,
          before: info.current,
          after,
          restoredCount,
        });
    }

    if (!dryRun) {
      for (const p of tablePlans) {
        const missing = p.after.filter(
          (t) => !p.before.some((b) => b.id === t.id),
        );
        if (missing.length)
          await syncTables(tx, p.categoryId, p.before, [
            ...p.before,
            ...missing,
          ]);
      }
      await upsertEntries(
        tx,
        restorable.map(({ productId, entry }) => ({ productId, ...entry })),
      );
      for (const p of tablePlans) {
        await syncTables(tx, p.categoryId, p.before, p.after);
        await logAuditEntries(tx, actor, [
          {
            entityKind: "productCategory",
            entityId: p.categoryId,
            action: "update",
            changes: { undoCatalogLayout: { from: p.before, to: p.after } },
          },
        ]);
      }
      await repositoryQueries(tx).execute(
        sql`UPDATE "ProductCatalogEntry" SET "catalogRunId" = NULL WHERE "catalogRunId" = ${runId}::uuid`,
      );
      await repositoryQueries(tx).execute(
        sql`UPDATE "CatalogTable" SET "runId" = NULL WHERE "runId" = ${runId}::uuid`,
      );
      if (restorable.length) {
        await logAuditEntries(
          tx,
          actor,
          restorable.map(({ productId, entry, to }) => ({
            entityKind: "product",
            entityId: productId,
            action: "update",
            changes: { undoCatalogEntry: { from: to, to: entry } },
          })),
        );
      }
    }
    return {
      tablesRestored: tablePlans.reduce((sum, p) => sum + p.restoredCount, 0),
      restored: restorable.map(({ shortcode, name }) => ({ shortcode, name })),
      skipped,
    };
  });
}

// ---------------------------------------------------------------------------
// Reads: product.catalog & product.catalogHome
// ---------------------------------------------------------------------------

const catalogProductSchema = z.object({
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
): Promise<ProductCatalogOut> {
  const [catRes, tables, prodRes] = await Promise.all([
    repositoryQueries(db).execute<Record<string, unknown>>(sql`
      SELECT id, shortcode, name FROM "ProductCategory"
      WHERE id = ${categoryId}::uuid AND ${notDeleted("ProductCategory")} LIMIT 1`),
    loadCategoryTables(db, categoryId),
    repositoryQueries(db).execute<Record<string, unknown>>(sql`
      SELECT p.id, p.shortcode, p.name, brand.id AS "brandId", brand.name AS brand,
        p.size, p.color, entry."groupKey", coalesce(entry.facts, '{}'::jsonb) AS facts,
        entry."tableId", coalesce(entry.cells, '{}'::jsonb) AS cells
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
    })
    .safeParse(catRes.rows[0]);
  if (!category.success)
    throw createAppError(
      "PRODUCT_CATEGORY_NOT_FOUND",
      "Product category not found",
    );

  const products = z.array(catalogProductSchema).parse(prodRes.rows);
  if (!products.length)
    return {
      categoryId: category.data.shortcode,
      categoryName: category.data.name,
      productCount: 0,
      tables: [],
    };

  const ids = products.map((p) => p.id);
  const [covers, quantities, paid] = await Promise.all([
    getProductCoverImageUrlsByProductIds(db, ids),
    loadProductQuantitySummaries(db, ids),
    loadProductPaidPrices(db, ids),
  ]);
  const lastPaid = new Map<string, { price: number; date: string }>();
  for (const { productId: code, date, costMinor, quantity } of paid) {
    if (costMinor > 0 && !lastPaid.has(code))
      lastPaid.set(code, { price: costMinor / 100 / quantity, date });
  }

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
    const specColumns = cols
      .filter((col) =>
        rows.some((r) => Boolean(r.cells[col.key]?.value?.trim())),
      )
      .map((col) => ({
        ...col,
        align: col.kind === "text" ? ("start" as const) : ("end" as const),
      }));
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
    const outRows: CatalogRowOut[] = units.flatMap(({ group, members }) =>
      members.map((m) => {
        const paidInfo = lastPaid.get(m.shortcode);
        const specs: CatalogRowOut["specs"] = {};
        for (const col of specColumns) {
          const text = m.cells[col.key]?.value?.trim() || null;
          specs[col.key] = {
            text,
            sortValue: text ? parseSortableNumber(text, col.kind) : null,
          };
        }
        return {
          id: m.shortcode,
          name: m.name,
          brand: m.brand,
          size: m.size,
          sizeSortValue: sortableScalarValue(m),
          lastPrice: paidInfo?.price ?? null,
          lastPriceDate: paidInfo?.date ?? null,
          onHandUnits: quantities.get(m.id)?.onHandUnits ?? null,
          photoUrl: covers.get(m.id) ?? null,
          specs,
          group,
        };
      }),
    );
    return { id, title, specColumns, rows: outRows };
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
      SELECT "categoryId", title FROM "CatalogTable" ORDER BY "categoryId", position, id`),
    repositoryQueries(db).execute<Record<string, unknown>>(sql`
      WITH ranked AS (
        SELECT p."categoryId", p.id AS "productId",
          row_number() OVER (PARTITION BY p."categoryId" ORDER BY p."updatedAt" DESC, p.id ASC) AS rn
        FROM "Product" p
        WHERE ${notDeleted("p")} AND p."categoryId" IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM "EntityAttachment" ea
            JOIN "Image" i ON i.id = ea."imageId" AND ${notDeleted("i")}
            WHERE ea."entityId" = p.id AND ea."entityKind" = ${"product"} AND ${notDeleted("ea")})
      )
      SELECT "categoryId", "productId" FROM ranked WHERE rn <= 4 ORDER BY "categoryId", rn`),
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
    if (url && list.length < 4 && !list.includes(url))
      coversByCat.set(categoryId, [...list, url]);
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
        if (coverUrls.length < 4 && !coverUrls.includes(u)) coverUrls.push(u);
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
