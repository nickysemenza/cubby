import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  parseShortcodeFor,
  type UserId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import type { MessageIntakeEntityRef } from "@cubby/schemas/message-intake";
import { ingestRetailerCaptureInput } from "@cubby/schemas/retailer-capture";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { and, inArray } from "drizzle-orm";

import { createMealWithEntityId } from "~/domains/meal/server/repo/crud";
import {
  isReceiptBooked,
  readEarlierBoundPurchase,
  readRecordedOrder,
} from "~/domains/message-intake/server/repo/receipt-booking";
import { receiptsReferencing } from "~/domains/message-intake/server/repo/receipt-queries";
import {
  extractToastReceiptUrl,
  mealKindFor,
  mealTypeFor,
  parseToastReceiptMarkdown,
  toastPurchaseLines,
  verifyCentConservation,
} from "~/domains/message-intake/server/repo/toast-receipt-parser";
import { toastVendorsHoldingCharge } from "~/domains/message-intake/server/repo/toast-vendor-match";
import {
  extractToastReceiptWithLlm,
  type MessageIntakeExtractors,
} from "~/domains/message-intake/server/service/llm-extractors";
import type {
  HandlerOutcome,
  MessageSource,
} from "~/domains/message-intake/server/service/shipment-handler";
import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import {
  findOrCreateVendor,
  findVendorCompactCollisions,
  readVendorById,
  resolveVendorNames,
  updateVendor,
  vendorIdentityMatches,
} from "~/domains/vendor/server/repo/vendor";
import { householdLocalDate } from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import { fetchPageMarkdownWithBrowserFallback } from "~/server/clients/scraper";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { meal, type sourceOrderObservation } from "~/server/db/schema";
import { AppError } from "~/server/errors/app-error";
import { lookupEntityReferences } from "~/server/generic/shortcode/repo/shortcode-resolver";

export type ToastReceiptDeps = {
  fetchPage?: typeof fetchPageMarkdownWithBrowserFallback;
  extractors?: MessageIntakeExtractors;
};

export type ToastReceiptOutcome = HandlerOutcome & {
  parserStage: "receipt_fetch" | "llm";
};

/**
 * Fetch a Toast receipt a text linked, book it as a Purchase and log the Meal.
 *
 * The capture is keyed by the receipt token (`orderLocator`), never by Toast's
 * repeating check number, and settled at once so the Purchase exists before
 * the Meal names it. The Meal carries only date, restaurant and meal type: a
 * shared check never writes one member's food entries.
 */
