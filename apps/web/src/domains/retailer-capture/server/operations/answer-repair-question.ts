import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { eq } from "drizzle-orm";

import { markNeedsYouAnswered } from "~/domains/needs-you/server/repo/needs-you";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  needsYouQuestion,
  type NeedsYouQuestionRow,
} from "~/server/db/tables/needs-you";
import { AppError, constraintViolation } from "~/server/errors/app-error";

import { answerId, readRepairAsks, type RepairAsk } from "../repo/repair-ask";
import { leaveAsIs } from "../repo/repair-question";
import { linkLines } from "./link-products";
import { refuse, RepairRefused } from "./repair-target";
import { writeOrderPage } from "./save-order-page";

/**
 * Apply a member's answers to a purchase's question, all or none, against
 * what is true now. Each is the write its Run could not make, on the page it
 * read, with a receipt of its own. What was not answered stays open.
 */
export async function answerRepairQuestion(
  tx: Database,
  actor: ActorContext,
  row: Pick<NeedsYouQuestionRow, "id" | "metadata" | "primaryEntityId">,
  answers: readonly string[],
): Promise<string> {
  const { open, repairAsks } = readRepairAsks(row.metadata)!;
  const refused: string[] = [];
  const settled = new Set<string>();
  // An item's page counts once the purchase has that order's number.
  const inOrder = [...new Set(answers)].toSorted(
    (a, b) => Number(b.startsWith("order.")) - Number(a.startsWith("order.")),
  );
  for (const answer of inOrder) {
    const [slot = ""] = answer.split(".");
    const ask = open.find((one) => one.slot === slot);
    const chosen = ask?.choices.find(
      ({ choice }) => answerId(ask, choice) === answer,
    );
    if (!ask || !chosen || settled.has(slot)) {
      const known = repairAsks.find((one) => one.slot === slot);
      refused.push(
        `\u201C${known?.title ?? slot}\u201D changed since you opened this.`,
      );
      continue;
    }
    settled.add(slot);
    try {
      await withTransactionDatabase(tx, (inner) =>
        apply(inner, actor, row.primaryEntityId, ask, chosen.choice),
      );
    } catch (error) {
      if (!(error instanceof RepairRefused || error instanceof AppError))
        throw error;
      refused.push(`\u201C${ask.title}\u201D: ${error.message}`);
    }
  }
  if (refused.length)
    constraintViolation(`Nothing was saved. ${refused.join(" ")}`);
  if (open.every(({ slot }) => settled.has(slot)))
    await markNeedsYouAnswered(tx, {
      id: row.id,
      actionId: answers.join(" "),
      userId: actor.userId,
    });
  else
    await repositoryQueries(tx)
      .update(needsYouQuestion)
      .set({
        metadata: {
          repairAsks: repairAsks.filter(({ slot }) => !settled.has(slot)),
        },
        updatedAt: new Date(),
      })
      .where(eq(needsYouQuestion.id, row.id));
  return `Saved ${countLabel(settled.size, "answer")}.`;
}

async function apply(
  tx: Database,
  actor: ActorContext,
  purchaseId: string,
  ask: RepairAsk,
  choice: RepairAsk["choices"][number]["choice"],
) {
  if (choice === "leave") return leaveAsIs(tx, actor, purchaseId, ask);
  const dispatch = {
    runId: parseEntityId("run", ask.runId),
    generation: ask.generation,
    confirmed: true,
  };
  const request = {
    requestKey: `answer:${crypto.randomUUID()}`,
    purchaseShortcode: ask.purchaseShortcode,
    pageRef: ask.pageRef,
  };
  if (choice === "save")
    return writeOrderPage(tx, actor, dispatch, {
      ...request,
      orderId: ask.order?.orderId,
    });
  const { lines } = await linkLines(tx, actor, dispatch, {
    ...request,
    lines: [{ expenseShortcode: ask.item!.shortcode, choices: [choice] }],
  });
  const [line] = lines;
  if (line?.status === "refused") refuse(line.reason, line.detail);
}
