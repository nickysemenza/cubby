import {
  expenseShortcode,
  purchaseShortcode,
} from "@cubby/schemas/identifier-fields";
import { parseEntityId, type RunId } from "@cubby/schemas/identifiers";
import { productChoice } from "@cubby/schemas/repair-writes";
import { and, eq, like, sql } from "drizzle-orm";
import { z } from "zod";

import { memberClearedProductLink } from "~/domains/expense/server/repo/product-link-hold";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import type { Database } from "~/server/db";
import { browserOrderLocator } from "~/server/db/browser-companion-schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense, purchase, runOperation } from "~/server/db/schema";
import {
  needsYouQuestion,
  type NeedsYouQuestionAction,
} from "~/server/db/tables/needs-you";

import { captureProductExpectedSql } from "./product-link-policy";
import { memberOwnsPurchase } from "./purchase-scope";
import { ASKED } from "./repair-retry";

/** What a member can answer: save the order's page, choose the item's
 * Product, or leave the purchase as it is. */
const repairChoice = z.union([z.enum(["save", "leave"]), productChoice]);

/** One thing a repair Run could not decide, and the page it read. */
const repairAsk = z.object({
  /** The item's shortcode, or "order". A purchase asks once about each. */
  slot: z.string(),
  purchaseShortcode,
  runId: z.string(),
  generation: z.string(),
  pageRef: z.string(),
  /** Digest of what "leave it" is about. It stands until this changes. */
  seen: z.string(),
  /** Digest of all the member is shown and what it rests on. An answer counts
   * only while this is still so. */
  shown: z.string(),
  /** Whether another part linked the same address, also one answered since. */
  shared: z.boolean(),
  title: z.string(),
  /** Why the Run did not decide it, in plain words. */
  reason: z.string(),
  choices: z.array(z.object({ choice: repairChoice, label: z.string() })),
  /** The item, and what the Run proposed for it. */
  item: z
    .object({
      id: z.string(),
      shortcode: expenseShortcode,
      choices: z.array(productChoice),
      listing: z.string().nullable(),
    })
    .optional(),
  /** The order the page shows, and the page and number saved then. */
  order: z
    .object({
      orderKey: z.string(),
      orderId: z.string(),
      url: z.string(),
      saved: z.string().nullable(),
      had: z.string().nullable(),
    })
    .optional(),
});
export type RepairAsk = z.output<typeof repairAsk>;

export type RepairChoice = z.output<typeof repairChoice>;

/** Names one answer to what this part showed, and nothing once that changed.
 * It means the same after other parts change. */
export const answerId = ({ slot, shown }: RepairAsk, choice: RepairChoice) =>
  [
    slot,
    shown.slice(0, 12),
    typeof choice === "string"
      ? choice
      : "existing" in choice
        ? choice.existing
        : "create",
  ].join(".");

/** Say of each part whether another links the same address, or did. */
export const markShared = (asks: readonly RepairAsk[]) =>
  asks.map((ask) => ({
    ...ask,
    shared:
      !!ask.item?.listing &&
      asks.some(
        ({ slot, item, shared }) =>
          item?.listing === ask.item?.listing && (slot !== ask.slot || shared),
      ),
  }));

/** What a question of a repair Run asks, or null for any other question. */
export const readRepairAsk = (
  metadata: Record<string, unknown> | null,
): RepairAsk | null =>
  metadata?.repairAsk ? repairAsk.parse(metadata.repairAsk) : null;

export const repairAskPrompt = (ask: RepairAsk) =>
  ask.item
    ? `Which Product is \u201C${ask.title}\u201D?`
    : "Is this the order for this purchase?";

export function repairAskActions(ask: RepairAsk): NeedsYouQuestionAction[] {
  return ask.choices.map(({ choice, label }) => ({
    id: answerId(ask, choice),
    label,
    kind: "repair_choice",
    payload: {
      choice,
      ...(typeof choice !== "string" &&
        "existing" in choice && {
          product: { entity: "product" as const, id: choice.existing },
        }),
    },
  }));
}

