import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { and, eq, sql } from "drizzle-orm";

import type { CurrentParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { markNeedsYouAnswered } from "~/domains/needs-you/server/repo/needs-you";
import { purchaseListsItemsSql } from "~/domains/purchase/server/repo/purchase-evidence-policy";
import { lockManualStarts } from "~/domains/run/server/repo/active-manual-run";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase } from "~/server/db/schema";
import {
  needsYouQuestion,
  type NeedsYouQuestionRow,
} from "~/server/db/tables/needs-you";
import { AppError, createAppError } from "~/server/errors/app-error";

import {
  answerId,
  markShared,
  readRepairAsks,
  type RepairAsk,
  type RepairChoice,
} from "../repo/repair-ask";
import { leaveAsIs } from "../repo/repair-question";
import { startPurchaseRepairRun } from "./browser-repair";
import { linkLines } from "./link-products";
import {
  RepairDoubt,
  RepairRefused,
  type RepairDispatch,
} from "./repair-target";
import { writeOrderPage } from "./save-order-page";

/**
 * Apply a member's answers to a purchase's question, all or none. Each is the
 * write its Run could not make, on the page it read, with a receipt of its
 * own. What was not answered stays open. Every part is looked at again before
 * anything is written. If one is not what the member saw, nothing is, and the
 * question is brought up to date. A saved order without its items starts one Run
 * with the answer. An item's answer leaves nothing open.
 */
export async function answerRepairQuestion(
  tx: Database,
  actor: ActorContext,
  party: CurrentParty,
  row: Pick<NeedsYouQuestionRow, "id" | "metadata" | "primaryEntityId">,
  answers: readonly string[],
): Promise<{ notice: string } | { error: Error }> {
  const { open, repairAsks } = readRepairAsks(row.metadata)!;
  const asks = new Map(repairAsks.map((ask) => [ask.slot, ask]));
  const file = () =>
    repositoryQueries(tx)
      .update(needsYouQuestion)
      .set({
        metadata: { repairAsks: markShared([...asks.values()]) },
        updatedAt: new Date(),
      })
      .where(eq(needsYouQuestion.id, row.id));

  // Each part locks the Run that asked, and saving an order starts another.
  await lockManualStarts(
    repositoryQueries(tx),
    { userId: actor.userId, ledgerPartyId: party.id },
    "purchase_repair",
  );
  const refused: string[] = [];
  const picks = new Map<RepairAsk, RepairChoice>();
  const slots = new Set<string>();
  for (const answer of new Set(answers)) {
    const [slot = ""] = answer.split(".");
    const title = `\u201C${asks.get(slot)?.title ?? slot}\u201D`;
    const asked = open.find((one) => one.slot === slot);
    const now =
      asked && !slots.has(slot) ? await askAgain(tx, actor, asked) : null;
    slots.add(slot);
    if (now instanceof Error) {
      asks.delete(slot);
      refused.push(`${title}: ${now.message}`);
      continue;
    }
    if (now) asks.set(slot, now);
    const pick = now?.choices.find(
      ({ choice }) => answerId(now, choice) === answer,
    );
    if (now && pick) picks.set(now, pick.choice);
    else refused.push(`${title} changed since you opened this.`);
  }
  if (refused.length) {
    await file();
    return { error: nothingSaved(refused) };
  }

  for (const [ask, choice] of picks) {
    try {
      if (choice === "leave")
        await leaveAsIs(tx, actor, row.primaryEntityId, ask);
      else await write(tx, actor, ask, "save", choice);
    } catch (error) {
      if (!isRefusal(error)) throw error;
      throw nothingSaved([`\u201C${ask.title}\u201D: ${error.message}`]);
    }
    asks.delete(ask.slot);
  }
  if (open.every(({ slot }) => slots.has(slot)))
    await markNeedsYouAnswered(tx, {
      id: row.id,
      actionId: answers.join(" "),
      userId: actor.userId,
    });
  else await file();
  const saved = `Saved ${countLabel(picks.size, "answer")}.`;
  const order = [...picks].find(([, choice]) => choice === "save")?.[0];
  return {
    notice:
      order && (await readOrder(tx, actor, party, order))
        ? `${saved} Cubby is reading the order for its items.`
        : saved,
  };
}

/** Start reading the saved order if the purchase lists no items. The answer stands
 * also when no Run can start. */
async function readOrder(
  tx: Database,
  { userId }: ActorContext,
  party: CurrentParty,
  { purchaseShortcode }: RepairAsk,
) {
  const missing = await repositoryQueries(tx).$count(
    purchase,
    and(
      eq(purchase.shortcode, purchaseShortcode),
      sql`NOT ${purchaseListsItemsSql("Purchase")}`,
    ),
  );
  if (!missing) return false;
  try {
    const { created } = await withTransactionDatabase(tx, (inner) =>
      startPurchaseRepairRun(
        inner,
        { userId, name: party.name, email: null },
        party,
        { purchaseShortcode, mode: "repair" },
      ),
    );
    return created;
  } catch (error) {
    if (error instanceof AppError) return false;
    throw error;
  }
}

const nothingSaved = (reasons: string[]) =>
  createAppError(
    "CONSTRAINT_VIOLATION",
    `Nothing was saved. ${reasons.join(" ")}`,
  );
const isRefusal = (error: unknown) =>
  error instanceof RepairRefused || error instanceof AppError;

/** What this part asks now, or why it cannot be asked any more. */
async function askAgain(tx: Database, actor: ActorContext, ask: RepairAsk) {
  try {
    await write(tx, actor, ask, "check");
  } catch (error) {
    if (error instanceof RepairDoubt) return error.ask;
    if (isRefusal(error)) return error;
    throw error;
  }
  return null;
}

const write = (
  tx: Database,
  actor: ActorContext,
  { item, order, purchaseShortcode, pageRef, ...ask }: RepairAsk,
  confirmed: RepairDispatch["confirmed"],
  choice?: RepairChoice,
) => {
  const dispatch = {
    runId: parseEntityId("run", ask.runId),
    generation: ask.generation,
    shared: ask.shared,
    confirmed,
  };
  const request = {
    requestKey: `answer:${crypto.randomUUID()}`,
    purchaseShortcode,
    pageRef,
  };
  if (!item)
    return writeOrderPage(tx, actor, dispatch, {
      ...request,
      orderId: order?.orderId,
    });
  const choices = typeof choice === "object" ? [choice] : item.choices;
  return linkLines(tx, actor, dispatch, {
    ...request,
    lines: [{ expenseShortcode: item.shortcode, choices }],
  });
};
