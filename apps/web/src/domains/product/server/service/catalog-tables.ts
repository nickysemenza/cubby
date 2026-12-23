/**
 * Orchestrating catalog table layout & row placement (backfill + upkeep).
 * Model calls run outside the money lock; inputs & tables are re-checked under it.
 */
import type {
  CatalogCells,
  CatalogTableColumn,
} from "@cubby/schemas/catalog-table";
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import type {
  ProductCategoryId,
  ProductCategoryShortcode,
  ProductId,
  RunId,
} from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";

import {
  automaticCatalogPlacementOpen,
  catalogPlacementChanges,
  catalogUnmoved,
  findGroupSiblingTableId,
  loadCatalogInput,
  loadCategoryCatalogInputs,
  loadCategoryTables,
  writeCatalogEntries,
  writeCategoryCatalog,
  type CatalogInput,
} from "~/domains/product/server/repo/catalog-tables";
import {
  batchCategoryProducts,
  enforceGroupTableCohesion,
  mergeCatalogLayout,
  sampleForLayout,
  type PlannedCatalogTable,
  type RawCatalogPlacement,
  type VerifiedCatalogPlacement,
} from "~/domains/product/server/repo/catalog-tables-plan";
import { verifiedColumns } from "~/domains/product/server/repo/product-group-facts";
import { groupWrite } from "~/domains/product/server/repo/product-groups";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import {
  modelAskSpecFor,
  structuredModelInput,
} from "~/server/ai/model-ask-spec";
import { retainModelMedia } from "~/server/ai/model-media";
import {
  CATALOG_LAYOUT_FEATURE,
  CATALOG_ROWS_FEATURE,
  type AiStructuredFeature,
} from "~/server/ai/policy/features";
import type {
  CatalogLayoutOutput,
  CatalogPromptProduct,
  CatalogPromptTable,
  CatalogRowsOutput,
} from "~/server/ai/policy/prompts/catalog-tables";
import {
  answerInputHashOf,
  buildAnswerEnvelope,
} from "~/server/ai/repo/model-answer";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { Database } from "~/server/db";
import { canonicalJson } from "~/server/lib/canonical-json";

const MODEL_CONCURRENCY = 2;
const ASK_FOR_MS = 45_000;

export type CatalogTablePorts = {
  layout(
    db: Database,
    categoryName: string,
    products: readonly CatalogPromptProduct[],
    existingTables: readonly CatalogPromptTable[],
    runId: RunId | null,
  ): Promise<{ layout: CatalogLayoutOutput; answerHash: string }>;
  rows(
    db: Database,
    categoryName: string,
    tables: readonly CatalogPromptTable[],
    products: readonly CatalogPromptProduct[],
    runId: RunId | null,
  ): Promise<{ rows: CatalogRowsOutput; answerHash: string }>;
};

const toProduct = ({
  name,
  brand,
  size,
  color,
}: CatalogInput): CatalogPromptProduct => ({ name, brand, size, color });
const toTable = ({
  title,
  columns,
}: {
  title: string;
  columns: readonly CatalogTableColumn[];
}): CatalogPromptTable => ({ title, columns });

const structuredHash = async <T>(
  feature: AiStructuredFeature<T>,
  request: ReturnType<typeof CATALOG_LAYOUT_FEATURE.request>,
) =>
  answerInputHashOf(
    buildAnswerEnvelope(
      modelAskSpecFor(feature),
      await retainModelMedia(structuredModelInput(feature, request)),
    ),
  );

export const catalogTablePorts: CatalogTablePorts = {
  layout: async (db, categoryName, products, existingTables, runId) => {
    const req = CATALOG_LAYOUT_FEATURE.request(
      categoryName,
      products,
      existingTables,
    );
    return {
      layout: await runStructuredFeature(CATALOG_LAYOUT_FEATURE, req, {
        db,
        operation: "catalogLayout",
        ...(runId && { runId }),
      }),
      answerHash: await structuredHash(CATALOG_LAYOUT_FEATURE, req),
    };
  },
  rows: async (db, categoryName, tables, products, runId) => {
    const req = CATALOG_ROWS_FEATURE.request(categoryName, tables, products);
    return {
      rows: await runStructuredFeature(CATALOG_ROWS_FEATURE, req, {
        db,
        operation: "catalogRows",
        ...(runId && { runId }),
      }),
      answerHash: await structuredHash(CATALOG_ROWS_FEATURE, req),
    };
  },
};

