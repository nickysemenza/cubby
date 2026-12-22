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
import { needsYouQuestion } from "~/server/db/tables/needs-you";

import { captureProductExpectedSql } from "./product-link-policy";
import { memberOwnsPurchase } from "./purchase-scope";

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

const stored = z.object({
  repairAsks: z.array(repairAsk),
  /** Those nobody has settled, as {@link openRepairAsks} read them. */
  open: z.array(repairAsk).default([]),
});
/** What a question of a repair Run asks, or null for any other question. */
export const readRepairAsks = (metadata: Record<string, unknown> | null) =>
  metadata?.repairAsks ? stored.parse(metadata) : null;

const ASKED = "browser.repair_ask";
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
      operationId: `${ASKED}:${ask.generation}:${ask.purchaseShortcode}:${ask.slot}`,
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
  // What the key names after its dispatch.
  const thing = sql`substring(${operationId} from ':[^:]+:(.+)$')`;
  const rows = await repositoryQueries(db)
    .selectDistinctOn([thing], { asked: result })
    .from(runOperation)
    .where(
      and(
        eq(ofRun, runId),
        like(operationId, `${ASKED}:${generation ?? "%"}:%`),
      ),
    )
    .orderBy(thing);
  return rows.map(({ asked }) => askedAbout.parse(asked));
}

/** A repair question as the member reads it: one part for each open entry. */
export function repairQuestionView(metadata: Record<string, unknown> | null) {
  const open = readRepairAsks(metadata)?.open;
  const [first, ...rest] = open ?? [];
  if (!open || !first) return null;
  const parts = open.map((ask) => ({
    title: ask.title,
    reason: ask.reason,
    choices: ask.choices.map(({ choice, label }) => ({
      id: answerId(ask, choice),
      label,
      ...(typeof choice !== "string" &&
        "existing" in choice && {
          product: { entity: "product" as const, id: choice.existing },
        }),
    })),
  }));
  return {
    prompt: rest.length
      ? `Cubby could not decide ${open.length} things about this purchase`
      : first.item
        ? `Which Product is \u201C${first.title}\u201D?`
        : "Is this the order for this purchase?",
    // For clients that show answers as buttons and not by part.
    actions: parts.flatMap(({ title, choices }) =>
      choices.map(({ id, label }) => ({
        id,
        label: rest.length ? `${title}: ${label}` : label,
        kind: "repair_choice" as const,
        standing: false,
      })),
    ),
    parts,
  };
}

/**
 * What a purchase's question asks now: each entry nobody has settled,
 * wherever that happened, while its member still owns the purchase. Null for
 * a question that has closed by itself, and for every other question.
 */
export const openRepairAsks = () => sql`(
  SELECT jsonb_agg(listed.ask ORDER BY listed.at)
  FROM jsonb_array_elements(${needsYouQuestion.metadata}->'repairAsks')
    WITH ORDINALITY AS listed(ask, at)
  JOIN ${purchase} ON ${purchase.id} = ${needsYouQuestion.primaryEntityId}
    AND ${notDeleted(purchase)}
    AND ${memberOwnsPurchase({ ledgerPartyId: sql`${needsYouQuestion.memberPartyId}` })}
  LEFT JOIN ${expense} ON ${expense.id}::text = listed.ask->${"item"}->>'id'
    AND ${expense.purchaseId} = ${purchase.id} AND ${notDeleted(expense)}
  WHERE CASE WHEN listed.ask ? ${"item"} THEN ${expense.id} IS NOT NULL
      AND ${expense.productId} IS NULL
      AND ${captureProductExpectedSql(memberClearedProductLink)}
    ELSE ${purchase.orderId} IS NOT DISTINCT FROM listed.ask->'order'->>'had'
      AND (${purchase.orderId} IS NULL OR NOT EXISTS (
        SELECT FROM ${browserOrderLocator}
        WHERE ${browserOrderLocator.ledgerPartyId} = ${needsYouQuestion.memberPartyId}
          AND ${browserOrderLocator.purchaseId} = ${purchase.id}
          AND ${browserOrderLocator.detailUrl} = listed.ask->'order'->>'url'
          AND ${browserOrderLocator.verifiedAt} IS NOT NULL))
      AND NOT EXISTS (
        SELECT FROM ${browserOrderLocator}
        WHERE ${browserOrderLocator.ledgerPartyId} = ${needsYouQuestion.memberPartyId}
          AND ${browserOrderLocator.vendorId} = ${purchase.vendorId}
          AND ${browserOrderLocator.orderKey} = listed.ask->'order'->>'orderKey'
          AND ${browserOrderLocator.detailUrl} <> listed.ask->'order'->>'url'
          AND ${browserOrderLocator.detailUrl} IS DISTINCT FROM listed.ask->'order'->>'saved')
    END
  )`;
