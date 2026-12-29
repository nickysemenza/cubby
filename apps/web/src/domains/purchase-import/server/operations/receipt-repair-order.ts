import { buildActorContext, type ActorContext } from "@cubby/schemas/context";
import type {
  ProductId,
  PurchaseId,
  PurchaseShortcode,
  VendorId,
  RunId,
} from "@cubby/schemas/identifiers";
import { mailEvent } from "@cubby/schemas/mailbox-research";
import type {
  PreparePurchaseImportInput,
  commitPurchaseImportOut,
} from "@cubby/schemas/purchase-import";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { z } from "zod";

import type { RetainedMail } from "~/domains/mail/server/repo/retained-mail";
import { snapshotCreatedProducts } from "~/domains/product/server/repo/repair-products";
import {
  householdShopRepair,
  householdShopVendorProof,
} from "~/domains/purchase-import/server/repo/receipt-repair-seller";
import { printedOrderDate } from "~/domains/purchase-money/server/policy/order-booking";
import { completeAssignment } from "~/domains/purchase-money/server/policy/payment-match";
import { orderEventKey } from "~/domains/purchase-money/server/repo/order-evidence";
import { normalizeOrderKey } from "~/domains/purchase-money/server/repo/order-identity";
import { normalizedOrderIdSql } from "~/domains/purchase-money/server/repo/order-identity-sql";
import {
  fittingCharge,
  readOrderReviewCandidates,
} from "~/domains/purchase-money/server/repo/order-purchase-review";
import type { readOrderSettlement } from "~/domains/purchase-money/server/repo/order-purchase-settlement";
import {
  loadItemizationGraph,
  newItemizationRef,
  recordItemization,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import { isUneditedBankLump } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { mailProofVendor } from "~/domains/purchase-money/server/repo/sender-vendors";
import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import { senderDoubt } from "~/domains/retailer-capture/server/policy/mail-authentication";
import { printedOrderIds } from "~/domains/retailer-capture/server/policy/printed-order";
import { ownedByReceipt } from "~/domains/retailer-capture/server/repo/purchase-scope";
import { INVESTIGATION_GMAIL_CANDIDATE } from "~/domains/run/server/repo/run-operation";
import { linkShipmentFromSources } from "~/domains/shipment/server/repo/evidence-intake";
import {
  linkShopOrderPurchase,
  relinkUnlinkedShopOrder,
} from "~/domains/shop/server/operations/order-relink";
import {
  normalizeEvidenceText,
  orderCitationError,
  printsProvisionalTotal,
} from "~/lib/evidence-text";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { unwithdrawnMailEventSql } from "~/server/db/helpers/mail-event";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  email,
  entityExternalId,
  expense,
  orderMailEvent,
  purchase,
  runOperation,
  shipment,
  shopOrder,
  sourceOrderObservation,
} from "~/server/db/schema";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

import {
  printsOrderNumber,
  receiptCitationError,
} from "../policy/mail-order-proof";
import type { PurchaserProof } from "../policy/purchaser-evidence";
import { mailReadContent } from "../repo/gmail/read-content";
import type { ImportScope } from "../repo/import-scope";
import { extractMailKeys } from "../repo/mail-rule-evidence";
import {
  loadReceiptRepairHandoff,
  receiptRepairRefused,
  targetHasPurchase,
  type ReceiptRepairHandoff,
} from "../repo/receipt-repair-handoff";
import type { ReceiptRepairUndo } from "../repo/receipt-repair-receipt";
import { previewImportUndo } from "../repo/undo-import";
import { mailHasReversal } from "../service/mail-import-rule";

