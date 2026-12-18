import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { sql } from "drizzle-orm";

import { outer, related } from "~/server/db/helpers/related";
import { expense, outing, outingAttendance, place } from "~/server/db/schema";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadOutingQualityRecords = qualityCheck.records("outing", outing, {
  activePlace: related(
    place,
    (p) => sql`${p.id} = ${outer(outing.placeId)}`,
  ).exists(),
  hasLinkedExpense: related(
    expense,
    (e) =>
      sql`${e.outingId} = ${outer(outing.id)} AND ${e.economicRole} = ${expenseEconomicRoleSchema.enum.vendor}`,
  ).exists(),
  hasHistoricalTicketPrice: related(
    outingAttendance,
    (att) =>
      sql`${att.outingId} = ${outer(outing.id)} AND ${att.historicalTicketPriceCents} IS NOT NULL`,
  ).exists(),
});

const OUTING_QUALITY_RULES_VERSION = 1;

type OutingQualityRecord = Awaited<
  ReturnType<typeof loadOutingQualityRecords>
>[number];

export const outingChecks = defineStoredEntityChecks({
  entity: "outing",
  table: outing,
  rulesVersion: OUTING_QUALITY_RULES_VERSION,
  load: loadOutingQualityRecords,
  checks: {
    outing_place: qualityCheck.observed<OutingQualityRecord>(
      (record) => record.activePlace,
    ),
    outing_dual_ticket_price: qualityCheck.observed<OutingQualityRecord>(
      (record) => !(record.hasLinkedExpense && record.hasHistoricalTicketPrice),
    ),
  },
});
