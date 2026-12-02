import { purchaseFiltersSchema } from "@cubby/schemas/purchase";
import { workExecutor } from "@cubby/schemas/work-queue";
import { and, sql } from "drizzle-orm";

import { outer, quotedTable } from "~/server/db/helpers/related";
import { purchase as table } from "~/server/db/schema";
import { purchaseScaffold } from "~/server/domains/purchase/repo/purchase";
import {
  awaitingPostingSql,
  purchasePostingStartSql,
} from "~/server/domains/purchase/repo/settlement-grace";
import { purchaseWorkFacts } from "~/server/domains/purchase/repo/work-facts";
import {
  workAcceptedOrderOwners,
  workPurchaseOwners,
  workPurchaseSourceOwners,
} from "~/server/domains/purchase/repo/work-owners";
import {
  entityProblemSources,
  gapDeclaration,
  gapPublicationRead,
  recordScope,
  selectWorkGapCandidates,
} from "~/server/generic/work-queue/repo/work-declarations";
import type { WorkSource } from "~/server/generic/work-queue/repo/work-source";

const gaps = gapDeclaration("purchase");
const gapSource: WorkSource = {
  ...gaps,
  candidates: async (db, scope) => {
    const readGap = gapPublicationRead({ scope, entity: "purchase" });
    if (!readGap) return null;
    const baseWhere = await purchaseScaffold.prepareWhere(
      db,
      purchaseFiltersSchema.parse(readGap.filters),
    );
    return selectWorkGapCandidates(db, gaps, {
      table,
      readGap,
      where: and(baseWhere, recordScope(scope, sql`${table.shortcode}`)),
      ctes: [workAcceptedOrderOwners],
      columns: {
        entity: "purchase",
        id: sql`${table.shortcode}`,
        name: sql`coalesce("Purchase"."displayLabel", "Purchase"."orderId", 'Purchase')`,
        owners: workPurchaseSourceOwners(outer(table.id)),
        shared: false,
        ...purchaseWorkFacts(),
      },
    });
  },
};
export const purchaseWorkSources = (): WorkSource[] =>
  [
    gapSource,
    ...entityProblemSources("purchase", {
      table,
      ctes: [workAcceptedOrderOwners],
      columns: (source: WorkSource) => {
        const deferred =
          source.id === "purchaseFinancialSettlementMismatches"
            ? awaitingPostingSql(purchasePostingStartSql(quotedTable(table)))
            : null;
        return {
          name: sql`coalesce("Purchase"."displayLabel", "Purchase"."orderId", 'Purchase')`,
          owners: workPurchaseOwners(outer(table.id)),
          shared: false,
          executor: deferred
            ? sql`CASE WHEN ${deferred} THEN ${workExecutor.enum.external} ELSE ${workExecutor.enum.human} END`
            : source.executor === "dynamic"
              ? undefined
              : source.executor,
          reason: deferred
            ? sql`CASE WHEN ${deferred} THEN 'Awaiting posting; recorded settlement amounts differ.' ELSE ${source.reasons[0]!.label} END`
            : source.reasons[0]!.label,
          reasonKeys: deferred
            ? sql`ARRAY[CASE WHEN ${deferred} THEN ${"awaiting_posting:" + source.id} ELSE ${source.id} END]`
            : [source.id],
          ...purchaseWorkFacts(),
        };
      },
      scaffold: purchaseScaffold,
      parseFilters: purchaseFiltersSchema.parse,
    }),
  ].map((source) =>
    source.id === "purchaseFinancialSettlementMismatches"
      ? {
          ...source,
          executor: "dynamic",
          executors: ["external", "human"],
          reasons: [
            ...source.reasons,
            {
              key: "awaiting_posting:" + source.id,
              label: "Awaiting posting; recorded settlement amounts differ.",
            },
          ],
        }
      : source,
  );
