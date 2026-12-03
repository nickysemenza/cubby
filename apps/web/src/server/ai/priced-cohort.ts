import type { RunId } from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";

import { readAiBudget } from "~/server/ai/budget";
import type { Database } from "~/server/db/database";
import { getDb } from "~/server/db/helpers/core";
import { decision } from "~/server/db/kernel-schema";

import { pricedCohort } from "./policy/priced-cohort";

const field = "automaticSpendReservation";

/** Called under the household write gate. A receipt consumes the cohort allowance even if delivery is uncertain. */
export async function reservePricedCohort(
  db: Database,
  basis: string,
  maximumUsd: number,
  approved?: { runId?: RunId },
) {
  const price = pricedCohort(maximumUsd);
  if (price.kind === "unknown" || (price.kind === "member" && !approved))
    throw new Error(
      "Automatic spending needs a priced batch below one dollar.",
    );
  const q = getDb(db);
  const subject = `priced-cohort:${basis}`;
  const [seen] = await q
    .select({ id: decision.id })
    .from(decision)
    .where(
      and(
        eq(decision.subject, subject),
        eq(decision.slot, field),
        eq(decision.actorKind, "system"),
      ),
    )
    .limit(1);
  if (seen) return "consumed" as const;
  const budget = await readAiBudget(db, new Date(), true);
  const allowanceUsd = approved?.runId
    ? ((await (
        await import("./funding")
      ).readPaidAllowance(db, approved.runId)) ?? 0)
    : 0;
  if (
    price.micros >
    Math.floor(
      (budget.paid.limitUsd + allowanceUsd - budget.paid.spentUsd) * 1_000_000 +
        1e-7,
    )
  )
    return "budget" as const;
  await q.insert(decision).values({
    channel: "assignment",
    kind: "set",
    actorKind: "system",
    subject,
    slot: field,
    field,
    other: `funding-window:${budget.windowStart}`,
    value: {
      micros: price.micros,
      windowStart: budget.windowStart,
      authorization: approved ? "member" : "automatic",
    },
  });
  return "reserved" as const;
}

/** A matching usage row can account for a receipt only once. Absence of a gateway id retains the reservation. */
export async function linkPricedResponse(
  db: Database,
  basis: string,
  runId: string,
  logId: string,
) {
  const { householdWrite } = await import("~/server/kernel/gate");
  await householdWrite(db, async (tx) => {
    await getDb(tx).execute(sql`
      INSERT INTO "Decision" (subject,channel,kind,slot,other,value,"actorKind")
      SELECT d.subject,${"assignment"},${"set"},'pricedResponse',${"gateway-log:" + logId},
        jsonb_build_object('gatewayLogId',${logId}::text,'runId',${runId}::text),${"system"}
      FROM "Decision" d WHERE d.subject=${"priced-cohort:" + basis} AND d.slot=${field} AND d."actorKind"=${"system"}
        AND NOT EXISTS (SELECT FROM "Decision" linked WHERE linked.slot='pricedResponse' AND linked."actorKind"=${"system"}
          AND (linked.subject=d.subject OR linked.other=${"gateway-log:" + logId}))`);
  });
}
