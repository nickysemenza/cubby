import { purchaseFiltersSchema } from "@cubby/schemas/purchase";
import { and, sql } from "drizzle-orm";

import { outer } from "~/server/db/helpers/related";
import { purchase as table } from "~/server/db/schema";
import { purchaseScaffold } from "~/server/domains/purchase/repo/purchase";
import { purchaseWorkFacts } from "~/server/domains/purchase/repo/work-facts";
import {
  workAcceptedOrderOwners,
  workPurchaseSourceOwners,
} from "~/server/domains/purchase/repo/work-owners";
import {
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
export const purchaseWorkSources = (): WorkSource[] => [gapSource];