/** Refuse anything but the complete, priced original this repair acquired. */
export function assertReceiptRepairOrder(
  repair: ReceiptRepairHandoff,
  vendorId: VendorId | null,
  {
    source,
    extraction,
    distinctFromPurchases,
  }: PreparePurchaseImportInput["orders"][number],
  mail: RetainedMail | null | undefined,
) {
  const { candidate, scope } = repair;
  const content = mail ? mailReadContent(mail.content, {}) : null;
  const body = [content?.preheader, content?.bodyText]
    .filter(Boolean)
    .join("\n");
  const extracted = extraction.candidate;
  if (
    !mail ||
    !content ||
    content.truncated ||
    content.nextByteOffset !== null ||
    distinctFromPurchases?.length ||
    source.kind !== "mail_message" ||
    source.externalKey !==
      `gmail:${candidate.mailboxId}:${candidate.messageId}` ||
    source.checksum !== candidate.checksum ||
    extraction.status !== "ready" ||
    extraction.browserReviewHold ||
    (scope.vendorId && scope.vendorId !== vendorId) ||
    !extracted ||
    (extracted.sourceEvent ?? "confirmation") !== "confirmation" ||
    !extracted.lines.some((line) => line.lineKind === "principal") ||
    extracted.lines.length > 25 ||
    extracted.lines.some((line) => line.amount === null) ||
    extracted.currency !== "USD" ||
    extracted.printedGrandTotal === null ||
    extracted.printedGrandTotal <= 0 ||
    extracted.shipments?.length ||
    mailHasReversal(mail.subject, body) ||
    printsProvisionalTotal(body)
  )
    throw receiptRepairRefused(
      "This repair requires the complete, priced original of its one verified order.",
    );
  assertReceiptRepairIdentity(repair, extracted.orderId);
  const text = [mail.subject, body].filter(Boolean).join("\n");
  if (!repair.orderKey) {
    const number = normalizeOrderKey(extracted.orderId ?? "");
    const keys = extractMailKeys({
      sender: mail.sender,
      subject: mail.subject,
      text: body,
      links: content.links.map(({ href }) => href),
    });
    const printed = keys.orderKeys.filter((key) =>
      printsOrderNumber(key, text, keys.trackingKeys),
    );
    const hasLabeledOrder = printedOrderIds(text.toLowerCase()).some((key) =>
      printed.includes(normalizeOrderKey(key)),
    );
    if (number ? !printed.includes(number) : hasLabeledOrder)
      throw receiptRepairRefused("Use an order number printed on the receipt.");
  }
  const citationError = orderCitationError(extracted, text);
  if (citationError) throw receiptRepairRefused(citationError);
  const receiptError = receiptCitationError(extracted, content.bodyText ?? "");
  if (receiptError) throw receiptRepairRefused(receiptError);
}

/** Refuse what the order would book under, once stored order numbers and member
 * choices are applied. A distinct choice stores an identity decision on the
 * other Purchase, which this repair's undo cannot take back. */
export function assertReceiptRepairIdentity(
  { orderKey, scope, candidate }: ReceiptRepairHandoff,
  orderId: string | null | undefined,
  distinctFromPurchases: readonly string[] = [],
) {
  const number = normalizeOrderKey(orderId ?? "") || null;
  const known = orderKey
    ? []
    : scope.anchors.filter(({ kind }) => kind === "order");
  if (
    (orderKey && number !== orderKey) ||
    (!orderKey &&
      candidate.root.kind === "receipt" &&
      candidate.anchor.kind === "order" &&
      normalizeOrderKey(candidate.anchor.value) !== number) ||
    (!orderKey &&
      known.length &&
      !known.some(({ value }) => normalizeOrderKey(value) === number))
  )
    throw receiptRepairRefused(
      "This order would book under another number than the acquired receipt.",
    );
  if (distinctFromPurchases.length)
    throw receiptRepairRefused(
      "This receipt was marked distinct from another Purchase, which this repair cannot undo.",
    );
}