function decodeBatch(
  batch: readonly CatalogInput[],
  tables: readonly PlannedCatalogTable[],
  output: CatalogRowsOutput,
  answerHash: string,
): RawCatalogPlacement<CatalogInput>[] {
  const byItem = new Map<number, CatalogRowsOutput["rows"][number]>();
  for (const r of output.rows) if (!byItem.has(r.item)) byItem.set(r.item, r);
  return batch.map((row, i) => {
    const ans = byItem.get(i + 1);
    const proposedCells: Record<string, string | null> = {};
    for (const c of ans?.cells ?? []) proposedCells[c.key] = c.value;
    return {
      row,
      tableId: ans?.table != null ? (tables[ans.table - 1]?.id ?? null) : null,
      proposedCells,
      answerHash,
    };
  });
}

/** Place one new, renamed or recategorized Product into its category's existing layout. */
export async function placeCatalogProduct(
  db: Database,
  id: ProductId,
  ports: CatalogTablePorts = catalogTablePorts,
): Promise<boolean> {
  if (!(await automaticCatalogPlacementOpen(db))) return false;
  const row = await loadCatalogInput(db, id);
  if (!row) return false;
  const tables = row.categoryId
    ? await loadCategoryTables(db, row.categoryId)
    : [];

  if (!row.categoryId || !tables.length) {
    if (!row.catalogEntry?.tableId) return false;
    return groupWrite(db, async (tx) => {
      if (!(await automaticCatalogPlacementOpen(tx))) return false;
      const own = await loadCatalogInput(tx, id);
      if (!own || !catalogUnmoved(row, own)) return false;
      if (
        own.categoryId &&
        (await loadCategoryTables(tx, own.categoryId)).length
      )
        return false;
      return (
        (await writeCatalogEntries(tx, systemActor(), null, [
          {
            row: own,
            tableId: null,
            cells: {},
            answerHash: null,
            cellsHash: "",
          },
        ])) > 0
      );
    });
  }

  const validTable =
    row.catalogEntry?.tableId == null ||
    tables.some((t) => t.id === row.catalogEntry?.tableId);
  if (row.catalogEntry?.cellsHash === row.inputsHash && validTable)
    return false;

  const pinnedId = await findGroupSiblingTableId(db, row);
  const pinned = pinnedId ? tables.find((t) => t.id === pinnedId) : undefined;
  const askTables = pinned ? [pinned] : tables;
  const { rows: output, answerHash } = await ports.rows(
    db,
    row.categoryName ?? "",
    askTables.map(toTable),
    [toProduct(row)],
    null,
  );
  const decoded = decodeBatch([row], askTables, output, answerHash)[0]!;

  return groupWrite(db, async (tx) => {
    if (!(await automaticCatalogPlacementOpen(tx))) return false;
    const own = await loadCatalogInput(tx, id);
    if (!own || !catalogUnmoved(row, own) || !own.categoryId) return false;
    const freshById = new Map(
      (await loadCategoryTables(tx, own.categoryId)).map((t) => [t.id, t]),
    );
    const finalId = (await findGroupSiblingTableId(tx, own)) ?? decoded.tableId;
    if (finalId && !freshById.has(finalId)) return false;
    const chosen = finalId ? freshById.get(finalId) : undefined;
    const cells: CatalogCells = chosen
      ? verifiedColumns(
          own,
          chosen.columns.map((c) => c.key),
          decoded.proposedCells,
        )
      : {};
    return (
      (await writeCatalogEntries(tx, systemActor(), null, [
        {
          row: own,
          tableId: chosen?.id ?? null,
          cells,
          answerHash: decoded.answerHash,
        },
      ])) > 0
    );
  });
}

