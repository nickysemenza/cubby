import { dataCheck } from "@cubby/schemas/data-quality";
import {
  priorityScore,
  workOutcomeKey,
  type WorkOutcome,
} from "@cubby/schemas/work-priority";

import { readWorkPriorities } from "~/domains/work/server/repo/work-priority";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";

import type { CaptureMember } from "./grants";

export const PURCHASE_REPAIR_PICK = "purchase_repair_pick";
export type PurchaseRepairWindow = "recent" | "historical";
export type PurchaseRepairResource = "browser" | "receipt";

export type PurchaseRepairPick = {
  outcome: WorkOutcome;
  reason: string;
  score: number;
  resource: PurchaseRepairResource;
  step: "order" | "search" | "receipt";
  historical: boolean;
  incidental?: WorkOutcome[];
};

type RepairFacts = {
  shortcode: string;
  date: string | null;
  createdMs: number;
  amount: number | null;
};

const DAY_MS = 86_400_000;

const outcomeFor = (id: string): WorkOutcome => ({
  id,
  check: dataCheck.enum.purchase_itemization,
});

export const compareRepairPicks = (
  a: Pick<PurchaseRepairPick, "outcome" | "score">,
  b: Pick<PurchaseRepairPick, "outcome" | "score">,
) => b.score - a.score || a.outcome.id.localeCompare(b.outcome.id);

export async function rankPurchaseRepairs<Row extends RepairFacts>(
  db: Database,
  member: CaptureMember,
  rows: readonly Row[],
  step: PurchaseRepairPick["step"],
  window: PurchaseRepairWindow,
  now: Date,
  includeSnoozed = false,
) {
  if (!rows.length) return [];
  const priorities = await readWorkPriorities(
    db,
    member.ledgerPartyId,
    rows.map(({ shortcode }) => outcomeFor(shortcode)),
    { now },
  );
  const day = Date.parse(householdLocalDate(now));
  return rows
    .flatMap((row) => {
      const outcome = outcomeFor(row.shortcode);
      const priority = priorities.get(workOutcomeKey(outcome));
      const snoozed = priority?.mode === "snooze";
      if (snoozed && !includeSnoozed) return [];
      const boosted = priority?.mode === "boost";
      const historical = window === "historical";
      const pick: PurchaseRepairPick = {
        outcome,
        score: priorityScore({
          urgent: false,
          waitingDays: Math.max(
            0,
            Math.floor((now.getTime() - row.createdMs) / DAY_MS),
          ),
          ageDays: row.date
            ? Math.max(0, (day - Date.parse(row.date)) / DAY_MS)
            : null,
          amount: row.amount,
          fixableWeight: step === "search" ? 0 : 1,
          boosted,
        }),
        reason: historical
          ? boosted
            ? "Moved up among older purchases. A spare turn was available."
            : "A spare turn was available for an older purchase."
          : boosted
            ? "The member moved this purchase up."
            : "Ranked by time waiting, purchase recency and value.",
        resource: step === "receipt" ? "receipt" : "browser",
        step,
        historical,
      };
      return [{ row, pick, snoozed, boosted }];
    })
    .sort(
      (a, b) =>
        Number(a.snoozed) - Number(b.snoozed) ||
        compareRepairPicks(a.pick, b.pick),
    );
}
