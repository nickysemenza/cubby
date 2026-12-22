import type { ActorContext } from "@cubby/schemas/context";
import type {
  ExpenseId,
  FinancialAccountId,
  LedgerPartyId,
  PurchaseId,
  VendorAccountId,
  VendorId,
} from "@cubby/schemas/identifiers";
import { minorToMoney, moneyToMinor } from "@cubby/schemas/values/money";
import { generateShortcode } from "@cubby/schemas/values/shortcode";
import * as Sentry from "@sentry/tanstackstart-react";
import { and, desc, eq, inArray, ne, or, sql } from "drizzle-orm";

import { classifyPurchaseExpenseSides } from "~/domains/financial-transaction/server/policy/expense-side";
import { orderEventKey } from "~/domains/purchase-money/server/policy/payment-keys";
import { attachResidualOrderPayments } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import {
  settleOrderEvidence,
  type SettleOrderOutcome,
} from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import {
  ensureStoredValueMovement,
  giftCardDebitKey,
  giftCardRefundKey,
  giftCardRefundKeyPrefix,
  receiptMovementsByKey,
  soleStoredValueAccount,
  type StoredValueMovementOutcome,
} from "~/domains/purchase-money/server/repo/stored-value-movement";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryQueries,
  repositoryTransaction,
} from "~/server/db/repository-access.boundary";
import {
  auditLog,
  decisionCurrentState,
  expense,
  financialTransaction,
  financialTransactionAllocation,
  ledgerSourceClaim,
  purchase,
  sourceOrderObservation,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { insertPayloadWithIdentity } from "~/server/entity-kernel/repo/entity-identity-writer";
import {
  computeChanges,
  logAuditEntry,
} from "~/server/generic/audit-log/repo/audit-log";

export type SettleCapturedReceiptInput = {
  vendorId: VendorId;
  vendorAccountId: VendorAccountId;
  ledgerPartyId: LedgerPartyId;
  orderId: string;
  externalKey: string;
  checksum: string;
  /** The receipt's printed gift card tender, in dollars. */
  giftCardApplied?: number;
  /** Explicit, confirmed gift card credits; `reference` is the stable refund event key. */
  giftCardRefunds?: { reference: string; amount: number; creditedAt: string }[];
};

/**
 * Why a receipt's gift card money was not written. Every hold leaves recorded
 * money untouched and the Purchase visibly under- or over-settled for review.
 */
type ReceiptSettlementHold =
  | "order_not_settled"
  | "purchase_missing"
  | "gift_card_payment_evidence_mismatch"
  | "payment_set_mismatch"
  | "legacy_discount_review"
  | "purchase_total_mismatch"
  | "over_allocated"
  | "no_stored_value_account"
  | "ambiguous_stored_value_account"
  | "invalid_refund"
  | "refund_exceeds_order"
  | Extract<StoredValueMovementOutcome, { status: "held" }>["reason"];

type ReceiptMovementResult =
  | Exclude<StoredValueMovementOutcome, { status: "held" }>
  | { status: "held"; reason: ReceiptSettlementHold; detail: string };

export type SettleCapturedReceiptResult = {
  /**
   * `settled`: the order and every requested movement are settled.
   * `held`: the order settled but a movement is held for review.
   * Otherwise the order's own settlement status (`waiting`, `conflict`,
   * `failed`) or `missing_observation`; requested movements are then held.
   */
  status:
    | "settled"
    | "held"
    | "waiting"
    | "conflict"
    | "failed"
    | "missing_observation";
  purchaseId: PurchaseId | null;
  order: { status: SettleOrderOutcome["status"] | "replayed"; error?: string };
  giftCard: ReceiptMovementResult | null;
  refunds: (ReceiptMovementResult & { reference: string })[];
  residualTransactionIds: string[];
  /** Why the residual card payments could not be linked; the rest still settled. */
  residualError?: string;
};

const held = (
  reason: ReceiptSettlementHold,
  detail: string,
): ReceiptMovementResult => ({ status: "held", reason, detail });

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** The capture's own observation: this member, Vendor, source key and bytes. */
export async function readCapturedObservation(
  db: Database,
  input: Pick<
    SettleCapturedReceiptInput,
    "ledgerPartyId" | "vendorId" | "externalKey" | "checksum" | "orderId"
  >,
) {
  const rows = await repositoryQueries(db)
    .select()
    .from(sourceOrderObservation)
    .where(
      and(
        eq(sourceOrderObservation.ledgerPartyId, input.ledgerPartyId),
        eq(sourceOrderObservation.vendorId, input.vendorId),
        eq(sourceOrderObservation.sourceKind, "vendor_export"),
        eq(sourceOrderObservation.sourceExternalKey, input.externalKey),
        eq(sourceOrderObservation.checksum, input.checksum),
      ),
    )
    .orderBy(
      desc(sourceOrderObservation.createdAt),
      desc(sourceOrderObservation.id),
    );
  return (
    rows.find((row) => row.extraction.candidate?.orderId === input.orderId) ??
    null
  );
}

async function readPurchaseBooks(db: Database, purchaseId: PurchaseId) {
  const q = repositoryQueries(db);
  const [row] = await q
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      vendorId: purchase.vendorId,
      vendorAccountId: purchase.vendorAccountId,
      vendorAccountOwnerId: vendorAccount.ledgerPartyId,
      purchaserOverrideId: purchase.purchaserOverrideId,
      date: purchase.date,
      statedTotal: purchase.statedTotal,
      sourceCurrency: purchase.sourceCurrency,
      sourceStatedTotalMinor: purchase.sourceStatedTotalMinor,
    })
    .from(purchase)
    .leftJoin(
      vendorAccount,
      and(
        eq(vendorAccount.id, purchase.vendorAccountId),
        notDeleted(vendorAccount),
      ),
    )
    .where(and(eq(purchase.id, purchaseId), notDeleted(purchase)));
  if (!row) return null;
  const [expenses, allocations] = await Promise.all([
    q
      .select({
        id: expense.id,
        cost: expense.cost,
        date: expense.date,
        lineBasis: expense.lineBasis,
        booking: expense.bookingTransactionCode,
        bookingTransactionKind: financialTransaction.kind,
        bookingPostedDate: financialTransaction.postedDate,
        bookingTransactionDate: financialTransaction.transactionDate,
        lineKind: expense.lineKind,
        economicRole: expense.economicRole,
        sourceCurrency: expense.sourceCurrency,
        sourceCostMinor: expense.sourceCostMinor,
        claimDates: sql<string[]>`coalesce((
          SELECT array_agg(claim."normalizedEvidence"->>'occurredOn')
          FROM "LedgerSourceClaim" claim
          WHERE claim."expenseId" = ${expense.id}
            AND ${notDeleted("claim")}
            AND (claim."normalizedEvidence"->>'occurredOn') IS NOT NULL
        ), ARRAY[]::text[])`,
        future: expense.future,
      })
      .from(expense)
      .leftJoin(
        financialTransaction,
        and(
          eq(financialTransaction.shortcode, expense.bookingTransactionCode),
          notDeleted(financialTransaction),
          ne(financialTransaction.status, "void"),
        ),
      )
      .where(and(eq(expense.purchaseId, purchaseId), notDeleted(expense))),
    q
      .select({
        transactionId: financialTransactionAllocation.transactionId,
        code: financialTransaction.shortcode,
        kind: financialTransaction.kind,
        amountMinor: financialTransactionAllocation.amountMinor,
        accountId: financialTransaction.accountId,
        status: financialTransaction.status,
      })
      .from(financialTransactionAllocation)
      .innerJoin(
        financialTransaction,
        eq(
          financialTransaction.id,
          financialTransactionAllocation.transactionId,
        ),
      )
      .where(
        and(
          eq(financialTransactionAllocation.purchaseId, purchaseId),
          notDeleted(financialTransactionAllocation),
          notDeleted(financialTransaction),
        ),
      ),
  ]);
  // Compare the original receipt with vendor charge-side expenses via the
  // shared classifier: discounts stay in the gross total while refund-side
  // credits and non-vendor reimbursements (paired or unpaired) stay out.
  const actualExpenses = expenses.filter((line) => !line.future);
  const adapted = actualExpenses.map((line) => ({
    line,
    economicRole: line.economicRole,
    lineKind: line.lineKind,
    date: line.date,
    costMinor: line.cost,
    sourceCurrency: line.sourceCurrency,
    sourceCostMinor: line.sourceCostMinor,
    bookingTransactionCode: line.booking,
    bookingTransactionKind: line.bookingTransactionKind,
    claimDates: line.claimDates ?? [],
  }));
  const sides = classifyPurchaseExpenseSides({
    purchase: {
      date: row.date,
      statedTotalMinor: row.statedTotal,
      sourceCurrency: row.sourceCurrency,
      sourceStatedTotalMinor: row.sourceStatedTotalMinor,
    },
    expenses: adapted,
    allocations: allocations.map((a) => ({
      transactionCode: a.code,
      transactionKind: a.kind,
      amountMinor: a.amountMinor,
      live: a.status !== "void",
    })),
  });
  const live = adapted
    .filter((entry) => sides.get(entry) === "charge")
    .map((entry) => entry.line);
  const bookedExpensesByCode = new Map<
    string,
    Array<{
      id: ExpenseId;
      date: string | null;
      cost: bigint | null;
      lineBasis: string;
      postedDate: string | null;
      transactionDate: string | null;
    }>
  >();
  for (const line of expenses) {
    if (!line.booking) continue;
    const list = bookedExpensesByCode.get(line.booking) ?? [];
    list.push({
      id: line.id,
      date: line.date,
      cost: line.cost,
      lineBasis: line.lineBasis,
      postedDate: line.bookingPostedDate,
      transactionDate: line.bookingTransactionDate,
    });
    bookedExpensesByCode.set(line.booking, list);
  }
  return {
    ...row,
    expenseTotalMinor: live.some((line) => line.cost === null)
      ? null
      : live.reduce((sum, line) => sum + (line.cost ?? 0n), 0n),
    discountMinor: live
      .filter((line) => line.lineKind === "discount")
      .reduce((sum, line) => sum + (line.cost ?? 0n), 0n),
    expenseBookings: new Set(
      expenses.flatMap((line) => (line.booking ? [line.booking] : [])),
    ),
    bookedExpensesByCode,
    // Live (non-void) allocations — including pending/observed — count toward
    // settled capacity and duplicate prevention.
    allocations: allocations
      .filter((a) => a.status !== "void")
      .map(({ transactionId, amountMinor, accountId }) => ({
        transactionId,
        amountMinor,
        accountId,
      })),
  };
}