function summarizeCategory(
  id: ProductCategoryShortcode,
  name: string,
  tables: readonly PlannedCatalogTable[],
  placements: readonly VerifiedCatalogPlacement<CatalogInput>[],
  sample: boolean,
) {
  const byTable = new Map<string, VerifiedCatalogPlacement<CatalogInput>[]>();
  let unplaced = 0;
  for (const p of placements) {
    if (p.tableId)
      byTable.set(p.tableId, [...(byTable.get(p.tableId) ?? []), p]);
    else unplaced += 1;
  }
  let filledCells = 0;
  let emptyCells = 0;
  const tableReports = tables.map((t) => {
    const rows = byTable.get(t.id) ?? [];
    let filled = 0;
    let empty = 0;
    for (const r of rows)
      for (const col of t.columns)
        if (r.cells[col.key]?.value) filled += 1;
        else empty += 1;
    filledCells += filled;
    emptyCells += empty;
    return {
      title: t.title,
      columns: t.columns,
      rowCount: rows.length,
      filledCells: filled,
      emptyCells: empty,
    };
  });
  const titles = new Map(tables.map((t) => [t.id, t.title]));
  return {
    id,
    name,
    tables: tableReports,
    placed: placements.length - unplaced,
    unplaced,
    filledCells,
    emptyCells,
    ...(sample && {
      sampleRows: placements.slice(0, 12).map((p) => ({
        id: p.row.shortcode,
        name: p.row.name,
        table: p.tableId ? (titles.get(p.tableId) ?? null) : null,
        cells: p.cells,
      })),
    }),
  };
}