/** Checked at prepare and again at commit: a reversal can arrive in between. */
export async function assertNoReceiptReversal(
  db: Database,
  repair: ReceiptRepairHandoff,
  vendorId: VendorId | null,
  number: string | null | undefined,
) {
  const orderKey = normalizeOrderKey(number ?? "") || null;
  const vendors = vendorId
    ? [vendorId, ...(await loadSiblingVendorIds(db, vendorId))]
    : [];
  const { generation, senderDomain, senderKey } = repair.candidate;
  const orderDigest =
    orderKey && (await sha256Hex(`${generation}:order:${orderKey}`));
  const sameSender = or(
    senderDomain
      ? sql`${runOperation.result}->>'senderDomain' = ${senderDomain}`
      : undefined,
    senderKey
      ? sql`${runOperation.result}->>'senderKey' = ${senderKey}`
      : undefined,
  );
  const relevantReversal = or(
    orderKey
      ? sql`(${runOperation.result}#>>'{anchor,kind}' = ${"order"}
      AND ${normalizedOrderIdSql(sql`${runOperation.result}#>>'{anchor,value}'`)} = ${orderKey})`
      : undefined,
    orderDigest
      ? sql`(${runOperation.result}->'reversalOrderDigests') ? ${orderDigest}`
      : undefined,
    and(
      sameSender ?? sql`false`,
      orderDigest
        ? sql`coalesce(jsonb_array_length(${runOperation.result}->'reversalOrderDigests'), 0) = 0`
        : undefined,
    ),
  );
  const q = getDb(db);
  const reversals = await Promise.all([
    q
      .select({ id: runOperation.id })
      .from(runOperation)
      .where(
        and(
          eq(runOperation.runId, repair.parentRunId),
          eq(runOperation.kind, INVESTIGATION_GMAIL_CANDIDATE),
          eq(runOperation.state, "completed"),
          sql`${runOperation.result}->>'generation' = ${repair.candidate.generation}`,
          sql`${runOperation.result}->>'reversal' = 'true'`,
          relevantReversal,
        ),
      )
      .limit(1),
    orderKey && vendors.length
      ? q
          .select({ id: sourceOrderObservation.id })
          .from(sourceOrderObservation)
          .where(
            and(
              inArray(sourceOrderObservation.vendorId, vendors),
              sql`${normalizedOrderIdSql(sql`${sourceOrderObservation.extraction}#>>'{candidate,orderId}'`)} = ${orderKey}`,
              sql`${sourceOrderObservation.extraction}#>>'{candidate,sourceEvent}' IN (${mailEvent.enum.cancelled}, ${mailEvent.enum.refunded})`,
            ),
          )
          .limit(1)
      : [],
    orderKey
      ? q
          .select({ id: orderMailEvent.id })
          .from(orderMailEvent)
          .innerJoin(email, eq(email.orderMailId, orderMailEvent.orderMailId))
          .where(
            and(
              inArray(email.ledgerPartyId, [
                repair.member.ledgerPartyId,
                repair.original.ledgerPartyId,
              ]),
              notDeleted(email),
              isNull(orderMailEvent.supersededAt),
              unwithdrawnMailEventSql(sql`${orderMailEvent.id}`),
              inArray(orderMailEvent.event, [
                mailEvent.enum.cancelled,
                mailEvent.enum.refunded,
              ]),
              sql`${normalizedOrderIdSql(orderMailEvent.orderId)} = ${orderKey}`,
            ),
          )
          .limit(1)
      : [],
  ]);
  if (reversals.some((found) => found.length))
    throw receiptRepairRefused(
      "A known cancellation or refund conflicts with this receipt.",
    );
}

/** A direct household receipt must authenticate the Vendor of the pinned booking. */
export async function assertDirectHouseholdReceiptSeller(
  db: Database,
  repair: ReceiptRepairHandoff,
  mail: RetainedMail,
  vendorId: VendorId | null,
) {
  if (!repair.scope.householdReceipt || householdShopRepair(repair)) return;
  const content = mailReadContent(mail.content, {});
  const proof = await mailProofVendor(db, mail);
  if (
    senderDoubt(mail, content.bodyText ?? "") ||
    !vendorId ||
    (proof?.vendor.id !== vendorId &&
      proof?.promotedSiblingVendor?.id !== vendorId)
  )
    throw receiptRepairRefused(
      "The direct receipt must authenticate the seller of the household Purchase.",
    );
}

/**
 * A numberless receipt can reuse a single visible booking. An itemized booking
 * needs the same seller, order day, total and priced merchandise. For a
 * household bank placeholder, verify the posting before the writer replaces it.
 */
