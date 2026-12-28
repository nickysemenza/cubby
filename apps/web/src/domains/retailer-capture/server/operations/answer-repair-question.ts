import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { and, eq, sql } from "drizzle-orm";

import type { CurrentParty } from "~/domains/ledger-party/server/repo/current-member-party";
import {
  dismissNeedsYouByDedupeKey,
  markNeedsYouAnswered,
} from "~/domains/needs-you/server/repo/needs-you";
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
  readRepairAsk,
  repairAskActions,
  repairAskPrompt,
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
 * Apply a member's answer to one repair question. It re-verifies the ask
 * against the page the Run read before writing. If the page changed or can no
 * longer be applied, nothing is written and the question is refreshed or
 * dismissed. A saved order without its items starts one Run with the answer.
 */
export async function answerRepairQuestion(
  tx: Database,
  actor: ActorContext,
  party: CurrentParty,
  row: Pick<
    NeedsYouQuestionRow,
    "id" | "dedupeKey" | "metadata" | "primaryEntityId"
  >,
  actionId: string,
): Promise<{ notice: string } | { error: Error }> {
  const ask = readRepairAsk(row.metadata);
  if (!ask) {
    return {
      error: nothingSaved(["This question changed since you opened it."]),
    };
  }
  const title = `\u201C${ask.title}\u201D`;

  // Answering locks the Run that asked, and saving an order starts another.
  await lockManualStarts(
    repositoryQueries(tx),
    { userId: actor.userId, ledgerPartyId: party.id },
    "purchase_repair",
  );

  const now = await askAgain(tx, actor, ask);
  if (now instanceof Error) {
    await dismissNeedsYouByDedupeKey(tx, row.dedupeKey);
    return { error: nothingSaved([`${title}: ${now.message}`]) };
  }
  if (!now) {
    await dismissNeedsYouByDedupeKey(tx, row.dedupeKey);
    return {
      error: nothingSaved([`${title} changed since you opened this.`]),
    };
  }
  const pick = now.choices.find(
    ({ choice }) => answerId(now, choice) === actionId,
  );
  if (!pick) {
    await repositoryQueries(tx)
      .update(needsYouQuestion)
      .set({
        prompt: repairAskPrompt(now),
        actions: repairAskActions(now),
        metadata: {
          ...row.metadata,
          repairAsk: now,
          reason: now.reason,
          unrankedActions: true,
        },
        updatedAt: new Date(),
      })
      .where(eq(needsYouQuestion.id, row.id));
    return {
      error: nothingSaved([`${title} changed since you opened this.`]),
    };
  }

  try {
    if (pick.choice === "leave")
      await leaveAsIs(tx, actor, row.primaryEntityId, now);
    else await write(tx, actor, now, "save", pick.choice);
  } catch (error) {
    if (!isRefusal(error)) throw error;
    throw nothingSaved([`${title}: ${error.message}`]);
  }
  await markNeedsYouAnswered(tx, {
    id: row.id,
    actionId,
    userId: actor.userId,
  });
  const saved = `Saved ${countLabel(1, "answer")}.`;
  return {
    notice:
      pick.choice === "save" && (await readOrder(tx, actor, party, now))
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
    sameTitle: ask.reason.includes(
      "Another item on this purchase has the same title.",
    ),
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