async function hasProtectedRefundExpenseDate(
  db: Database,
  expenseId: ExpenseId,
): Promise<boolean> {
  const q = repositoryQueries(db);
  const [auditRows, decisionRows, claimRows] = await Promise.all([
    q
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "expense"),
          eq(auditLog.entityId, expenseId),
          eq(auditLog.action, "update"),
        ),
      ),
    q
      .select({ decisionId: decisionCurrentState.decisionId })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "assignment"),
          eq(decisionCurrentState.subject, `expense:${expenseId}`),
          ne(decisionCurrentState.kind, "release"),
          or(
            eq(decisionCurrentState.field, "date"),
            eq(decisionCurrentState.slot, "date"),
          ),
        ),
      )
      .limit(1),
    q
      .select({ id: ledgerSourceClaim.id })
      .from(ledgerSourceClaim)
      .where(
        and(
          eq(ledgerSourceClaim.expenseId, expenseId),
          notDeleted(ledgerSourceClaim),
        ),
      )
      .limit(1),
  ]);
  if (decisionRows.length > 0 || claimRows.length > 0) return true;
  return auditRows.some((row) => {
    if (
      !row.changes ||
      typeof row.changes !== "object" ||
      Array.isArray(row.changes)
    ) {
      return true;
    }
    return "date" in row.changes;
  });
}