export async function numberlessReceiptPurchase(
  db: Database,
  repair: ReceiptRepairHandoff,
  vendorId: VendorId,
  mail: RetainedMail,
  receipt: ExtractedOrderCandidate,
  requested?: PurchaseShortcode | null,
  verifiedShopDay?: string | null,
): Promise<PurchaseShortcode | undefined> {
  const date = receipt.orderedAt
    ? printedOrderDate(receipt.orderedAt)
    : verifiedShopDay;
  if (!date || receipt.printedGrandTotal === null)
    throw receiptRepairRefused(
      "An order without a number needs a printed date and final total.",
    );
  const fromShop = householdShopRepair(repair);
  const seller = fromShop
    ? await householdShopVendorProof(db, repair, mail)
    : await mailProofVendor(db, mail);
  const sellerMatches =
    seller?.vendor.id === vendorId ||
    (seller &&
      "promotedSiblingVendor" in seller &&
      seller.promotedSiblingVendor?.id === vendorId);
  if (!sellerMatches)
    throw receiptRepairRefused(
      "The original must verify the seller of an order without a number.",
    );
  const totalMinor = moneyToMinor(receipt.printedGrandTotal);
  const leads = await readOrderReviewCandidates(
    db,
    {
      ledgerPartyId: mail.ledgerPartyId,
      vendorId,
      mailboxId: mail.mailboxId,
      messageId: mail.messageId,
      threadId: mail.threadId,
      receivedAt: mail.receivedAt,
    },
    {
      lumpAmount: receipt.printedGrandTotal,
      receipt: {
        date,
        cited: false,
        orderId: null,
        totalMinor,
        lineAmountsMinor: receipt.lines.flatMap(({ amount }) =>
          amount === null ? [] : [moneyToMinor(amount)],
        ),
      },
    },
  );
  const codes = [...new Set(leads.map(({ id }) => id))];
  if (!codes.length && !requested) return undefined;
  const ambiguous = () =>
    receiptRepairRefused(
      codes.length
        ? `${codes.join(", ")} may already hold this receipt. Which Purchase does this receipt belong to?`
        : "The selected Purchase does not match the receipt.",
    );
  const [code, rival] = codes;
  if (!code || rival || (requested && code !== requested)) throw ambiguous();

  if (
    repair.scope.householdReceipt &&
    leads.some(
      (lead) =>
        lead.basis === "statement_lump" && (fromShop || lead.date === date),
    )
  ) {
    const booking = await fittingCharge(db, {
      mail,
      vendorId,
      code,
      date,
      totalMinor,
      orderId: null,
      memberChose: false,
      provenReceiptVendorId: vendorId,
    });
    if (!booking || !(await isUneditedBankLump(db, booking, false)))
      throw ambiguous();
    return code;
  }

  const q = getDb(db);
  const [target] = await q
    .select({ id: purchase.id })
    .from(purchase)
    .where(
      and(
        eq(purchase.shortcode, code),
        eq(purchase.vendorId, vendorId),
        eq(purchase.date, date),
        sql`coalesce(${purchase.statedTotal}, (
          select coalesce(sum(${expense.cost}), 0) from ${expense}
          where ${expense.purchaseId} = ${purchase.id}
            and ${expense.future} = false and ${notDeleted(expense)}
        )) = ${totalMinor}`,
        notDeleted(purchase),
        ownedByReceipt({
          ...repair.member,
          ledgerPartyId: repair.purchaserPartyId,
        }),
      ),
    );
  if (!target) throw ambiguous();
  const lines = await q
    .select({
      title: expense.name,
      amount: expense.cost,
      quantity: expense.productQuantity,
    })
    .from(expense)
    .where(
      and(
        eq(expense.purchaseId, target.id),
        eq(expense.lineKind, "principal"),
        eq(expense.future, false),
        notDeleted(expense),
      ),
    );
  const lineKey = (title: string | null, amount: bigint | null) =>
    JSON.stringify([
      normalizeEvidenceText(title ?? "").toLowerCase(),
      amount?.toString(),
    ]);
  const printed = receipt.lines
    .filter(({ lineKind }) => lineKind === "principal")
    .map(({ title, amount, quantity }) => ({
      key: lineKey(title, amount === null ? null : moneyToMinor(amount)),
      quantity: quantity ?? 1,
    }));
  const matches = lines.map(({ title, amount, quantity }) =>
    printed.flatMap((line, index) =>
      line.key === lineKey(title, amount) &&
      (quantity === null || quantity === line.quantity)
        ? [index]
        : [],
    ),
  );
  if (lines.length !== printed.length || !completeAssignment(matches))
    throw ambiguous();
  return code;
}

