import { vendorFiltersSchema } from "@cubby/schemas/vendor";
import { MEMBER_RESEARCH_WAIT } from "@cubby/schemas/work-queue-policy";
import { and, getTableName, sql } from "drizzle-orm";

import { vendor as table } from "~/server/db/schema";
import { vendorScaffold } from "~/server/domains/vendor/repo/vendor";
import { labelSql } from "~/server/generic/entity-graph/repo/record-label";
import {
  entityProblemSources,
  gapDeclaration,
  gapPublicationRead,
  recordScope,
  selectWorkGapCandidates,
} from "~/server/generic/work-queue/repo/work-declarations";
import type { WorkSource } from "~/server/generic/work-queue/repo/work-source";

const gaps = gapDeclaration("vendor", "external");
const gapSource: WorkSource = {
  ...gaps,
  preserveReason: true,
  candidates: async (db, scope) => {
    const readGap = gapPublicationRead({ scope, entity: "vendor" });
    if (!readGap) return null;
    const baseWhere = await vendorScaffold.prepareWhere(
      db,
      vendorFiltersSchema.parse(readGap.filters),
    );
    return selectWorkGapCandidates(db, gaps, {
      table,
      readGap,
      reason: MEMBER_RESEARCH_WAIT,
      where: and(baseWhere, recordScope(scope, sql`${table.shortcode}`)),
      columns: {
        entity: "vendor",
        id: sql`${table.shortcode}`,
        name: sql`"Vendor".name`,
        owners: sql`ARRAY[]::uuid[]`,
        shared: true,
      },
    });
  },
};
export const vendorWorkSources = async (): Promise<WorkSource[]> => [
  gapSource,
  ...entityProblemSources("vendor", {
    table,
    columns: {
      name: await labelSql("vendor", `"${getTableName(table)}"`),
      owners: sql`ARRAY[]::uuid[]`,
      shared: true,
    },
    scaffold: vendorScaffold,
    parseFilters: vendorFiltersSchema.parse,
  }),
];