/**
 * Settle one captured retailer receipt inside the caller's money transaction:
 * the order through {@link settleOrderEvidence} (only while its observation is
 * unbound; a replay of a bound capture never re-reconciles), then the
 * receipt's own gift card tender as an evidence-backed debit, and each
 * explicitly confirmed gift card refund as a credit, on the member's sole live
 * stored-value account at the Vendor. Movements carry durable receipt keys
 * (`retailer-capture` source references), so replays and corrected receipts
 * never duplicate them; refusals and unprovable matches hold for review
 * without failing the capture.
 */
export async function settleCapturedReceipt(
  db: Database,
  actor: ActorContext,
  input: SettleCapturedReceiptInput,
): Promise<SettleCapturedReceiptResult> {
  return withMoneyLock(db, async (tx) => {
    const wantsDebit =
      input.giftCardApplied !== undefined &&
      moneyToMinor(input.giftCardApplied) > 0n;
    const refundsIn = input.giftCardRefunds ?? [];
    const result: SettleCapturedReceiptResult = {
      status: "settled",
      purchaseId: null,
      order: { status: "replayed" },
      giftCard: null,
      refunds: [],
      residualTransactionIds: [],
    };
    const holdAll = (reason: ReceiptSettlementHold, detail: string) => {
      if (wantsDebit) result.giftCard = held(reason, detail);
      result.refunds = refundsIn.map((refund) => ({
        reference: refund.reference,
        ...held(reason, detail),
      }));
      return result;
    };

    const captured = await readCapturedObservation(tx, input);
    if (!captured || captured.extraction.status !== "ready") {
      result.status = "missing_observation";
      return holdAll(
        "order_not_settled",
        "No captured observation matches this receipt.",
      );
    }

    if (!captured.purchaseId) {
      try {
        const outcomes = await withTransactionDatabase(tx, (savepoint) =>
          settleOrderEvidence(savepoint, [captured], { actor }),
        );
        const eventKey = orderEventKey(captured);
        const primary =
          outcomes.find((outcome) => outcome.scope.key === eventKey) ??
          outcomes[0];
        result.order = primary
          ? { status: primary.status, error: primary.error }
          : { status: "waiting" };
      } catch (error) {
        result.order = { status: "failed", error: errorText(error) };
      }
    }
    const [observation] = await repositoryQueries(tx)
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, captured.id));
    result.purchaseId = observation?.purchaseId ?? null;
    const orderSettled =
      result.order.status === "settled" || result.order.status === "replayed";
    if (!orderSettled || !observation?.purchaseId) {
      result.status =
        result.order.status === "replayed" || result.order.status === "settled"
          ? "waiting"
          : result.order.status;
      return holdAll(
        "order_not_settled",
        "The order has not settled to one Purchase; its gift card money waits for that review.",
      );
    }
    if (!wantsDebit && refundsIn.length === 0) return result;

    const books = await readPurchaseBooks(tx, observation.purchaseId);
    // A known sibling retailer (Amazon and Whole Foods Market) books one
    // order under either Vendor, so its Purchase is this receipt's too.
    const siblingVendorIds = await loadSiblingVendorIds(tx, input.vendorId);
    // An unowned Purchase (no account, or an account with no member) is the
    // member's to settle; only another member's account refuses.
    if (
      !books ||
      (books.vendorId !== input.vendorId &&
        !siblingVendorIds.includes(books.vendorId)) ||
      (books.purchaserOverrideId !== null &&
        books.purchaserOverrideId !== input.ledgerPartyId) ||
      (books.vendorAccountId !== null &&
        books.vendorAccountId !== input.vendorAccountId &&
        books.vendorAccountOwnerId !== null &&
        books.vendorAccountOwnerId !== input.ledgerPartyId)
    ) {
      result.status = "held";
      return holdAll(
        "purchase_missing",
        "The order needs a live Purchase at this Vendor that no other member owns.",
      );
    }
    const account = await siblingStoredValueAccount(tx, {
      vendorId: books.vendorId,
      ledgerPartyId: input.ledgerPartyId,
    });
    if (account.kind !== "one") {
      result.status = "held";
      return account.kind === "none"
        ? holdAll(
            "no_stored_value_account",
            "The member has no live stored-value account at this Vendor; create it before settling gift card money.",
          )
        : holdAll(
            "ambiguous_stored_value_account",
            "Several stored-value accounts at this Vendor belong to the member; link the paying account explicitly.",
          );
    }
    const [vendorRow] = await repositoryQueries(tx)
      .select({ name: vendor.name })
      .from(vendor)
      .where(eq(vendor.id, books.vendorId));
    const candidate = observation.extraction.candidate!;
    const orderDate = candidate.orderedAt?.slice(0, 10) ?? books.date;
    const siblingIds = await loadSiblingVendorIds(tx, books.vendorId);
    const siblingOrderKeys = [
      ...new Set([
        observation.orderKey,
        sourceOrderKey({ vendorId: books.vendorId, orderId: input.orderId }),
        ...siblingIds.map((vendorId) =>
          sourceOrderKey({ vendorId, orderId: input.orderId }),
        ),
      ]),
    ];
    const keyInput = {
      ledgerPartyId: input.ledgerPartyId,
      orderKey: observation.orderKey,
    };
    const alternateOrderKeys = siblingOrderKeys.filter(
      (orderKey) => orderKey !== observation.orderKey,
    );
    const movementBase = {
      account: account.account,
      purchase: { id: books.id, shortcode: books.shortcode },
      merchant: candidate.merchant ?? vendorRow?.name ?? "Gift card",
    };

    if (wantsDebit) {
      const giftMinor = moneyToMinor(input.giftCardApplied!);
      result.giftCard = await settleGiftCardDebit(tx, actor, {
        observation,
        books,
        giftMinor,
        orderDate,
        key: giftCardDebitKey(keyInput),
        alternateKeys: alternateOrderKeys.map((orderKey) =>
          giftCardDebitKey({ ledgerPartyId: input.ledgerPartyId, orderKey }),
        ),
        movementBase,
        orderId: input.orderId,
      });
      const debit = result.giftCard;
      // Refund credits never stand in for the order's charges: only another
      // positive charge already settling the order skips the residual attach.
      if (
        debit.status !== "held" &&
        books.allocations
          .filter((row) => row.amountMinor > 0n)
          .every(
            (row) =>
              row.transactionId === debit.transactionId &&
              row.amountMinor === giftMinor,
          )
      ) {
        const residual = candidate.payments.filter(
          (payment) => payment.tender !== "stored_value",
        );
        // Its own savepoint: a refused residual link rolls back alone and never
        // the observation or the gift card debit already written.
        try {
          const attached = await withTransactionDatabase(tx, (savepoint) =>
            attachResidualOrderPayments(savepoint, {
              observation,
              purchaseId: books.id,
              purchaseDate: books.date,
              purchaserId: input.ledgerPartyId,
              payments: residual,
              actor,
            }),
          );
          result.residualTransactionIds = attached.matchedTransactionIds;
        } catch (error) {
          result.residualError = errorText(error);
          Sentry.captureException(error);
        }
      }
    }

    const grossMinor =
      candidate.printedGrandTotal == null
        ? null
        : moneyToMinor(candidate.printedGrandTotal);
    for (const refund of refundsIn) {
      result.refunds.push({
        reference: refund.reference,
        ...(await settleGiftCardRefund(tx, actor, {
          refund,
          books,
          grossMinor,
          key: giftCardRefundKey({ ...keyInput, reference: refund.reference }),
          alternateKeys: alternateOrderKeys.map((orderKey) =>
            giftCardRefundKey({
              ledgerPartyId: input.ledgerPartyId,
              orderKey,
              reference: refund.reference,
            }),
          ),
          movementBase,
          orderId: input.orderId,
        })),
      });
    }

    const anyHeld =
      result.giftCard?.status === "held" ||
      result.refunds.some((refund) => refund.status === "held");
    result.status = anyHeld ? "held" : "settled";
    return result;
  });
}