/** Link the initiating record, and return what an undo must put back. */
async function linkReceiptRepairTarget(
  db: Database,
  repair: ReceiptRepairHandoff,
  purchaseId: PurchaseId,
  purchaseShortcode: string,
  orderNumber: string | null,
): Promise<ReceiptRepairUndo["before"]> {
  const q = getDb(db);
  const { target } = repair;
  const linked = async () => {
    const [shops, aliases] = await Promise.all([
      q
        .select({ id: shopOrder.id })
        .from(shopOrder)
        .where(
          and(
            eq(shopOrder.linkedPurchaseId, purchaseId),
            notDeleted(shopOrder),
          ),
        ),
      q
        .select({ id: entityExternalId.id })
        .from(entityExternalId)
        .where(
          and(
            eq(entityExternalId.entityId, purchaseId),
            eq(entityExternalId.entityKind, "purchase"),
            notDeleted(entityExternalId),
          ),
        ),
    ]);
    return {
      shops: shops.map(({ id }) => id),
      aliases: aliases.map(({ id }) => id),
    };
  };
  const prior = await linked();
  let before: Pick<ReceiptRepairUndo["before"], "shipment" | "shopOrder"> = {};
  if (target.entity === "shipment") {
    const [row] = await q
      .select({
        id: shipment.id,
        orderId: shipment.orderId,
        purpose: shipment.purpose,
        purchaseId: shipment.purchaseId,
      })
      .from(shipment)
      .where(and(eq(shipment.shortcode, target.id), notDeleted(shipment)));
    if (row && !row.purchaseId) {
      before = { shipment: row };
      // A contextual email hit says nothing about this parcel's merchant
      // order number. Follow only links independently proved by fulfillment.
      const orderKeys =
        orderNumber && repair.candidate.root.kind !== "receipt"
          ? [orderNumber]
          : [];
      await linkShipmentFromSources(db, row, orderKeys);
    }
  } else if (target.entity === "shopOrder") {
    const [row] = await q
      .select({
        id: shopOrder.id,
        vendorId: shopOrder.vendorId,
        purchaseId: shopOrder.linkedPurchaseId,
      })
      .from(shopOrder)
      .where(
        and(
          eq(shopOrder.shortcode, target.id),
          eq(shopOrder.ledgerPartyId, repair.purchaserPartyId),
          notDeleted(shopOrder),
        ),
      );
    if (row && !row.purchaseId) {
      before = { shopOrder: row };
      if (repair.orderKey)
        await relinkUnlinkedShopOrder(db, row.id, purchaseId);
      else await linkShopOrderPurchase(db, target.id, purchaseShortcode);
    }
  }
  if (!(await targetHasPurchase(db, target, purchaseId)))
    throw receiptRepairRefused(
      "The verified order could not be linked uniquely to the initiating record.",
    );
  const now = await linked();
  return {
    ...before,
    linkedShopIds: now.shops.filter((id) => !prior.shops.includes(id)),
    addedAliasIds: now.aliases.filter((id) => !prior.aliases.includes(id)),
  };
}

type Observation = typeof sourceOrderObservation.$inferSelect;

export async function assertReceiptRepairUndo(
  db: Database,
  repair: ReceiptRepairHandoff | null,
  result: z.output<typeof commitPurchaseImportOut>,
) {
  if (!repair) return;
  const { member } = repair;
  const code = result.items[0]?.purchaseId;
  const inverse =
    code &&
    (await previewImportUndo(
      db,
      buildActorContext(member.userId, "mcp"),
      member.ledgerPartyId,
      code,
    ));
  if (
    !inverse ||
    inverse.runId !== result.runId ||
    inverse.operationId !== result.operationId
  )
    throw receiptRepairRefused(
      "This receipt could not be committed with an available undo.",
    );
}

export async function receiptRepairForImport(
  db: Database,
  scope: ImportScope,
  actor: ActorContext,
  orderCount: number,
) {
  if (scope.purpose !== "mail_import") return null;
  const repair = await loadReceiptRepairHandoff(db, scope.runId);
  if (repair && (actor.runId !== scope.runId || orderCount !== 1))
    throw receiptRepairRefused(
      "Only the repair's Mail Run may book its one verified order.",
    );
  return repair;
}

export function assertReceiptRepairPurchaser(
  { purchaserPartyId }: ReceiptRepairHandoff,
  proof: PurchaserProof | null,
) {
  if (!proof || !("basis" in proof))
    throw receiptRepairRefused(
      "The original must establish the order’s purchaser.",
    );
  if (proof.partyId !== purchaserPartyId)
    throw receiptRepairRefused(
      "The evidence names a different purchaser from the initiating record.",
    );
}

