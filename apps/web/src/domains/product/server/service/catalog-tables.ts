/**
 * Orchestrating catalog table layout & row placement (backfill + upkeep).
 * Model calls run outside the money lock; categories write whole-or-nothing
 * after re-checking tables and every Product under the lock.
 */
import type {
  CatalogCells,
  CatalogTableColumn,
} from "@cubby/schemas/catalog-table";
import type { ActorContext } from "@cubby/schemas/context";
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
const MAX_ROW_ASKS = 3;
const ASK_FOR_MS = 45_000;
const BUDGET_MESSAGE = "This call ran out of time to ask. Run it again.";

class AskBudgetError extends Error {
  constructor() {
    super(BUDGET_MESSAGE);
  }
}

export type CatalogTablePorts = {
  layout(
    db: Database,
    categoryName: string,
    products: readonly CatalogPromptProduct[],
    existingTables: readonly CatalogPromptTable[],
    runId: RunId | null,
    options?: { force?: boolean },
  ): Promise<{ layout: CatalogLayoutOutput; answerHash: string }>;
  rows(
    db: Database,
    categoryName: string,
    tables: readonly CatalogPromptTable[],
    products: readonly CatalogPromptProduct[],
    runId: RunId | null,
    options?: { force?: boolean },
  ): Promise<{ rows: CatalogRowsOutput; answerHash: string }>;
};

const toProduct = ({
  name,
  brand,
  size,
  color,
}: CatalogInput): CatalogPromptProduct => ({
  name,
  brand,
  size,
  color,
});
const toTable = ({
  title,
  columns,
}: {
  title: string;
  columns: readonly CatalogTableColumn[];
}): CatalogPromptTable => ({ title, columns });

export const structuredAnswerInputHash = async <T>(
  feature: AiStructuredFeature<T>,
  request: Parameters<typeof structuredModelInput>[1],
) =>
  answerInputHashOf(
    buildAnswerEnvelope(
      modelAskSpecFor(feature),
      await retainModelMedia(structuredModelInput(feature, request)),
    ),
  );

export const catalogTablePorts: CatalogTablePorts = {
  layout: async (
    db,
    categoryName,
    products,
    existingTables,
    runId,
    options,
  ) => {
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
        ...(options?.force && { force: true }),
      }),
      answerHash: await structuredAnswerInputHash(CATALOG_LAYOUT_FEATURE, req),
    };
  },
  rows: async (db, categoryName, tables, products, runId, options) => {
    const req = CATALOG_ROWS_FEATURE.request(categoryName, tables, products);
    return {
      rows: await runStructuredFeature(CATALOG_ROWS_FEATURE, req, {
        db,
        operation: "catalogRows",
        ...(runId && { runId }),
        ...(options?.force && { force: true }),
      }),
      answerHash: await structuredAnswerInputHash(CATALOG_ROWS_FEATURE, req),
    };
  },
};

function splitValidRows(
  batch: readonly CatalogInput[],
  tables: readonly PlannedCatalogTable[],
  output: CatalogRowsOutput,
  answerHash: string,
) {
  const counts = new Map<number, number>();
  const byItem = new Map<number, CatalogRowsOutput["rows"][number]>();
  for (const r of output.rows) {
    counts.set(r.item, (counts.get(r.item) ?? 0) + 1);
    byItem.set(r.item, r);
  }
  const good: RawCatalogPlacement<CatalogInput>[] = [];
  const bad: CatalogInput[] = [];
  batch.forEach((row, index) => {
    const item = index + 1;
    const ans = byItem.get(item);
    const validTable =
      ans != null &&
      (ans.table === null ||
        (Number.isInteger(ans.table) &&
          ans.table >= 1 &&
          ans.table <= tables.length));
    if (counts.get(item) === 1 && validTable) {
      const proposedCells: Record<string, string | null> = {};
      for (const c of ans.cells) proposedCells[c.key] = c.value;
      good.push({
        row,
        tableId: ans.table === null ? null : tables[ans.table - 1]!.id,
        proposedCells,
        answerHash,
      });
    } else {
      bad.push(row);
    }
  });
  return { good, bad };
}

/**
 * Ask for one batch until every item appears once with a valid table (or null).
 * Only the bad items are asked again. A repeat of the identical question is
 * forced, so a stored bad Answer is replaced; a smaller one may reuse its Answer.
 */