/**
 * The member's one stored-value account across the Purchase's Vendor and its
 * sibling retailers: an Amazon gift card balance pays a Whole Foods Market
 * order. Several across the siblings stay ambiguous rather than picking one.
 */
async function siblingStoredValueAccount(
  db: Database,
  input: { vendorId: VendorId; ledgerPartyId: LedgerPartyId },
): ReturnType<typeof soleStoredValueAccount> {
  const siblings = await loadSiblingVendorIds(db, input.vendorId);
  const vendorIds = [...new Set([input.vendorId, ...siblings])];
  const found = [];
  for (const vendorId of vendorIds) {
    const account = await soleStoredValueAccount(db, { ...input, vendorId });
    if (account.kind === "many") return account;
    if (account.kind === "one") found.push(account);
  }
  if (found.length > 1) return { kind: "many", count: found.length };
  return found[0] ?? { kind: "none" };
}

type PurchaseBooks = NonNullable<Awaited<ReturnType<typeof readPurchaseBooks>>>;
type MovementBase = {
  account: { id: FinancialAccountId; shortcode: string };
  purchase: { id: PurchaseId; shortcode: string };
  merchant: string;
};

async function settleGiftCardDebit(
  db: Database,
  actor: ActorContext,
  input: {
    observation: typeof sourceOrderObservation.$inferSelect;
    books: PurchaseBooks;
    giftMinor: bigint;
    orderDate: string | null;
    key: string;
    alternateKeys?: readonly string[];
    movementBase: MovementBase;
    orderId: string;
  },
): Promise<ReceiptMovementResult> {
  const { books, giftMinor } = input;
  const candidate = input.observation.extraction.candidate!;
  const stored = candidate.payments.filter(
    (payment) => payment.tender === "stored_value",
  );
  if (stored.length !== 1 || moneyToMinor(stored[0]!.amount) !== giftMinor)
    return held(
      "gift_card_payment_evidence_mismatch",
      "The receipt's retained payment lines do not carry exactly this gift card tender.",
    );
  const grossMinor =
    candidate.printedGrandTotal == null
      ? null
      : moneyToMinor(candidate.printedGrandTotal);
  const paidMinor = candidate.payments.reduce(
    (sum, payment) => sum + moneyToMinor(payment.amount),
    0n,
  );
  if (grossMinor === null || paidMinor !== grossMinor || giftMinor > grossMinor)
    return held(
      "payment_set_mismatch",
      "The receipt's payment lines do not sum to its printed total.",
    );
  if (!input.orderDate)
    return held(
      "payment_set_mismatch",
      "The receipt has no order date to date its gift card debit.",
    );

  // A keyed debit already settled to this Purchase needs no further proof.
  const allDebitKeys = [
    ...new Set([input.key, ...(input.alternateKeys ?? [])]),
  ];
  const [keyed] = await receiptMovementsByKey(db, { exact: allDebitKeys });
  const keyedOnPurchase =
    keyed !== undefined &&
    books.allocations.some((row) => row.transactionId === keyed.id);
  if (!keyedOnPurchase) {
    if (
      books.expenseTotalMinor !== null &&
      books.expenseTotalMinor === grossMinor - giftMinor &&
      books.discountMinor <= -giftMinor
    )
      return held(
        "legacy_discount_review",
        "The Purchase books this gift card as a discount; replacing it with gift card tender needs a reviewed correction.",
      );
    if (books.expenseTotalMinor !== grossMinor)
      return held(
        "purchase_total_mismatch",
        `The Purchase's expenses do not equal the receipt's printed total of ${minorToMoney(grossMinor)}.`,
      );
  }
  const positiveMinor = books.allocations
    .filter((row) => row.amountMinor > 0n)
    .reduce((sum, row) => sum + row.amountMinor, 0n);
  return ensureStoredValueMovement(db, actor, {
    allowNewAllocation: positiveMinor + giftMinor <= grossMinor,
    ...input.movementBase,
    key: input.key,
    alternateKeys: input.alternateKeys,
    kind: "purchase",
    amountMinor: giftMinor,
    date: input.orderDate,
    description: `Gift card applied to order ${input.orderId}`,
  });
}

