import type { EntityReportOut } from "@cubby/schemas/entity-report";
import { countLabel } from "@cubby/shared/pluralize";
import { count, eq } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { mealSourceReceipt } from "~/server/db/schema";
import { messageIntakeOperatorReport } from "~/server/domains/message-intake/repo/operator-provenance";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

export async function mealOperatorReport(
  db: Database,
  code: string,
): Promise<EntityReportOut> {
  const id = await resolveOrThrow(db, "meal", code);
  const intake = await messageIntakeOperatorReport(db, {
    entity: "meal",
    id: code,
  });
  const sources = await getDb(db)
    .select({ source: mealSourceReceipt.source, count: count() })
    .from(mealSourceReceipt)
    .where(eq(mealSourceReceipt.mealId, id))
    .groupBy(mealSourceReceipt.source)
    .orderBy(mealSourceReceipt.source);

  if (!sources.length) return intake;
  const total = sources.reduce((sum, row) => sum + row.count, 0);
  return {
    blocks: [
      ...intake.blocks,
      {
        kind: "records",
        key: "operator:meal-history",
        title: "Historical meal sources",
        empty: "No historical source rows were applied.",
        rows: sources.map(({ source, count }) => ({
          entity: null,
          id: null,
          title: source,
          trailing: countLabel(count, "source row"),
          lines: [],
        })),
      },
    ],
    operator: intake.operator ?? {
      health: "ok",
      summary: `Recorded ${countLabel(total, "historical source row")}.`,
      sentryUrl: null,
      cloudflareUrl: null,
      durationMs: null,
      runId: null,
    },
  };
}
