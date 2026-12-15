import type { EntityReportOut } from "@cubby/schemas/entity-report";
import { countLabel } from "@cubby/shared/pluralize";
import { and, count, eq, isNotNull, or } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  mealFoodEntry,
  mealRecipePortion,
  mealSourceReceipt,
} from "~/server/db/schema";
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
  const [sources] = await getDb(db)
    .select({ count: count() })
    .from(mealSourceReceipt)
    .leftJoin(
      mealFoodEntry,
      and(
        eq(mealSourceReceipt.foodId, mealFoodEntry.id),
        eq(mealSourceReceipt.memberId, mealFoodEntry.ledgerPartyId),
        eq(mealFoodEntry.mealId, id),
        notDeleted(mealFoodEntry),
      ),
    )
    .leftJoin(
      mealRecipePortion,
      and(
        eq(mealSourceReceipt.portionId, mealRecipePortion.id),
        eq(mealSourceReceipt.memberId, mealRecipePortion.ledgerPartyId),
        eq(mealRecipePortion.mealId, id),
        notDeleted(mealRecipePortion),
      ),
    )
    .where(
      and(
        eq(mealSourceReceipt.mealId, id),
        or(isNotNull(mealFoodEntry.id), isNotNull(mealRecipePortion.id)),
      ),
    );

  const total = sources?.count ?? 0;
  if (!total) return intake;
  return {
    blocks: [
      ...intake.blocks,
      {
        kind: "records",
        key: "operator:meal-history",
        title: "Historical meal sources",
        empty: "No historical source rows were applied.",
        rows: [
          {
            entity: null,
            id: null,
            title: "Historical import",
            trailing: countLabel(total, "source row"),
            lines: [],
          },
        ],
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