async function settleGiftCardRefund(
  db: Database,
  actor: ActorContext,
  input: {
    refund: { reference: string; amount: number; creditedAt: string };
    books: PurchaseBooks;
    grossMinor: bigint | null;
    key: string;
    alternateKeys?: readonly string[];
    movementBase: MovementBase;
    orderId: string;
  },
): Promise<ReceiptMovementResult> {
  const { refund, books } = input;
  // A replay can be linked to a Purchase before its expense conflict is
  // resolved. A statement-first refund already booked here is refund-paired,
  // so it stays out of the gross total and does not block its own adoption.
  if (input.grossMinor === null || books.expenseTotalMinor !== input.grossMinor)
    return held(
      "purchase_total_mismatch",
      "The Purchase expenses must match the receipt total before a refund can post.",
    );
  const amountMinor = moneyToMinor(refund.amount);
  const creditedOn = refund.creditedAt.slice(0, 10);
  if (
    !refund.reference.trim() ||
    amountMinor <= 0n ||
    !/^\d{4}-\d{2}-\d{2}$/.test(creditedOn)
  )
    return held(
      "invalid_refund",
      "A confirmed gift card refund needs a reference, a positive amount and a credit date.",
    );
  const refundedMinor = -books.allocations
    .filter((row) => row.amountMinor < 0n)
    .reduce((sum, row) => sum + row.amountMinor, 0n);
  const outcome = await ensureStoredValueMovement(db, actor, {
    allowNewAllocation: refundedMinor + amountMinor <= input.grossMinor,
    ...input.movementBase,
    key: input.key,
    alternateKeys: input.alternateKeys,
    kind: "refund",
    amountMinor: -amountMinor,
    date: creditedOn,
    description: `Gift card refund ${refund.reference} for order ${input.orderId}`,
  });
  // Receipt-first (`created`) and statement-first (`adopted`) converge on the
  // same books: one refund-paired Expense booked to the credit dated to the
  // evidenced merchant issuance date (`creditedOn`), while never duplicating
  // the Expense or overwriting a deliberate member-edited Expense date. A
  // replay (`already_settled`) never rewrites historical books.
  if (
    outcome.status === "created" ||
    (outcome.status === "adopted" &&
      !books.expenseBookings.has(outcome.transactionShortcode))
  ) {
    books.expenseBookings.add(outcome.transactionShortcode);
    const adjustment = await repositoryTransaction(db, (tx) =>
      insertPayloadWithIdentity(tx, expense, "expense", {
        shortcode: generateShortcode("expense"),
        purchaseId: books.id,
        name: "Gift card refund",
        date: creditedOn,
        cost: -amountMinor,
        lineKind: "other_adjustment",
        lineBasis: "item_line",
        economicRole: "vendor",
        costType: "materials",
        trade: "other",
        bookingTransactionCode: outcome.transactionShortcode,
        future: false,
      }),
    );
    await logAuditEntry(db, actor, {
      entityKind: "expense",
      entityId: adjustment.id,
      action: "create",
      changes: computeChanges(
        {},
        {
          purchaseId: books.id,
          cost: (-amountMinor).toString(),
          date: creditedOn,
          bookingTransactionCode: outcome.transactionShortcode,
        },
        ["purchaseId", "cost", "date", "bookingTransactionCode"],
      ),
    });
  } else if (
    outcome.status === "adopted" &&
    books.expenseBookings.has(outcome.transactionShortcode)
  ) {
    const matching = (
      books.bookedExpensesByCode.get(outcome.transactionShortcode) ?? []
    ).filter((line) => line.cost === -amountMinor);
    const target = matching.length === 1 ? matching[0] : undefined;
    const bankFallbackDate = target
      ? (target.transactionDate ?? target.postedDate)
      : null;
    if (
      target &&
      target.lineBasis === "allocation" &&
      (target.date === null ||
        target.date === bankFallbackDate ||
        target.date === target.postedDate) &&
      !(await hasProtectedRefundExpenseDate(db, target.id))
    ) {
      if (target.date !== creditedOn) {
        await repositoryQueries(db)
          .update(expense)
          .set({ date: creditedOn, updatedAt: new Date() })
          .where(eq(expense.id, target.id));
        const changes = computeChanges(
          { date: target.date },
          { date: creditedOn },
          ["date"],
        );
        if (changes) {
          await logAuditEntry(db, actor, {
            entityKind: "expense",
            entityId: target.id,
            action: "update",
            changes,
          });
        }
        target.date = creditedOn;
      } else {
        // Equal-date confirmation: record explicit date provenance so a
        // subsequent conflicting observation cannot rewrite this accepted date.
        await logAuditEntry(db, actor, {
          entityKind: "expense",
          entityId: target.id,
          action: "update",
          changes: {
            date: { from: target.date, to: creditedOn },
          },
        });
      }
    }
  }
  if (
    outcome.status !== "held" &&
    !books.allocations.some((a) => a.transactionId === outcome.transactionId)
  )
    books.allocations.push({
      transactionId: outcome.transactionId,
      amountMinor: -amountMinor,
      accountId: input.movementBase.account.id,
    });
  return outcome;
}