/** The matched Purchase as it stands before this receipt settles into it. */
export async function readReceiptRepairReuse(
  db: Database,
  repair: ReceiptRepairHandoff | null,
  purchaseId: PurchaseId | null | undefined,
  observation: Observation | undefined,
) {
  if (!repair || !purchaseId || !observation) return null;
  const key = orderEventKey(observation);
  const subjects = [key, `purchaseEvent:${key}`, `purchase:${purchaseId}`];
  return {
    id: purchaseId,
    subjects,
    before: await loadItemizationGraph(db, purchaseId, subjects),
  };
}

/** Link the initiating record and record how to undo the one settled order. */
export async function recordReceiptRepair(
  db: Database,
  actor: ActorContext,
  repair: ReceiptRepairHandoff | null,
  input: {
    items: Awaited<ReturnType<typeof readOrderSettlement>>["items"];
    purchases: readonly { id: PurchaseId; shortcode: string }[];
    observations: readonly Observation[];
    reuse: Awaited<ReturnType<typeof readReceiptRepairReuse>>;
    bookedFill?: {
      purchaseId: PurchaseId;
      receiptRef: ReceiptRepairUndo["receiptRef"];
      itemCount: number;
    };
    createdProductIds: readonly ProductId[];
    extractionRevision?: string;
    operationId: string;
    runId: RunId;
  },
) {
  if (!repair) return undefined;
  const { items, reuse, bookedFill, operationId, runId } = input;
  const { candidate, original } = repair;
  const [item] = items;
  const created = item?.outcome === "created";
  const reached = input.purchases.find(
    (row) => row.shortcode === item?.purchaseId,
  );
  const observation = input.observations.find(
    (row) => row.emailId === original.emailId,
  );
  if (
    items.length !== 1 ||
    !item ||
    !reached ||
    !observation ||
    !(
      created ||
      ((reuse?.id === reached.id || bookedFill?.purchaseId === reached.id) &&
        ["updated", "replayed"].includes(item.outcome))
    )
  )
    throw receiptRepairRefused(
      "The order conflicts with an existing booking or needs changes outside this repair's undo.",
    );
  let booked: Pick<ReceiptRepairUndo, "receiptRef" | "reused" | "itemCount">;
  if (bookedFill)
    booked = {
      receiptRef: bookedFill.receiptRef,
      reused: true,
      itemCount: bookedFill.itemCount,
    };
  else if (created || !reuse)
    booked = {
      receiptRef: newItemizationRef(),
      reused: false,
      itemCount: await getDb(db).$count(
        expense,
        and(eq(expense.purchaseId, reached.id), notDeleted(expense)),
      ),
    };
  else {
    const after = await loadItemizationGraph(db, reached.id, reuse.subjects);
    const digest = await sha256Hex(
      canonicalJson(jsonSnapshot.parse(observation.extraction)),
    );
    const receipt = await recordItemization(db, actor, {
      runId,
      requestKey: operationId,
      requestDigest: digest,
      pageRef: null,
      commandId: null,
      mail: {
        emailId: original.emailId,
        checksum: candidate.checksum,
        imported: true,
        reuseExistingOrder: true,
      },
      claimModel: null,
      readerModel: input.extractionRevision ?? "mail-extraction",
      readingDigest: digest,
      includedDiscount: null,
      generation: candidate.generation,
      observationId: observation.id,
      effectiveVendorId: observation.vendorId,
      createdExpenseIds: after.expenses
        .filter(({ id }) => !reuse.before.expenses.some((row) => row.id === id))
        .map(({ id }) => id),
      closedReviews: [],
      heldCopies: [],
      joined: null,
      orderSubjects: reuse.subjects,
      purchaseId: reached.id,
      before: reuse.before,
      after,
    });
    if (!receipt)
      throw receiptRepairRefused(
        "This order would change an existing Purchase in a way its inverse cannot restore.",
      );
    booked = {
      receiptRef: receipt.receiptRef,
      reused: true,
      itemCount: receipt.createdExpenseIds.length,
    };
  }
  return {
    before: await linkReceiptRepairTarget(
      db,
      repair,
      reached.id,
      reached.shortcode,
      observation.extraction.candidate?.orderId ?? null,
    ),
    ...(input.createdProductIds.length && {
      madeProducts: await snapshotCreatedProducts(db, input.createdProductIds),
    }),
    emailId: original.emailId,
    observationId: observation.id,
    checksum: candidate.checksum,
    ...(repair.scope.householdReceipt && {
      purchaserPartyId: repair.purchaserPartyId,
    }),
    ...booked,
  };
}
