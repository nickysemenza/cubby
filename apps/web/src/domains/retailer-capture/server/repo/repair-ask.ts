import {
  expenseShortcode,
  productShortcode,
  purchaseShortcode,
} from "@cubby/schemas/identifier-fields";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { memberClearedProductLink } from "~/domains/expense/server/repo/product-link-hold";
import { browserOrderLocator } from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { expense, purchase } from "~/server/db/schema";
import { needsYouQuestion } from "~/server/db/tables/needs-you";

import { captureProductExpectedSql } from "./product-link-policy";
import { memberOwnsPurchase } from "./purchase-scope";

/** What a member can answer: save the order's page, choose the item's
 * Product, or leave the purchase as it is. */
const repairChoice = z.union([
  z.enum(["save", "leave"]),
  z.strictObject({ existing: productShortcode }),
  z.strictObject({
    create: z.strictObject({ brand: z.string().optional() }),
  }),
]);

/** One thing a repair Run could not decide, and the page it read. */
const repairAsk = z.object({
  /** The item's shortcode, or "order". A purchase asks once about each. */
  slot: z.string(),
  purchaseShortcode,
  runId: z.string(),
  generation: z.string(),
  pageRef: z.string(),
  /** Digest of what the page showed. "Leave it" stands until this changes. */
  seen: z.string(),
  title: z.string(),
  /** Why the Run did not decide it, in plain words. */
  reason: z.string(),
  choices: z.array(z.object({ choice: repairChoice, label: z.string() })),
  item: z.object({ id: z.string(), shortcode: expenseShortcode }).optional(),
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

type Choice = RepairAsk["choices"][number]["choice"];

/** Names one answer to what this page showed. It means the same after the
 * question changes, and nothing once the page shows something else. */
export const answerId = ({ slot, seen }: RepairAsk, choice: Choice) =>
  [
    slot,
    seen.slice(0, 12),
    typeof choice === "string"
      ? choice
      : "existing" in choice
        ? choice.existing
        : "create",
  ].join(".");

const stored = z.object({
  repairAsks: z.array(repairAsk),
  /** Those nobody has settled, as {@link openRepairAsks} read them. */
  open: z.array(repairAsk).default([]),
});
/** What a question of a repair Run asks, or null for any other question. */
export const readRepairAsks = (metadata: Record<string, unknown> | null) =>
  metadata?.repairAsks ? stored.parse(metadata) : null;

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