export type RetainedGiftCardMovement = {
  key: string;
  kind: "debit" | "refund";
  /** The refund's stable event reference; null for the debit. */
  reference: string | null;
  transactionId: string;
  transactionShortcode: string;
  amount: number;
  date: string | null;
  purchaseIds: PurchaseId[];
};

/**
 * Read back an order's retained receipt gift card movements: its debit and
 * every confirmed refund credit, keyed by the refund reference.
 */
export async function readRetainedGiftCardMovements(
  db: Database,
  input: {
    vendorId: VendorId;
    ledgerPartyId: LedgerPartyId;
    orderId: string;
  },
): Promise<RetainedGiftCardMovement[]> {
  // Captures always carry an order id, so their order key is fixed by it.
  const orderKey = sourceOrderKey({
    vendorId: input.vendorId,
    orderId: input.orderId,
  });
  const out: RetainedGiftCardMovement[] = [];

  const keyInput = { ledgerPartyId: input.ledgerPartyId, orderKey };
  const debitKey = giftCardDebitKey(keyInput);
  const refundPrefix = giftCardRefundKeyPrefix(keyInput);
  const [debits, refunds] = await Promise.all([
    receiptMovementsByKey(db, { exact: [debitKey] }),
    receiptMovementsByKey(db, { prefix: refundPrefix }),
  ]);
  const movements = [...debits, ...refunds];
  const allocations = movements.length
    ? await repositoryQueries(db)
        .select({
          transactionId: financialTransactionAllocation.transactionId,
          amount: financialTransactionAllocation.amountMinor,
          purchaseId: financialTransactionAllocation.purchaseId,
        })
        .from(financialTransactionAllocation)
        .where(
          and(
            inArray(
              financialTransactionAllocation.transactionId,
              movements.map((row) => row.id),
            ),
            notDeleted(financialTransactionAllocation),
          ),
        )
    : [];
  for (const row of movements) {
    if (
      row.status !== "posted" ||
      row.ledgerTransferId !== null ||
      row.kind !== (row.key === debitKey ? "purchase" : "refund")
    )
      continue;
    out.push({
      key: row.key,
      kind: row.key === debitKey ? "debit" : "refund",
      reference:
        row.key === debitKey ? null : row.key.slice(refundPrefix.length),
      transactionId: row.id,
      transactionShortcode: row.shortcode,
      amount: minorToMoney(row.amount),
      date: row.transactionDate ?? row.postedDate,
      purchaseIds: allocations
        .filter(
          (allocation) =>
            allocation.transactionId === row.id &&
            allocation.amount === row.amount,
        )
        .map((allocation) => allocation.purchaseId),
    });
  }
  return out;
}