async function askValidatedBatch(
  db: Database,
  categoryName: string,
  tables: readonly PlannedCatalogTable[],
  batch: readonly CatalogInput[],
  runId: RunId | null,
  ports: CatalogTablePorts,
  deadline = Number.POSITIVE_INFINITY,
): Promise<RawCatalogPlacement<CatalogInput>[]> {
  const placed: RawCatalogPlacement<CatalogInput>[] = [];
  let pending = batch;
  let force = false;
  for (let attempt = 0; attempt < MAX_ROW_ASKS; attempt += 1) {
    if (Date.now() > deadline) throw new AskBudgetError();
    const { rows, answerHash } = await ports.rows(
      db,
      categoryName,
      tables.map(toTable),
      pending.map(toProduct),
      runId,
      { force },
    );
    const { good, bad } = splitValidRows(pending, tables, rows, answerHash);
    placed.push(...good);
    if (!bad.length) return placed;
    force = bad.length === pending.length;
    pending = bad;
  }
  throw new Error(
    "Model returned missing, duplicate or invalid table assignments.",
  );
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
        (await writeCatalogEntries(tx, null, [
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
  const pinnedId = await findGroupSiblingTableId(db, row);
  const pinnedAt = tables.findIndex((t) => t.id === pinnedId);
  const pinned = tables[pinnedAt];
  const ownAt = tables.findIndex((t) => t.id === row.catalogEntry?.tableId);
  // Mates settle on the first table any of them is in, as the daily pass selects.
  const split = pinnedAt >= 0 && (ownAt < 0 || pinnedAt < ownAt);
  if (row.catalogEntry?.cellsHash === row.inputsHash && validTable && !split)
    return false;

  const askTables = pinned ? [pinned] : tables;
  const [decoded] = await askValidatedBatch(
    db,
    row.categoryName ?? "",
    askTables,
    [row],
    null,
    ports,
  );
  if (!decoded) return false;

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
      (await writeCatalogEntries(tx, null, [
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
  let lastCompletedCategoryId: ProductCategoryId | null = null;
  let stoppedAt: number | null = null;
  const deadline = Date.now() + askBudgetMs;

  for (let idx = 0; idx < page.length; idx++) {
    const cat = page[idx]!;
    const existing = await loadCategoryTables(db, cat.categoryId);
    let planned: PlannedCatalogTable[];
    try {
      if (Date.now() > deadline) throw new AskBudgetError();
      const keep = relayout ? [] : existing;
      const keepIds = new Set(keep.map((t) => t.id));
      const isUnplaced = (row: CatalogInput) =>
        !(row.catalogEntry?.tableId && keepIds.has(row.catalogEntry.tableId));
      const sample = keep.length
        ? sampleForLayout(cat.rows, isUnplaced).map((row) => ({
            ...toProduct(row),
            ...(isUnplaced(row) && { unplaced: true }),
          }))
        : sampleForLayout(cat.rows).map(toProduct);
      const askLayout = async (force: boolean) =>
        mergeCatalogLayout(
          keep,
          (
            await ports.layout(db, cat.name, sample, keep.map(toTable), runId, {
              force,
            })
          ).layout.tables,
        );
      planned = await askLayout(false);
      if (!planned.length) planned = await askLayout(true);
      if (!planned.length) throw new Error("Model returned no usable tables.");
    } catch (error) {
      failures.push({
        categoryId: cat.shortcode,
        productIds: cat.rows.map((r) => r.shortcode),
        message: getErrorMessage(error),
      });
      if (error instanceof AskBudgetError) {
        stoppedAt = idx;
        break;
      }
      lastCompletedCategoryId = cat.categoryId;
      continue;
    }

    const raw: RawCatalogPlacement<CatalogInput>[] = [];
    const failedBefore = failures.length;
    let hitBudget = false;
    await mapConcurrently(
      batchCategoryProducts(cat.rows),
      MODEL_CONCURRENCY,
      async (batch) => {
        try {
          raw.push(
            ...(await askValidatedBatch(
              db,
              cat.name,
              planned,
              batch,
              runId,
              ports,
              deadline,
            )),
          );
        } catch (error) {
          if (error instanceof AskBudgetError) hitBudget = true;
          failures.push({
            categoryId: cat.shortcode,
            productIds: batch.map((r) => r.shortcode),
            message: getErrorMessage(error),
          });
        }
      },
    );

    if (failures.length > failedBefore) {
      if (hitBudget) {
        stoppedAt = idx;
        break;
      }
      lastCompletedCategoryId = cat.categoryId;
      continue;
    }

    const verified = enforceGroupTableCohesion(raw, planned);
    if (input.dryRun) {
      changed += verified.filter((p) =>
        catalogPlacementChanges(p.row, p.tableId, p.cells),
      ).length;
    } else {
      try {
        changed += await groupWrite(db, async (tx) => {
          const freshTables = await loadCategoryTables(tx, cat.categoryId);
          const freshRows = await loadCategoryCatalogInputs(tx, [
            cat.categoryId,
          ]);
          const freshById = new Map(freshRows.map((r) => [r.id, r]));
          const unchanged =
            canonicalJson(freshTables) === canonicalJson(existing) &&
            freshRows.length === cat.rows.length &&
            cat.rows.every((row) => catalogUnmoved(row, freshById.get(row.id)));
          if (!unchanged) {
            throw new Error(
              "Category products or tables changed while being read. Run it again.",
            );
          }
          return writeCategoryCatalog(
            tx,
            actor,
            runId,
            cat.categoryId,
            freshTables,
            planned,
            verified,
          );
        });
      } catch (error) {
        failures.push({
          categoryId: cat.shortcode,
          productIds: cat.rows.map((r) => r.shortcode),
          message: getErrorMessage(error),
        });
        lastCompletedCategoryId = cat.categoryId;
        continue;
      }
    }
    categories.push(
      summarizeCategory(
        cat.shortcode,
        cat.name,
        planned,
        verified,
        input.dryRun,
      ),
    );
    lastCompletedCategoryId = cat.categoryId;
  }

  const unfinished =
    stoppedAt !== null ? [...page.slice(stoppedAt), ...rest] : rest;
  const remaining = unfinished.reduce((s, item) => s + item.rows.length, 0);
  const retrySamePage = stoppedAt !== null && lastCompletedCategoryId === null;
  const nextAfterCategoryId = !unfinished.length
    ? null
    : retrySamePage
      ? (input.afterCategoryId ?? null)
      : lastCompletedCategoryId;

  return {
    runId,
    scanned,
    changed,
    categories,
    failures,
    remaining,
    nextAfterCategoryId,
    retrySamePage,
  };
}