export async function importToastReceipt(
  db: Database,
  source: MessageSource & {
    ledgerPartyId: string;
    existingRefs: readonly MessageIntakeEntityRef[];
  },
  deps: ToastReceiptDeps = {},
): Promise<ToastReceiptOutcome> {
  const link = extractToastReceiptUrl(source.content);
  if (!link)
    return {
      status: "failed",
      parserStage: "receipt_fetch",
      error: "No toasttab.com receipt link in the message.",
      summary: "Toast receipt link missing.",
    };
  // SAFETY: the receipt row stores the authenticated member's user id, written by imports.ingestMessage.
  const actor = buildActorContext(source.userId as UserId, "system");
  const page = await (deps.fetchPage ?? fetchPageMarkdownWithBrowserFallback)(
    link.url,
    { caller: "receipt_page", useBrowserFallback: true },
  );
  if (page.outcome !== "ok")
    return {
      status: "failed",
      parserStage: "receipt_fetch",
      error: `Receipt page unavailable (${page.reason}): ${page.detail}`.slice(
        0,
        1000,
      ),
      summary: "Toast receipt page could not be read.",
    };

  // The page reader first; the model when it reads nothing, or reads a
  // receipt that does not add up. Only a receipt conserving to the cent books.
  let parserStage: ToastReceiptOutcome["parserStage"] = "receipt_fetch";
  let receipt = parseToastReceiptMarkdown(page.markdown);
  let conserved = receipt ? verifyCentConservation(receipt) : null;
  if (!conserved?.ok) {
    parserStage = "llm";
    try {
      const read = await extractToastReceiptWithLlm(
        db,
        actor,
        page.markdown,
        deps.extractors,
      );
      if (read) {
        receipt = read;
        conserved = verifyCentConservation(read);
      }
    } catch (error) {
      if (!receipt)
        return {
          status: "failed",
          parserStage,
          error: `Model reading failed: ${getErrorMessage(error)}`.slice(
            0,
            1000,
          ),
          summary: "Toast receipt could not be read.",
        };
    }
  }
  if (!receipt || !conserved)
    return {
      status: "failed",
      parserStage,
      error: "The receipt page names no restaurant Cubby could verify.",
      summary: "Toast receipt could not be read.",
    };
  if (!conserved.ok)
    return {
      status: "failed",
      parserStage,
      error: conserved.detail,
      summary: `${receipt.restaurantName} receipt does not add up.`,
    };

  const orderedAt =
    receipt.orderDate ?? householdLocalDate(new Date(source.receivedAt));
  const resolved = await resolveToastVendor(db, receipt.restaurantName, {
    orderedAt,
    paidCents: conserved.totalCents,
    actor,
  });
  if (resolved.kind === "ambiguous")
    return {
      status: "unmatched",
      parserStage,
      candidates: resolved.candidates.map((id) => ({
        entity: "vendor" as const,
        id,
      })),
      summary: `"${receipt.restaurantName}" matches several Vendors; not guessing.`,
    };
  const vendorId = resolved.id;
  const vendorRow = await readVendorById(db, vendorId);
  const vendorCode = parseShortcodeFor("vendor", vendorRow.id);
  const statementLabel = `TST* ${receipt.restaurantName}`;
  const patch = {
    ...(!vendorRow.notes && receipt.streetAddress
      ? { notes: receipt.streetAddress }
      : {}),
    ...(!vendorRow.aliases.some(
      (alias) => alias.toLowerCase() === statementLabel.toLowerCase(),
    )
      ? { aliases: [...vendorRow.aliases, statementLabel] }
      : {}),
  };
  if (Object.keys(patch).length)
    await updateVendor(db, vendorCode, patch, actor);
  if (vendorRow.spendingProfile === "unspecified") {
    try {
      await updateVendor(
        db,
        vendorCode,
        { spendingProfile: "restaurant" },
        actor,
      );
    } catch (error) {
      // SILENT: a Vendor with Expense history reclassifies only through member review; the receipt still books.
      if (
        !(error instanceof AppError) ||
        error.reason !== "CONSTRAINT_VIOLATION"
      )
        throw error;
    }
  }

  // SAFETY: the id is the member's LedgerParty row, resolved by imports.ingestMessage; parseEntityId checked its shape.
  const ledgerPartyId = parseEntityId("ledgerParty", source.ledgerPartyId);
  const orderLocator = link.token.slice(0, 128);
  const intake = await ingestRetailerCapture(
    db,
    actor,
    ledgerPartyId,
    ingestRetailerCaptureInput.parse({
      orders: [
        {
          vendorId: vendorCode,
          source: { externalKey: `toast:${link.token}`.slice(0, 512) },
          orderId: null,
          orderLocator,
          orderedAt,
          merchant: receipt.restaurantName,
          currency: "USD",
          printedGrandTotal: conserved.totalCents / 100,
          lines: toastPurchaseLines(receipt),
          payments: receipt.cardSlip
            ? [
                {
                  amount: receipt.cardSlip.total,
                  tender: "card",
                  ...(receipt.payments[0]?.cardLastFour
                    ? { cardLastFour: receipt.payments[0].cardLastFour }
                    : {}),
                },
              ]
            : receipt.payments.map((payment) => ({
                amount: payment.amount,
                tender: payment.cardLastFour ? "card" : "unknown",
                ...(payment.cardLastFour
                  ? { cardLastFour: payment.cardLastFour }
                  : {}),
              })),
        },
      ],
    }),
    { route: "message_receipt" },
  );
  // The copy just recorded: a receipt sent again with a tip has an older one.
  const observation = await readRecordedOrder(
    db,
    intake.items[0]!.observationId,
  );
  if (!observation)
    return {
      status: "failed",
      parserStage,
      error: "The receipt capture left no order observation.",
      summary: `${receipt.restaurantName} receipt was not retained.`,
    };
  const totalMinor = BigInt(conserved.totalCents);
  const settled = await settleToastReceipt(db, observation, totalMinor, actor);
  if (!settled?.purchaseId)
    return {
      status: "failed",
      parserStage,
      error:
        settled?.error ??
        `Purchase settlement is ${settled?.status ?? "missing"}.`,
      summary: `${receipt.restaurantName} receipt did not book a Purchase.`,
    };
  const purchaseCode = (
    await lookupEntityReferences(db, "purchase", [settled.purchaseId])
  ).get(settled.purchaseId)?.id;
  if (!purchaseCode)
    return {
      status: "failed",
      parserStage,
      error: "The booked Purchase has no shortcode.",
      summary: `${receipt.restaurantName} receipt did not book a Purchase.`,
    };

  // A link texted again (a re-send, or a second member) names the Meal the
  // first text logged for this Purchase.
  let mealRef =
    source.existingRefs.find((ref) => ref.entity === "meal") ??
    (await loggedMealFor(db, purchaseCode));
  if (!mealRef) {
    const meal = await createMealWithEntityId(
      db,
      {
        date: orderedAt.slice(0, 10),
        name: receipt.restaurantName,
        mealType: mealTypeFor(receipt.orderDate, receipt.orderTime),
        mealKind: mealKindFor(receipt.diningOption),
      },
      actor,
    );
    mealRef = { entity: "meal", id: meal.output.id };
  }
  const total = formatCurrency(conserved.totalCents / 100, 2, {
    fixedCents: true,
  });
  const booked = await isReceiptBooked(db, {
    purchaseId: parseEntityId("purchase", settled.purchaseId),
    copy: observation,
    totalMinor,
  });
  return {
    status: "recorded",
    parserStage,
    entityRefs: [
      { entity: "vendor", id: vendorCode },
      { entity: "purchase", id: purchaseCode },
      mealRef,
    ],
    summary: booked
      ? `${receipt.restaurantName} · ${total} booked as a Purchase and a ${mealKindFor(receipt.diningOption).replace("_", " ")} Meal.`
      : `${receipt.restaurantName} · this receipt says ${total}, but the Purchase it belongs to differs. A matching bank charge updates it when it posts; one that already posted may have its own Purchase.`,
  };
}

