import {
  layoutCatalogInputSchema,
  layoutCatalogOutSchema,
  undoCatalogLayoutInputSchema,
  undoCatalogLayoutOutSchema,
  type LayoutCatalogOut,
  type UndoCatalogLayoutOut,
} from "@cubby/schemas/catalog-table";
import type { ActorContext } from "@cubby/schemas/context";

import { undoCatalogLayoutRun } from "~/domains/product/server/repo/catalog-tables";
import {
  catalogTablePorts,
  layoutCatalogCategories,
} from "~/domains/product/server/service/catalog-tables";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import type { Database } from "~/server/db";
import {
  lookupEntityReferences,
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";

export async function layoutCatalog(
  db: Database,
  actor: ActorContext,
  rawInput: unknown,
  ports = catalogTablePorts,
  askBudgetMs?: number,
): Promise<LayoutCatalogOut> {
  requireMemberControl(actor);
  const input = layoutCatalogInputSchema.parse(rawInput);
  const page = await layoutCatalogCategories(
    db,
    actor,
    {
      dryRun: input.dryRun,
      batchSize: input.batchSize,
      categoryIds:
        input.categoryIds &&
        (await resolveAllOrThrow(db, "productCategory", input.categoryIds)),
      afterCategoryId: input.afterCategoryId
        ? await resolveOrThrow(db, "productCategory", input.afterCategoryId)
        : undefined,
      relayout: input.relayout,
    },
    ports,
    askBudgetMs,
  );
  const nextAfter =
    page.nextAfterCategoryId &&
    (
      await lookupEntityReferences(db, "productCategory", [
        page.nextAfterCategoryId,
      ])
    ).get(page.nextAfterCategoryId);
  const run =
    page.runId &&
    (await lookupEntityReferences(db, "run", [page.runId])).get(page.runId);
  return layoutCatalogOutSchema.parse({
    dryRun: input.dryRun,
    runId: run ? run.id : null,
    scanned: page.scanned,
    changed: page.changed,
    categories: page.categories,
    failures: page.failures,
    remaining: page.remaining,
    nextAfterCategoryId: nextAfter ? nextAfter.id : null,
  });
}

export async function undoCatalogLayout(
  db: Database,
  actor: ActorContext,
  rawInput: unknown,
): Promise<UndoCatalogLayoutOut> {
  requireMemberControl(actor);
  const { runId, dryRun } = undoCatalogLayoutInputSchema.parse(rawInput);
  const { tablesRestored, restored, skipped } = await undoCatalogLayoutRun(
    db,
    actor,
    await resolveOrThrow(db, "run", runId),
    dryRun,
  );
  return undoCatalogLayoutOutSchema.parse({
    dryRun,
    tablesRestored,
    restored: restored.map(({ shortcode, name }) => ({ id: shortcode, name })),
    skipped: skipped.map(({ shortcode, name, reason }) => ({
      id: shortcode,
      name,
      reason,
    })),
  });
}