/** Lay out one page of whole ProductCategories within `askBudgetMs` (~45 s). */
export async function layoutCatalogCategories(
  db: Database,
  actor: ActorContext,
  input: {
    dryRun: boolean;
    batchSize: number;
    categoryIds?: readonly ProductCategoryId[];
    afterCategoryId?: ProductCategoryId;
    relayout?: boolean;
  },
  ports: CatalogTablePorts = catalogTablePorts,
  askBudgetMs = ASK_FOR_MS,
) {
  const relayout = input.relayout ?? false;
  const byCat = new Map<
    ProductCategoryId,
    {
      categoryId: ProductCategoryId;
      shortcode: ProductCategoryShortcode;
      name: string;
      rows: CatalogInput[];
    }
  >();
  for (const row of await loadCategoryCatalogInputs(db, input.categoryIds)) {
    if (!row.categoryId || !row.categoryShortcode || !row.categoryName)
      continue;
    const g = byCat.get(row.categoryId);
    if (g) g.rows.push(row);
    else
      byCat.set(row.categoryId, {
        categoryId: row.categoryId,
        shortcode: row.categoryShortcode,
        name: row.categoryName,
        rows: [row],
      });
  }
  const work = [...byCat.values()]
    .filter(
      (c) => !input.afterCategoryId || c.categoryId > input.afterCategoryId,
    )
    .sort((a, b) => (a.categoryId < b.categoryId ? -1 : 1));

  let scanned = 0;
  let taken = 0;
  for (const { rows } of work) {
    if (taken && scanned + rows.length > input.batchSize) break;
    scanned += rows.length;
    taken += 1;
  }
  const page = work.slice(0, taken);
  const rest = work.slice(taken);
  const runId =
    input.dryRun || !page.length
      ? null
      : await ensureRun(
          db,
          { ...actor, runId: null },
          {
            purpose: "maintenance",
            execution: false,
            ...(actor.runId && { parentRunId: actor.runId }),
            notes:
              "Lay out catalog tables and spec cells for ProductCategories",
          },
        );

  const categories: ReturnType<typeof summarizeCategory>[] = [];
  const failures: {
    categoryId: ProductCategoryShortcode;
    productIds: CatalogInput["shortcode"][];
    message: string;
  }[] = [];
  let changed = 0;
  const deadline = Date.now() + askBudgetMs;

  for (const cat of page) {
    const existing = await loadCategoryTables(db, cat.categoryId);
    let planned: PlannedCatalogTable[];
    try {
      if (Date.now() > deadline)
        throw new Error("This call ran out of time to ask. Run it again.");
      const { layout } = await ports.layout(
        db,
        cat.name,
        sampleForLayout(cat.rows).map(toProduct),
        relayout ? [] : existing.map(toTable),
        runId,
      );
      planned = mergeCatalogLayout(existing, layout.tables, relayout, cat.name);
    } catch (error) {
      failures.push({
        categoryId: cat.shortcode,
        productIds: cat.rows.map((r) => r.shortcode),
        message: getErrorMessage(error),
      });
      continue;
    }

    const raw: RawCatalogPlacement<CatalogInput>[] = [];
    const failedBefore = failures.length;
    await mapConcurrently(
      batchCategoryProducts(cat.rows),
      MODEL_CONCURRENCY,
      async (batch) => {
        try {
          if (Date.now() > deadline)
            throw new Error("This call ran out of time to ask. Run it again.");
          const { rows: output, answerHash } = await ports.rows(
            db,
            cat.name,
            planned.map(toTable),
            batch.map(toProduct),
            runId,
          );
          raw.push(...decodeBatch(batch, planned, output, answerHash));
        } catch (error) {
          failures.push({
            categoryId: cat.shortcode,
            productIds: batch.map((r) => r.shortcode),
            message: getErrorMessage(error),
          });
        }
      },
    );

    // A category is written whole or not at all: a replaced table would drop
    // the unread Products out of it with nothing for undo to restore. The
    // answers already read are stored, so asking again only asks the rest.
    if (failures.length > failedBefore) continue;

    const verified = enforceGroupTableCohesion(raw, planned);
    let applied = verified;
    if (input.dryRun) {
      changed += verified.filter((p) =>
        catalogPlacementChanges(p.row, p.tableId, p.cells),
      ).length;
    } else {
      try {
        const res = await groupWrite(db, async (tx) => {
          const freshTables = await loadCategoryTables(tx, cat.categoryId);
          if (canonicalJson(freshTables) !== canonicalJson(existing)) {
            throw new Error(
              "Category tables changed while the layout was being read. Run it again.",
            );
          }
          const freshRows = new Map(
            (await loadCategoryCatalogInputs(tx, [cat.categoryId])).map((r) => [
              r.id,
              r,
            ]),
          );
          const usable = verified.filter((p) =>
            catalogUnmoved(p.row, freshRows.get(p.row.id)),
          );
          const moved = verified
            .filter((p) => !catalogUnmoved(p.row, freshRows.get(p.row.id)))
            .map((p) => p.row);
          const count = await writeCategoryCatalog(
            tx,
            actor,
            runId,
            cat.categoryId,
            freshTables,
            planned,
            usable,
          );
          return { usable, moved, count };
        });
        applied = res.usable;
        changed += res.count;
        if (res.moved.length) {
          failures.push({
            categoryId: cat.shortcode,
            productIds: res.moved.map((r) => r.shortcode),
            message:
              "A Product changed while its batch was being read. Run it again.",
          });
        }
      } catch (error) {
        failures.push({
          categoryId: cat.shortcode,
          productIds: cat.rows.map((r) => r.shortcode),
          message: getErrorMessage(error),
        });
        continue;
      }
    }
    categories.push(
      summarizeCategory(
        cat.shortcode,
        cat.name,
        planned,
        applied,
        input.dryRun,
      ),
    );
  }

  return {
    runId,
    scanned,
    changed,
    categories,
    failures,
    remaining: rest.reduce((s, item) => s + item.rows.length, 0),
    nextAfterCategoryId: rest.length ? (page.at(-1)?.categoryId ?? null) : null,
  };
}
