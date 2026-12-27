import type {
  BrowserClipInput,
  BrowserClipOut,
} from "@cubby/schemas/browser-companion";
import {
  browserPageReference,
  type BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import { buildActorContext } from "@cubby/schemas/context";
import { itemizePurchaseRequest } from "@cubby/schemas/purchase-itemization";
import { canonicalOrderId } from "@cubby/schemas/purchase-order-identity";
import { eq } from "drizzle-orm";
import { pick } from "es-toolkit";
import { vi } from "vite-plus/test";

import { formatCurrency } from "~/lib/number-format";
import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";
import type { Database } from "~/server/db";
import {
  browserAgentCommand,
  browserCompanionGrant,
} from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, run } from "~/server/db/schema";

import { readPurchaseStates } from "../repo/purchase-state";
import * as matcher from "./book-saved-order";
import { createCaptureHandlers } from "./capture-endpoint";
import { captureDepsForDatabase } from "./capture-routes";
import { ClipRefusal } from "./clip-handler";
import { itemizePurchase } from "./itemize-purchase";
import { YES } from "./itemize-purchase.fixtures";
import * as orderEnrichment from "./order-enrichment";

const dollars = (amount: number) =>
  formatCurrency(amount, 2, { fixedCents: true });

/** A page's own print of an order, each part on a line of its own. */
const receiptText = (order: BrowserExtractedOrder) =>
  [
    order.orderId && `Order # ${canonicalOrderId(order.orderId)}`,
    order.orderedAt && `Order placed ${order.orderedAt}`,
    ...order.lines.flatMap(({ title, quantity, unit, amount }) => [
      title,
      quantity !== null && `Qty: ${[quantity, unit].filter(Boolean).join(" ")}`,
      amount !== null && dollars(amount),
    ]),
    order.subtotal !== null && `Subtotal ${dollars(order.subtotal)}`,
    ...order.charges.map(({ label, amount }) => `${label} ${dollars(amount)}`),
    order.total !== null && `Grand total ${dollars(order.total)}`,
    ...order.payments.map(({ label, cardLastFour, amount }) =>
      [
        label,
        cardLastFour &&
          !label.includes(cardLastFour) &&
          `ending in ${cardLastFour}`,
        amount !== null && dollars(amount),
      ]
        .filter(Boolean)
        .join(" "),
    ),
    ...order.refunds.map(({ label, amount }) => `${label} ${dollars(amount)}`),
    ...order.tenderNotes,
    ...order.warnings,
  ]
    .filter(Boolean)
    .join("\n");

/** The claim an agent makes that reads the page as the second reader does. */
const claimOf = (order: BrowserExtractedOrder) => ({
  ...pick(order, [
    "orderedAt",
    "currency",
    "total",
    "subtotal",
    "tenderNotes",
    "tender",
    "confidence",
    "warnings",
  ]),
  orderId: order.orderId || null,
  lines: order.lines.map((line) =>
    pick(line, ["title", "quantity", "unit", "unitPrice", "amount"]),
  ),
  charges: order.charges.map((charge) =>
    pick(charge, ["kind", "label", "amount"]),
  ),
  payments: order.payments.map((payment) =>
    pick(payment, ["tender", "label", "amount", "cardLastFour"]),
  ),
  refunds: order.refunds.map((refund) => pick(refund, ["label", "amount"])),
  answers: YES,
});

/**
 * Capture's endpoint, with every order Run it starts worked off at once, as Pi
 * does. The page sent also prints what `read` gives for its address. The Run
 * then claims that order of its own stored page through `itemizePurchase`,
 * whose second reader gives the same. It answers what the clip and the Run came
 * to together. Every other answer is Capture's own, so a test sees both what
 * never starts a Run and what one leaves behind.
 */
