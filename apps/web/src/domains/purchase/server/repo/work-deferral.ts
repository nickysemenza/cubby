import { entitySchema } from "@cubby/schemas/entity";
import { workExecutor } from "@cubby/schemas/work-queue";
import { eq, sql, type SQLWrapper } from "drizzle-orm";

import { householdLocalDate } from "~/lib/household-date";
import { related } from "~/server/db/helpers/related";
import { expense, purchase } from "~/server/db/schema";

/** An undated purchase with no lines has unknown intent. */
export const isPlannedPurchase = (planned: {
  id: SQLWrapper;
  date: SQLWrapper;
}) =>
  sql<boolean>`(coalesce(${planned.date} > ${householdLocalDate(new Date())}::date, false) OR (${related(expense, (line) => eq(line.purchaseId, planned.id)).exists()} AND NOT ${related(
    expense,
    (line) => eq(line.purchaseId, planned.id),
  )
    .where((line) => sql`${line.future} = false`)
    .exists()}))`;

/** Keep waiting evidence visible while deferring actionable work. */
export const plannedPurchaseWorkDeferral = () =>
  sql`work.entity = ${entitySchema.enum.purchase} AND work.executor <> ${workExecutor.enum.external} AND ${related(
    purchase,
    (planned) => sql`${planned.shortcode} = work.id`,
  )
    .where(isPlannedPurchase)
    .exists()}`;