const askedAbout = repairAsk.pick({
  slot: true,
  purchaseShortcode: true,
  title: true,
});

/** Keep that a dispatch asked this, whatever becomes of the question. */
export const recordRepairAsk = (tx: Database, ask: RepairAsk) =>
  insertOperation(
    getDb(tx),
    {
      runId: parseEntityId("run", ask.runId),
      operationId: `${ASKED}:${ask.generation}:${ask.purchaseShortcode}:${ask.slot}:${ask.seen}`,
      kind: ASKED,
      inputFingerprint: ask.shown,
      state: "completed",
      result: askedAbout.parse(ask),
    },
    { ifAbsent: true },
  );

/** Each thing a Run, or one dispatch of it, asked its member. */
export async function readRunAsks(
  db: Database,
  runId: RunId,
  generation?: string,
) {
  const { result, runId: ofRun, operationId } = runOperation;
  // Another page of the same thing asks about it once more, not anew.
  const rows = await repositoryQueries(db)
    .selectDistinct({ asked: result })
    .from(runOperation)
    .where(
      and(
        eq(ofRun, runId),
        like(operationId, `${ASKED}:${generation ?? "%"}:%`),
      ),
    )
    .orderBy(result);
  return rows.map(({ asked }) => askedAbout.parse(asked));
}

/**
 * Whether a repair question's ask is still unsettled, while its member still
 * owns the purchase. False for a question that has closed by itself or for
 * any non-repair question.
 */
export const openRepairAsk = () => sql<boolean>`EXISTS (
  SELECT 1
  FROM ${purchase}
  LEFT JOIN ${expense} ON ${expense.id}::text = ${needsYouQuestion.metadata}->'repairAsk'->${"item"}->>'id'
    AND ${expense.purchaseId} = ${purchase.id} AND ${notDeleted("Expense")}
  WHERE (${needsYouQuestion.metadata} ? 'repairAsk')
    AND ${purchase.id} = ${needsYouQuestion.primaryEntityId}
    AND ${notDeleted("Purchase")}
    AND ${memberOwnsPurchase({ ledgerPartyId: sql`${needsYouQuestion.memberPartyId}` })}
    AND CASE WHEN (${needsYouQuestion.metadata}->'repairAsk') ? ${"item"} THEN ${expense.id} IS NOT NULL
      AND ${expense.productId} IS NULL
      AND ${captureProductExpectedSql(memberClearedProductLink)}
    ELSE ${purchase.orderId} IS NOT DISTINCT FROM ${needsYouQuestion.metadata}->'repairAsk'->'order'->>'had'
      AND (${purchase.orderId} IS NULL OR NOT EXISTS (
        SELECT FROM ${browserOrderLocator}
        WHERE ${browserOrderLocator.ledgerPartyId} = ${needsYouQuestion.memberPartyId}
          AND ${browserOrderLocator.purchaseId} = ${purchase.id}
          AND ${browserOrderLocator.detailUrl} = ${needsYouQuestion.metadata}->'repairAsk'->'order'->>'url'
          AND ${browserOrderLocator.verifiedAt} IS NOT NULL))
      AND NOT EXISTS (
        SELECT FROM ${browserOrderLocator}
        WHERE ${browserOrderLocator.ledgerPartyId} = ${needsYouQuestion.memberPartyId}
          AND ${browserOrderLocator.vendorId} = ${purchase.vendorId}
          AND ${browserOrderLocator.orderKey} = ${needsYouQuestion.metadata}->'repairAsk'->'order'->>'orderKey'
          AND ${browserOrderLocator.detailUrl} <> ${needsYouQuestion.metadata}->'repairAsk'->'order'->>'url'
          AND ${browserOrderLocator.detailUrl} IS DISTINCT FROM ${needsYouQuestion.metadata}->'repairAsk'->'order'->>'saved')
    END
)`;