export function bookingCaptureHandlers(
  db: Database,
  {
    read,
    ...readers
  }: {
    read: (page: { pageUrl: string }) => Promise<BrowserExtractedOrder | null>;
  } & Parameters<typeof captureDepsForDatabase>[1],
  options: Parameters<typeof captureDepsForDatabase>[2],
) {
  const endpoint = createCaptureHandlers(
    captureDepsForDatabase(db, readers, options),
  );
  const q = repositoryQueries(db);

  /** The Run and page that admission stored, and never what was sent. */
  async function stored(runShortcode: string) {
    const [started] = await q
      .select()
      .from(run)
      .where(eq(run.shortcode, runShortcode));
    const [seed] = await q
      .select()
      .from(browserAgentCommand)
      .where(eq(browserAgentCommand.runId, started!.id));
    return {
      runId: started!.id,
      generation: started!.dispatchEventId!,
      input: started!.input as {
        authority: "member" | "passive";
        fingerprint: string;
        targetGrantId: string;
      },
      seed: seed!,
      actor: buildActorContext(started!.actorUserId, "mcp", {
        writeSource: "pi_repair",
      }),
    };
  }

  async function work(
    order: BrowserExtractedOrder,
    out: BrowserClipOut,
  ): Promise<BrowserClipOut> {
    const { runId, generation, seed, actor } = await stored(out.runShortcode!);
    const refused = (...reviewReasons: string[]): BrowserClipOut => ({
      ...out,
      stage: "needs_review",
      deduped: false,
      entity: null,
      reviewReasons,
    });
    const request = itemizePurchaseRequest.safeParse({
      requestKey: "items",
      pageRef: await browserPageReference(seed.id),
      order: claimOf(order),
    });
    if (!request.success) return refused("invalid_claim");

    // Only watched: the tool's answer has neither the reasons nor the counts.
    const matching = vi.spyOn(matcher, "matchSavedOrder");
    const enriching = vi.spyOn(orderEnrichment, "enrichOrderLines");
    try {
      const result = await itemizePurchase(
        db,
        actor,
        (locked, write) =>
          withTransactionDatabase(locked, (tx) =>
            write(tx, { runId, generation }),
          ),
        request.data,
        {
          read: async () => ({
            order: { ...order, answers: YES },
            model: "synthetic-reader",
          }),
        },
      );
      const match = matching.mock.settledResults.at(-1);
      const found = match?.type === "fulfilled" ? match.value : null;
      const enriched = enriching.mock.settledResults.at(-1);
      const isKnown = found?.kind === "repeated" || found?.kind === "enrich";
      if (result.status === "refused" && !isKnown) {
        if (result.reason === "account_conflict")
          throw new ClipRefusal(result.reason, result.detail);
        return refused(
          ...(found?.reviewReasons.length
            ? found.reviewReasons
            : [result.reason]),
        );
      }
      const shortcode =
        result.status === "refused"
          ? found!.purchaseShortcode!
          : result.purchaseShortcode;
      const [booked] = await q
        .select({ id: purchase.id })
        .from(purchase)
        .where(eq(purchase.shortcode, shortcode));
      const states = await readPurchaseStates(db, [booked!.id]);
      return {
        ...out,
        stage:
          found?.kind === "enrich" ? "updated" : states.get(booked!.id)!.stage,
        deduped:
          found?.kind === "repeated" ||
          (result.status === "applied" && result.replayed),
        entity: { kind: "purchase", shortcode, title: null },
        reviewReasons: [],
        ...(enriched?.type === "fulfilled" && {
          enrichment: enriched.value,
          attachedMedia: enriched.value.attachedMedia,
        }),
      };
    } finally {
      matching.mockRestore();
      enriching.mockRestore();
    }
  }

  return {
    ...endpoint,
    /** What the matcher alone keeps of a Run's stored page, for an order that no
     * claim gets as far with. It holds or records nothing, and never books. */
    match: async (
      runShortcode: string | undefined,
      order: BrowserExtractedOrder,
    ) => {
      const { runId, input, seed, actor } = await stored(runShortcode!);
      const [grant] = await q
        .select()
        .from(browserCompanionGrant)
        .where(eq(browserCompanionGrant.id, input.targetGrantId));
      return matcher.matchSavedOrder(
        db,
        actor,
        {
          grantId: grant!.id,
          member: {
            userId: actor.userId,
            ledgerPartyId: grant!.ledgerPartyId,
          },
        },
        {
          authority: input.authority,
          fingerprint: input.fingerprint,
          page: seed.observation as BrowserCommandObservation,
          printedCards: order.payments.flatMap((p) =>
            p.cardLastFour ? [p.cardLastFour] : [],
          ),
          order,
          runId,
        },
      );
    },
    clip: {
      ...endpoint.clip,
      POST: async (context: Parameters<typeof endpoint.clip.POST>[0]) => {
        const clip = (await context.request.clone().json()) as BrowserClipInput;
        const order = clip.destination === "order" ? await read(clip) : null;
        if (!order) return endpoint.clip.POST(context);
        const compactText = [clip.compactText, receiptText(order)]
          .filter(Boolean)
          .join("\n");
        const response = await endpoint.clip.POST({
          ...context,
          request: new Request(context.request, {
            method: "POST",
            body: JSON.stringify({ ...clip, compactText }),
          }),
        });
        if (!response.ok) return response;
        const out = (await response.clone().json()) as BrowserClipOut;
        if (!out.runShortcode) return response;
        try {
          return Response.json(await work(order, out));
        } catch (error) {
          if (!(error instanceof ClipRefusal)) throw error;
          const { code, message } = error;
          return Response.json({ error: code, message }, { status: 409 });
        }
      },
    },
  };
}
