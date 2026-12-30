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
import { and, eq, sql } from "drizzle-orm";

import { createMealWithEntityId } from "~/domains/meal/server/repo/crud";
import {
  isReceiptBooked,
  readReceiptOrderObservation,
  resolveToastOrderLocator,
} from "~/domains/message-intake/server/repo/receipt-booking";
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
import { decisionActor } from "~/domains/purchase-money/server/repo/itemization-undo";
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
import { meal, messageIntakeReceipt } from "~/server/db/schema";
import {
  decision,
  decisionCurrentState,
} from "~/server/db/tables/field-provenance";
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
  const parsed = parseToastReceiptMarkdown(page.markdown);
  let reading = parsed
    ? { receipt: parsed, conserved: verifyCentConservation(parsed) }
    : null;
  let modelError: string | null = null;
  if (!reading?.conserved.ok) {
    parserStage = "llm";
    try {
      const read = await extractToastReceiptWithLlm(
        db,
        actor,
        page.markdown,
        deps.extractors,
      );
      if (read)
        reading = { receipt: read, conserved: verifyCentConservation(read) };
    } catch (error) {
      modelError = `Model reading failed: ${getErrorMessage(error)}`;
    }
  }
  if (!reading)
    return {
      status: "failed",
      parserStage,
      error: (modelError ?? "No verifiable reading of the receipt page.").slice(
        0,
        1000,
      ),
      summary: "Toast receipt could not be read.",
    };
  const { receipt, conserved } = reading;
  if (!conserved.ok)
    return {
      status: "failed",
      parserStage,
      error: (modelError
        ? `${conserved.detail} ${modelError}`
        : conserved.detail
      ).slice(0, 1000),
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
  const externalKey = `toast:${link.token}`;
  const orderLocator = await resolveToastOrderLocator(db, vendorId, link.token);
  if (orderLocator === null)
    return {
      status: "unmatched",
      parserStage,
      candidates: [],
      summary:
        "This Toast receipt shares a historical order locator with another source. Review the existing Purchase before retrying.",
    };
  await ingestRetailerCapture(
    db,
    actor,
    ledgerPartyId,
    ingestRetailerCaptureInput.parse({
      orders: [
        {
          vendorId: vendorCode,
          source: { externalKey },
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
  const observation = await readReceiptOrderObservation(db, {
    ledgerPartyId,
    vendorId,
    orderLocator,
    externalKey,
  });
  if (!observation)
    return {
      status: "failed",
      parserStage,
      error: "The receipt capture left no order observation.",
      summary: `${receipt.restaurantName} receipt was not retained.`,
    };
  const [settled] = await settleOrderEvidence(db, [observation], { actor });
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

  // Settlement's money lock covers the Meal, its durable Purchase assignment,
  // and the worker's receipt finalization in the same outer transaction.
  const mealSubject = `purchase:${settled.purchaseId}`;
  const storedMeal = await assignedToastMeal(db, mealSubject);
  let mealRef = storedMeal ?? (await loggedMealFor(db, purchaseCode));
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
  if (!storedMeal) {
    await getDb(db)
      .insert(decision)
      .values({
        ...decisionActor(actor),
        channel: "assignment",
        kind: "set",
        subject: mealSubject,
        slot: TOAST_MEAL,
        field: TOAST_MEAL,
        value: mealRef.id,
      });
  }
  const total = formatCurrency(conserved.totalCents / 100, 2, {
    fixedCents: true,
  });
  const booked = await isReceiptBooked(db, {
    purchaseId: parseEntityId("purchase", settled.purchaseId),
    copy: observation,
    totalMinor: BigInt(conserved.totalCents),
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
      : `${receipt.restaurantName} · this receipt says ${total}, but the Purchase it belongs to differs. A matching bank charge can update it; one that already posted may have its own Purchase.`,
  };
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
    if (!(error instanceof AppError) || error.reason !== "CONSTRAINT_VIOLATION")
      throw error;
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
    if (candidates.length === 0) throw error;
    return {
      kind: "ambiguous",
      candidates,
    };
  }
}

const TOAST_MEAL = "toast-receipt-meal";

async function assignedToastMeal(
  db: Database,
  subject: string,
): Promise<MessageIntakeEntityRef | undefined> {
  const state = decisionCurrentState;
  const [live] = await getDb(db)
    .select({ shortcode: meal.shortcode })
    .from(state)
    .innerJoin(
      meal,
      and(sql`${state.value} #>> '{}' = ${meal.shortcode}`, notDeleted(meal)),
    )
    .where(
      and(
        eq(state.subject, subject),
        eq(state.channel, "assignment"),
        eq(state.slot, TOAST_MEAL),
        eq(state.kind, "set"),
      ),
    );
  return live ? { entity: "meal", id: live.shortcode } : undefined;
}

/** The live Meal an earlier text's receipt logged for this Purchase. */
async function loggedMealFor(
  db: Database,
  purchaseCode: string,
): Promise<MessageIntakeEntityRef | undefined> {
  const mealEntity: MessageIntakeEntityRef["entity"] = "meal";
  const [live] = await getDb(db)
    .select({ shortcode: meal.shortcode })
    .from(messageIntakeReceipt)
    .innerJoin(
      meal,
      and(
        notDeleted(meal),
        sql`${messageIntakeReceipt.entityRefsJson} @> jsonb_build_array(jsonb_build_object('entity', ${mealEntity}::text, 'id', ${meal.shortcode}))`,
      ),
    )
    .where(
      and(
        eq(messageIntakeReceipt.status, "recorded"),
        sql`${messageIntakeReceipt.entityRefsJson} @> ${JSON.stringify([{ entity: "purchase", id: purchaseCode }])}::jsonb`,
      ),
    )
    .orderBy(meal.createdAt, meal.id)
    .limit(1);
  return live ? { entity: "meal", id: live.shortcode } : undefined;
}