/**
 * Settle the copy just recorded. A link sent again with another total stays
 * unlinked instead: the kernel applies it once a later bank charge proves it.
 */
async function settleToastReceipt(
  db: Database,
  observation: typeof sourceOrderObservation.$inferSelect,
  totalMinor: bigint,
  actor: ActorContext,
) {
  return withMoneyLock(db, async (tx) => {
    const earlier = await readEarlierBoundPurchase(tx, observation);
    if (
      earlier &&
      earlier.statedTotal !== null &&
      earlier.statedTotal !== totalMinor
    )
      return { purchaseId: earlier.id, status: "waiting", error: null };
    const [settled] = await settleOrderEvidence(tx, [observation], { actor });
    return settled;
  });
}

/**
 * The Vendor a Toast receipt books under. A name or alias that is the
 * restaurant's wins; otherwise the Vendor already holding the bank charge for
 * exactly this amount (Toast prints a location, "Senor Sisig - SF Mission",
 * where the statement said "Señor Sisig"); only then a new Vendor.
 */
async function resolveToastVendor(
  db: Database,
  restaurantName: string,
  charge: { orderedAt: string; paidCents: number; actor: ActorContext },
): Promise<
  { kind: "vendor"; id: VendorId } | { kind: "ambiguous"; candidates: string[] }
> {
  const named = await vendorIdentityMatches(db, {
    names: [restaurantName],
    website: null,
  });
  if (!named.length) {
    const holding = await toastVendorsHoldingCharge(db, {
      restaurantName,
      orderedAt: charge.orderedAt,
      paidCents: charge.paidCents,
    });
    const [only] = holding;
    if (holding.length === 1 && only)
      // SAFETY: the id is a live Vendor row's primary key, read by toastVendorsHoldingCharge.
      return {
        kind: "vendor",
        id: parseEntityId("vendor", only.id),
      };
    if (holding.length > 1)
      return {
        kind: "ambiguous",
        candidates: holding.map((row) => row.shortcode),
      };
  }
  try {
    return {
      kind: "vendor",
      id: await findOrCreateVendor(db, restaurantName, {
        website: null,
        actor: charge.actor,
      }),
    };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    const [[resolved], compact] = await Promise.all([
      resolveVendorNames(db, [restaurantName]),
      findVendorCompactCollisions(db, { names: [restaurantName] }),
    ]);
    const candidates = [
      ...new Set([
        ...(resolved?.candidates ?? []).map((candidate) => candidate.id),
        ...compact.map((row) => row.shortcode),
      ]),
    ];
    return {
      kind: "ambiguous",
      candidates,
    };
  }
}

/** The live Meal an earlier text's receipt logged for this Purchase. */
async function loggedMealFor(
  db: Database,
  purchaseCode: string,
): Promise<MessageIntakeEntityRef | undefined> {
  const earlier = await receiptsReferencing(db, {
    entity: "purchase",
    id: purchaseCode,
  });
  const codes = earlier.flatMap((row) =>
    (row.entityRefsJson ?? []).filter((ref) => ref.entity === "meal"),
  );
  if (!codes.length) return undefined;
  const [live] = await getDb(db)
    .select({ shortcode: meal.shortcode })
    .from(meal)
    .where(
      and(
        inArray(
          meal.shortcode,
          codes.map((ref) => ref.id),
        ),
        notDeleted(meal),
      ),
    )
    .limit(1);
  return live ? { entity: "meal", id: live.shortcode } : undefined;
}
