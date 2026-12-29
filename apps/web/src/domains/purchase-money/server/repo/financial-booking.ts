import type { ActorContext } from "@cubby/schemas/context";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import {
  financialBookingInput,
  financialBookingPreview,
  type FinancialBookingInput,
  type FinancialBookingPreview,
} from "@cubby/schemas/financial-booking";
import { purchaseSettlementKinds } from "@cubby/schemas/financial-transaction";
import { financialTransactionStatus } from "@cubby/schemas/financial-transaction-fields";
import {
  type LedgerPartyId,
  parseShortcodeFor,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  cents,
  moneyToMinor,
  minorToMoney,
  nullableMinorToMoney,
} from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { groupBy, uniq, isEqual } from "es-toolkit";

import { readExpenseAttributionParties } from "~/domains/expense/server/repo/expense-attribution";
import {
  expenseSpendingCategoryResolutionSql,
  parseExpenseCategoryResolution,
  resolveAggregateExpenseCategories,
} from "~/domains/expense/server/repo/expense-category-resolution";
import { expenseReceiptRow } from "~/domains/expense/server/repo/helpers";
import {
  accountPurchaserKey,
  liveHouseholdSpendingAccount,
  liveHouseholdLoan,
  financialAccountPurchaser,
} from "~/domains/financial-account/server/policy/purchaser";
import { loadAccountPurchaserProofs } from "~/domains/financial-account/server/repo/purchaser";
import { bookingAction as decideBookingAction } from "~/domains/financial-transaction/server/policy/booking-action";
import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { reimbursementDescriptor } from "~/domains/financial-transaction/server/policy/p2p-stored-value";
import { isRefundPairedLine } from "~/domains/financial-transaction/server/policy/refund-paired";
import { allocationDollars } from "~/domains/financial-transaction/server/repo/allocation-money";
import {
  commitSettlementAllocations,
  readSettlementBooking,
} from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import {
  createPurchaseEventRecord,
  createPurchaseEventRecords,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { loadLiveEnrichedAccounts } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import type { FinancialTransactionDollars } from "~/domains/financial-transaction/server/repo/transaction-money";
import { transactionDollars } from "~/domains/financial-transaction/server/repo/transaction-money";
import { dismissNeedsYouForRecord } from "~/domains/needs-you/server/repo/needs-you";
import { acceptedOrdersBoundTo } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { reconcileSiblingSettlementReviews } from "~/domains/purchase-money/server/repo/duplicate-fold";
import { loadCreditClaimDates } from "~/domains/purchase-money/server/repo/expense-claim-dates";
import {
  keptApart,
  matchOpenOrder,
  openOrderRefusal,
  recordOpenOrderJoin,
} from "~/domains/purchase-money/server/repo/open-order-charge";
import {
  loadDistinctPurchaseIds,
  refreshAllocatedOrderReview,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { unpricedForeignExpenseSql } from "~/domains/purchase-money/server/repo/writer-policy";
import { resolveRawDescription } from "~/domains/transaction-import/server/policy/source-intake-plan";
import { statementProviderAccountId } from "~/domains/transaction-import/server/policy/source-transaction-record-identity";
import {
  statementEffectiveMovement,
  statementLoanInput,
  type StatementLoanAccount,
} from "~/domains/transaction-import/server/policy/statement-effective-movement";
import { merchantVendorInferenceFor } from "~/domains/vendor/server/repo/merchant-vendor-inference";
import type { Database } from "~/server/db";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { requestedRows } from "~/server/db/helpers/requested";
import { withMoneyLock } from "~/server/db/money-lock";
import { getRelationalDb } from "~/server/db/relational";
import {
  expense,
  expenseAttribution,
  financialAccount,
  financialTransactionAllocation,
  ledgerSourceClaim,
  ledgerParty,
  financialTransaction,
  purchase,
  sourceTransactionRecord,
  spendingCategory,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { answer, decision } from "~/server/db/tables/field-provenance";
import { resolveNames } from "~/server/entity-kernel/resolve";
import { constraintViolation } from "~/server/errors/app-error";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { jsonSnapshot } from "~/server/lib/canonical-json";

const reimbursementRole = sqlEnumConstant(
  expenseEconomicRoleSchema,
  expenseEconomicRoleSchema.enum.reimbursement,
);
const voidTransaction = sqlEnumConstant(
  financialTransactionStatus,
  financialTransactionStatus.enum.void,
);

type BookingProjection = Partial<
  Pick<FinancialTransactionDollars, "amount" | "status" | "postedDate">
>;
/** Every booking's live transaction, with one resolution and one read, in input order. */
async function transactionsForBooking(
  db: Database,
  inputs: readonly FinancialBookingInput[],
  projections: readonly (BookingProjection | undefined)[] = [],
  /** Live rows by code, read in this snapshot as this function reads them. */
  known?: ReadonlyMap<string, FinancialTransactionDollars>,
) {
  const knownRows =
    known && inputs.every((input) => known.has(input.transactionId))
      ? inputs.map((input) => known.get(input.transactionId)!)
      : null;
  const ids = knownRows
    ? knownRows.map((row) => row.id)
    : await resolveAllOrThrow(
        db,
        "financialTransaction",
        inputs.map((input) => input.transactionId),
      );
  const stored = new Map(
    knownRows
      ? knownRows.map((row) => [row.id, row] as const)
      : (
          await getDb(db)
            .select()
            .from(financialTransaction)
            .where(
              and(
                inArray(financialTransaction.id, ids),
                notDeleted(financialTransaction),
              ),
            )
        ).map((row) => [row.id, transactionDollars(row)] as const),
  );
  return inputs.map((input, index) => {
    const live = stored.get(ids[index]!);
    if (!live)
      return constraintViolation(
        "The financial transaction is no longer live.",
      );
    const row = { ...live, ...projections[index] };
    if (
      row.status === "void" ||
      row.status === "expected" ||
      row.ledgerTransferId ||
      !purchaseSettlementKinds.some((kind) => kind === row.kind)
    )
      return constraintViolation(
        "Only observed spending can be booked. Transfer evidence is not spending.",
      );
    if (row.kind === "income" && input.economicRole !== "reimbursement")
      return constraintViolation(
        "Classify this incoming credit explicitly as a reimbursement before booking it.",
      );
    if (input.economicRole === "reimbursement" && row.amount >= 0)
      return constraintViolation("A reimbursement must be an incoming credit.");
    return row;
  });
}

/** Optional shortcodes resolved in one statement, in input order. */
async function resolveOptional<
  E extends "purchase" | "spendingCategory" | "vendor" | "ledgerParty",
>(db: Database, entity: E, codes: readonly (string | null | undefined)[]) {
  const ids = await resolveAllOrThrow(
    db,
    entity,
    codes.filter((code): code is string => Boolean(code)),
  );
  let index = 0;
  return codes.map((code) => (code ? ids[index++]! : null));
}

async function bookingGraph(
  db: Database,
  purchaseId: typeof purchase.$inferSelect.id | null,
) {
  if (!purchaseId) return { target: null, lines: [], attributions: [] };
  const graph = (await bookingGraphs(db, [purchaseId])).get(purchaseId);
  if (!graph)
    return constraintViolation("The selected Purchase is no longer live.");
  return graph;
}

/** Retained booking fingerprints keep Expense cost on the dollar-number wire. */
const dollarExpense = (row: typeof expense.$inferSelect) => ({
  ...expenseReceiptRow(row),
  cost: nullableMinorToMoney(row.cost),
});
const dollarJoinedExpense = <
  T extends { Expense: typeof expense.$inferSelect },
>(
  row: T,
): Omit<T, "Expense"> & { Expense: ReturnType<typeof dollarExpense> } => ({
  ...row,
  Expense: dollarExpense(row.Expense),
});

/** Read-only page preparation; authoritative booking still loads its current graph. */
async function bookingGraphs(
  db: Database,
  purchaseIds: readonly (typeof purchase.$inferSelect.id)[],
) {
  const ids = [...new Set(purchaseIds)];
  const storedTargets = ids.length
    ? await getDb(db)
        .select()
        .from(purchase)
        .where(and(inArray(purchase.id, ids), notDeleted(purchase)))
    : [];
  // Retained booking fingerprints keep their original dollar-number shape.
  const targets = storedTargets.map((row) => ({
    ...row,
    statedTotal:
      row.statedTotal === null ? null : minorToMoney(row.statedTotal),
  }));
  const lines = ids.length
    ? await getDb(db)
        .select()
        .from(expense)
        .where(and(inArray(expense.purchaseId, ids), notDeleted(expense)))
        .orderBy(expense.id)
        .then((rows) => rows.map(dollarExpense))
    : [];
  const attributions = ids.length
    ? await getDb(db)
        .select()
        .from(expenseAttribution)
        .innerJoin(expense, eq(expense.id, expenseAttribution.expenseId))
        .where(
          and(
            inArray(expense.purchaseId, ids),
            notDeleted(expense),
            notDeleted(expenseAttribution),
          ),
        )
        .orderBy(expenseAttribution.id)
        .then((rows) => rows.map(dollarJoinedExpense))
    : [];
  const linesByPurchase = groupBy(lines, (line) => line.purchaseId ?? "");
  const attributionsByPurchase = groupBy(
    attributions,
    (entry) => entry.Expense.purchaseId ?? "",
  );
  return new Map(
    targets.map((target) => [
      target.id,
      {
        target,
        lines: linesByPurchase[target.id] ?? [],
        attributions: attributionsByPurchase[target.id] ?? [],
      },
    ]),
  );
}
async function bookingAction(
  db: Database,
  input: FinancialBookingInput,
  row: Awaited<ReturnType<typeof transactionsForBooking>>[number],
  graph: Awaited<ReturnType<typeof bookingGraph>>,
) {
  // Unpriced item lines whose money a source-backed aggregate carries (foreign
  // receipts, total-only USD itemizations) neither block nor count toward settlement.
  const pendingUnpriced = graph.lines.filter((line) => line.cost === null);
  const carriedElsewhere = new Set(
    pendingUnpriced.length
      ? (
          await getDb(db)
            .select({ id: expense.id })
            .from(expense)
            .where(
              and(
                inArray(
                  expense.id,
                  pendingUnpriced.map((line) => line.id),
                ),
                unpricedForeignExpenseSql({
                  id: sql`${expense.id}`,
                  purchaseId: sql`${expense.purchaseId}`,
                  lineKind: sql`${expense.lineKind}`,
                  cost: sql`${expense.cost}`,
                }),
              ),
            )
        ).map((line) => line.id)
      : [],
  );
  const previous = graph.target
    ? await getDb(db)
        .select({
          amount:
            sql<number>`COALESCE(SUM((${minorToDollarsSql(sql`a."amountMinor"`, "numeric")})), 0)`.mapWith(
              Number,
            ),
        })
        .from(
          sql`"FinancialTransactionAllocation" a JOIN "FinancialTransaction" f ON f.id = a."transactionId"`,
        )
        .where(
          sql`a."purchaseId" = ${graph.target.id} AND ${notDeleted("a")} AND ${notDeleted("f")} AND f.status <> ${voidTransaction} AND f."ledgerTransferId" IS NULL AND f.kind <> 'income' AND f.id <> ${row.id} AND SIGN((${minorToDollarsSql(sql`a."amountMinor"`, "numeric")})) = SIGN(${row.amount}::numeric) AND NOT EXISTS (SELECT 1 FROM "Expense" e WHERE e."bookingTransactionCode" = f.shortcode AND ${notDeleted("e")} AND e."economicRole" = ${reimbursementRole})`,
        )
    : [];
  const purchaseAllocations = graph.target
    ? await getDb(db)
        .select({
          transactionCode: financialTransaction.shortcode,
          transactionKind: financialTransaction.kind,
          amountMinor: financialTransactionAllocation.amountMinor,
          live: sql<boolean>`${financialTransaction.status} <> ${voidTransaction}`,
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
            eq(financialTransactionAllocation.purchaseId, graph.target.id),
            notDeleted(financialTransactionAllocation),
            notDeleted(financialTransaction),
          ),
        )
    : [];
  const bookingKindByCode = new Map<string, string>();
  for (const allocation of purchaseAllocations) {
    if (allocation.live) {
      bookingKindByCode.set(
        allocation.transactionCode,
        allocation.transactionKind,
      );
    }
  }
  const missingBookingCodes = uniq(
    graph.lines.flatMap((line) =>
      line.bookingTransactionCode &&
      !bookingKindByCode.has(line.bookingTransactionCode)
        ? [line.bookingTransactionCode]
        : [],
    ),
  );
  if (missingBookingCodes.length > 0) {
    const bookedTxs = await getDb(db)
      .select({
        shortcode: financialTransaction.shortcode,
        kind: financialTransaction.kind,
      })
      .from(financialTransaction)
      .where(
        and(
          inArray(financialTransaction.shortcode, missingBookingCodes),
          notDeleted(financialTransaction),
          sql`${financialTransaction.status} <> ${voidTransaction}`,
        ),
      );
    for (const booked of bookedTxs) {
      bookingKindByCode.set(booked.shortcode, booked.kind);
    }
  }
  const claimDatesByLineId = await loadCreditClaimDates(db, graph.lines);
  const decision = decideBookingAction({
    economicRole: input.economicRole,
    transactionAmountMinor: moneyToMinor(row.amount),
    purchase: graph.target
      ? {
          date: graph.target.date,
          statedTotalMinor:
            graph.target.statedTotal === null
              ? null
              : moneyToMinor(graph.target.statedTotal),
          sourceCurrency: graph.target.sourceCurrency,
          sourceStatedTotalMinor: graph.target.sourceStatedTotalMinor,
        }
      : undefined,
    allocations: purchaseAllocations,
    expenses: graph.lines.map((line) => {
      const costMinor = line.cost === null ? null : moneyToMinor(line.cost);
      return {
        ...line,
        costMinor,
        bookingTransactionKind: line.bookingTransactionCode
          ? (bookingKindByCode.get(line.bookingTransactionCode) ?? null)
          : null,
        claimDates: claimDatesByLineId.get(line.id) ?? [],
        carriedElsewhere: carriedElsewhere.has(line.id),
        refundPaired: isRefundPairedLine(
          { costMinor, bookingTransactionCode: line.bookingTransactionCode },
          purchaseAllocations,
        ),
      };
    }),
    previouslySettledMinor: moneyToMinor(previous[0]?.amount ?? 0),
  });
  if (decision.kind === "refused") return constraintViolation(decision.reason);
  return {
    action: decision.action,
    existingBookedAmount: minorToMoney(decision.existingBookedMinor),
    previouslySettledAmount: minorToMoney(decision.previouslySettledMinor),
    remainingBookedAmount: minorToMoney(decision.remainingBookedMinor),
  };
}
/** Resolve an omitted Vendor and carry inference authority into the booking snapshot. */
async function resolveBookingVendor(
  db: Database,
  input: FinancialBookingInput,
  merchant: string | null,
) {
  const merchantHistory =
    merchant &&
    !input.purchaseId &&
    (!input.vendorId || input.confirmsMerchant === false)
      ? await merchantVendorInferenceFor(db, merchant)
      : null;
  if (!input.purchaseId && !input.vendorId && merchantHistory) {
    if (merchantHistory.status === "suggested") {
      input.vendorId = merchantHistory.candidates[0].vendorId;
      input.confirmsMerchant = false;
    }
  }
  if (
    !input.purchaseId &&
    !input.vendorId &&
    merchantHistory?.status === "ambiguous"
  )
    return constraintViolation(
      "This statement label identifies several Vendors; choose the Vendor or an existing Purchase before booking.",
    );
  if (
    !input.purchaseId &&
    !input.vendorId &&
    input.economicRole === "reimbursement"
  ) {
    const merchantLabel = merchant?.trim();
    if (!merchantLabel)
      return constraintViolation(
        "This transaction names no merchant; pass vendorId or purchaseId to book it.",
      );
    const [named] = await resolveNames(
      db,
      "vendor",
      [{ name: merchantLabel }],
      {
        create: false,
      },
    );
    if (!named?.row)
      return constraintViolation(
        `No Vendor is named "${merchantLabel}" by name or alias; pass vendorId or purchaseId to book it.`,
      );
    if (named.candidates.length > 0)
      return constraintViolation(
        `Merchant "${merchantLabel}" matches ${[named.row, ...named.candidates].map(({ shortcode }) => shortcode).join(", ")}; pass the intended vendorId.`,
      );
    input.vendorId = parseShortcodeFor("vendor", named.row.shortcode);
    input.confirmsMerchant = false;
  }
  if (!input.purchaseId && !input.vendorId)
    return constraintViolation(
      "Choose the vendor or an existing Purchase before booking.",
    );
  return merchantHistory;
}

export async function previewFinancialBooking(
  db: Database,
  raw: FinancialBookingInput,
  projection?: BookingProjection,
  loanEscrow = false,
) {
  const [preview] = await previewFinancialBookings(
    db,
    [raw],
    [projection],
    loanEscrow ? new Set([raw.transactionId]) : undefined,
  );
  return preview!;
}

function supportedLoanEscrow(input: {
  household: boolean;
  authorized: boolean;
  kind: string;
  amount: number;
  purchase: boolean;
  purchaser: boolean;
}) {
  return (
    input.household &&
    input.authorized &&
    !input.purchaser &&
    ((input.kind === "purchase" && input.amount > 0) ||
      (input.kind === "refund" && input.amount < 0 && input.purchase))
  );
}

/**
 * Settle a booking's purchaser before preview: a loan books only an authorized
 * household escrow disbursement or its refund; a bare Purchase needs a live
 * member purchaser or a household card, bank or stored-value account.
 */
function assignBookingPurchaser(
  input: FinancialBookingInput,
  account: Parameters<typeof liveHouseholdSpendingAccount>[0],
  row: { kind: string; amount: number },
  linked: boolean,
  proof: Parameters<typeof financialAccountPurchaser>[1],
  loanEscrowIds: ReadonlySet<string>,
): string | null {
  if (account?.identity.kind === "loan")
    return loanBookingSupported(account, row, input, loanEscrowIds)
      ? null
      : "Only a supported household loan escrow disbursement can book spending.";
  if (linked || input.purchaserId) return null;
  const purchaser = account && financialAccountPurchaser(account, proof);
  if (!purchaser && !liveHouseholdSpendingAccount(account))
    return "Choose a live member purchaser or confirm a household card, bank or stored-value account before creating a bare Purchase.";
  input.purchaserId = purchaser
    ? parseShortcodeFor("ledgerParty", purchaser.shortcode)
    : null;
  return null;
}

/** A loan account books only an authorized household escrow disbursement or its refund. */
function loanBookingSupported(
  account: Parameters<typeof liveHouseholdLoan>[0],
  row: { kind: string; amount: number },
  input: Pick<
    FinancialBookingInput,
    "transactionId" | "purchaseId" | "purchaserId"
  >,
  loanEscrowIds: ReadonlySet<string>,
) {
  return supportedLoanEscrow({
    household: liveHouseholdLoan(account),
    authorized: loanEscrowIds.has(input.transactionId),
    kind: row.kind,
    amount: row.amount,
    purchase: Boolean(input.purchaseId),
    purchaser: Boolean(input.purchaserId),
  });
}

type EscrowEvidenceRecord = Pick<
  typeof sourceTransactionRecord.$inferSelect,
  | "source"
  | "accountDescriptor"
  | "providerAccountId"
  | "providerData"
  | "providerAmount"
  | "rawDescription"
  | "merchant"
  | "sourceCategory"
>;

/**
 * One bank event's own statement rows prove an escrow movement when, on a
 * verified household-loan binding, any row reads as an escrow disbursement or
 * escrow refund. Loan payments and unverified (`loan_unknown`) rows never do.
 */
export function statementProvesLoanEscrow(
  records: readonly EscrowEvidenceRecord[],
  account: StatementLoanAccount,
  accounts: readonly StatementLoanAccount[],
): boolean {
  const observations = records.map((record) => ({
    providerAccountId: statementProviderAccountId(
      record.source,
      record.providerAccountId,
      record.providerData,
    ),
  }));
  return records.some((record, index) => {
    const { movementClass } = statementEffectiveMovement({
      providerAmountMinor: record.providerAmount,
      description: resolveRawDescription(record),
      merchant: record.merchant,
      sourceCategory: record.sourceCategory,
      loan: statementLoanInput(
        {
          source: record.source,
          account: record.accountDescriptor,
          providerAccountId: observations[index]!.providerAccountId,
        },
        account,
        accounts,
        observations,
      ),
    });
    return (
      movementClass === "escrow_disbursement" ||
      movementClass === "escrow_refund"
    );
  });
}

/** Nothing asks these now; stored Answers under either name still prove escrow. */
const ESCROW_ANSWER_FEATURES = [
  "loan-escrow-disbursement",
  "statement-history-loan-escrow-disbursement",
];

/**
 * Add the household-loan bookings whose escrow movement is proven in
 * Postgres: the accepted statement rows classify as escrow, or a confident
 * cached escrow `Answer` names the transaction or its statement event.
 * `supportedLoanEscrow` still enforces the kind and sign afterwards.
 */
async function withProvenLoanEscrow(
  db: Database,
  inputs: readonly FinancialBookingInput[],
  rows: readonly { id: string }[],
  bookingAccounts: readonly Parameters<typeof liveHouseholdLoan>[0][],
  authorized: ReadonlySet<string>,
): Promise<ReadonlySet<string>> {
  const candidates = inputs.flatMap((input, index) =>
    !authorized.has(input.transactionId) &&
    liveHouseholdLoan(bookingAccounts[index])
      ? [
          {
            code: input.transactionId,
            id: rows[index]!.id,
            accountId: bookingAccounts[index]!.id,
          },
        ]
      : [],
  );
  if (!candidates.length) return authorized;
  const q = getDb(db);
  const transactionIds = uniq(candidates.map((candidate) => candidate.id));
  const heads = await q
    .select({
      id: sourceTransactionRecord.id,
      transactionId: sourceTransactionRecord.acceptedTransactionId,
    })
    .from(sourceTransactionRecord)
    .where(
      and(
        // SAFETY: ids come from the live transaction rows read above.
        inArray(
          sourceTransactionRecord.acceptedTransactionId,
          transactionIds as never[],
        ),
        sql`${sourceTransactionRecord.id} = ${sourceTransactionRecord.eventId}`,
        notDeleted(sourceTransactionRecord),
      ),
    );
  const [records, answers, accounts] = await Promise.all([
    heads.length
      ? q
          .select()
          .from(sourceTransactionRecord)
          .where(
            and(
              inArray(
                sourceTransactionRecord.eventId,
                heads.map((head) => head.id),
              ),
              notDeleted(sourceTransactionRecord),
            ),
          )
      : Promise.resolve([]),
    q
      .select({ recordKey: answer.recordKey })
      .from(answer)
      .where(
        and(
          inArray(answer.feature, ESCROW_ANSWER_FEATURES),
          inArray(answer.recordKey, [
            ...transactionIds.map((id) => `financialTransaction:${id}`),
            ...heads.map((head) => `sourceTransactionRecord:${head.id}`),
          ]),
          sql`(
            (coalesce(${answer.output}->'value'->>'selectedIndex', ${answer.output}->>'selectedIndex') = '0'
              AND coalesce(${answer.output}->'value'->>'confidence', ${answer.output}->>'confidence', '') <> ${"low"})
            OR coalesce(${answer.output}->>'value', ${answer.output} #>> '{}') = ${"escrow_disbursement"})`,
        ),
      ),
    loadLiveEnrichedAccounts(db),
  ]);
  const answered = new Set(answers.map((row) => row.recordKey));
  const proven = new Set(authorized);
  for (const candidate of candidates) {
    const events = heads.filter((head) => head.transactionId === candidate.id);
    const account = accounts.find((row) => row.id === candidate.accountId);
    const byAnswer =
      answered.has(`financialTransaction:${candidate.id}`) ||
      events.some((head) => answered.has(`sourceTransactionRecord:${head.id}`));
    const byStatement =
      !!account &&
      events.some((head) =>
        statementProvesLoanEscrow(
          records.filter((record) => record.eventId === head.id),
          account,
          accounts,
        ),
      );
    if (byAnswer || byStatement) proven.add(candidate.code);
  }
  return proven;
}

/**
 * Preview several bookings against the same state: each read takes one
 * statement for the whole set, and each preview equals its own single
 * preview. Bookings that share state must not be previewed together for one
 * commit (see `commitFinancialBookingBatch`).
 */
export async function previewFinancialBookings(
  db: Database,
  raws: readonly FinancialBookingInput[],
  projections: readonly (BookingProjection | undefined)[] = [],
  loanEscrowIds: ReadonlySet<string> = new Set(),
) {
  return (
    await prepareBookingPreviews(
      db,
      raws,
      projections,
      undefined,
      loanEscrowIds,
    )
  ).previews;
}

/** Previews with the transaction rows they read, for a commit in the same snapshot. */
/**
 * Facts this transaction already read the way a booking preview reads them,
 * so the preview reuses them instead of reading again. A missing entry falls
 * back to the read.
 */
type KnownBookingFacts = {
  transactions: ReadonlyMap<string, FinancialTransactionDollars>;
  vendorIds: ReadonlyMap<string, VendorId>;
  /** Live categories by code and by id. */
  categories: ReadonlyMap<string, typeof spendingCategory.$inferSelect>;
  /** The accounts' live parties by code; a purchaser may be another party. */
  parties: ReadonlyMap<string, typeof ledgerParty.$inferSelect>;
  /** Accounts with their LedgerParty, by id. */
  accounts: ReadonlyMap<
    string,
    Awaited<ReturnType<typeof loadBookingAccounts>>[number]
  >;
  purchaserProofs: Awaited<ReturnType<typeof loadAccountPurchaserProofs>>;
  /** Every named transaction was created in this transaction. */
  fresh: true;
};

const loadBookingAccounts = (db: Database, ids: readonly string[]) =>
  getRelationalDb(db).query.financialAccount.findMany({
    where: {
      RAW: (account) =>
        relationalSql(
          account,
          // SAFETY: account ids come from stored transaction rows.
          inArray(financialAccount.id, ids as never[]),
        ),
    },
    with: { ledgerParty: true },
  });

/** Each code's known value, or null when any code must be read. */
const knownCodes = <T>(
  codes: readonly (string | null | undefined)[],
  known: ReadonlyMap<string, T> | undefined,
) =>
  known && codes.every((code) => !code || known.has(code))
    ? codes.map((code) => (code ? known.get(code)! : null))
    : null;

async function liveBookingCategories(
  db: Database,
  wanted: readonly string[],
  known: KnownBookingFacts | undefined,
) {
  const knownCategories = knownCodes(wanted, known?.categories);
  return new Map(
    (knownCategories
      ? knownCategories.flatMap((category) => (category ? [category] : []))
      : wanted.length
        ? await getDb(db)
            .select()
            .from(spendingCategory)
            .where(
              and(
                // SAFETY: wanted ids come from resolved or stored category references.
                inArray(spendingCategory.id, wanted as never[]),
                notDeleted(spendingCategory),
              ),
            )
        : []
    ).map((category) => [category.id, category]),
  );
}

/** The orders without a total this charge may pay instead of a new Purchase. A
 * commit is refused until the reviewer says which of the two it is. */
async function openOrdersBeside(
  db: Database,
  input: FinancialBookingInput,
  row: FinancialTransactionDollars,
  vendorId: VendorId,
  purchaserId: LedgerPartyId | null,
) {
  const date = row.transactionDate ?? row.postedDate;
  if (!date || input.economicRole !== "vendor") return [];
  const { orders } = await matchOpenOrder(db, {
    id: row.id,
    kind: row.kind,
    amountMinor: moneyToMinor(row.amount),
    merchant: row.merchant,
    date,
    vendorId,
    purchaserId,
    notThese: await loadDistinctPurchaseIds(db, [
      `financialTransaction:${row.id}`,
      `purchaseEvent:${row.id}`,
    ]),
  });
  return orders
    .map(({ shortcode }) => shortcode)
    .filter((code) => !input.rejectedPurchaseIds?.includes(code));
}

/** Each purchaser override's party id, and the live parties by id. */
async function bookingPurchasers(
  db: Database,
  codes: readonly (string | null | undefined)[],
  known: KnownBookingFacts | undefined,
) {
  const knownParties = knownCodes(codes, known?.parties);
  const purchaserIds =
    knownParties?.map((party) => party?.id ?? null) ??
    (await resolveOptional(db, "ledgerParty", codes));
  const wanted = uniq(purchaserIds.filter((id) => id !== null));
  const purchasers = new Map(
    (knownParties
      ? knownParties.flatMap((party) => (party ? [party] : []))
      : wanted.length
        ? await getDb(db)
            .select()
            .from(ledgerParty)
            .where(
              and(inArray(ledgerParty.id, wanted), notDeleted(ledgerParty)),
            )
        : []
    ).map((member) => [member.id, member]),
  );
  return { purchaserIds, purchasers };
}

/** Each row's account and date, and the purchaser proof for those dates. */
async function bookingAccountProofs(
  db: Database,
  rows: readonly FinancialTransactionDollars[],
  known: KnownBookingFacts | undefined,
) {
  const accountIds = uniq(rows.map((row) => row.accountId));
  const knownAccounts = knownCodes(accountIds, known?.accounts);
  const accounts = new Map(
    (
      knownAccounts?.flatMap((account) => (account ? [account] : [])) ??
      (await loadBookingAccounts(db, accountIds))
    ).map((account) => [account.id, account]),
  );
  const dated = rows.map((row) => ({
    account: accounts.get(row.accountId),
    date: row.transactionDate ?? row.postedDate,
  }));
  const needed = dated.flatMap(({ account, date }) =>
    account && !financialAccountPurchaser(account, undefined)
      ? [{ accountId: account.id, date }]
      : [],
  );
  const proofs =
    known &&
    needed.every(({ accountId, date }) =>
      known.purchaserProofs.has(accountPurchaserKey(accountId, date)),
    )
      ? known.purchaserProofs
      : await loadAccountPurchaserProofs(db, needed);
  return { dated, proofs };
}

async function prepareBookingPreviews(
  db: Database,
  raws: readonly FinancialBookingInput[],
  projections: readonly (BookingProjection | undefined)[] = [],
  known?: KnownBookingFacts,
  loanEscrowIds: ReadonlySet<string> = new Set(),
) {
  if (!raws.length) return { previews: [], rows: [] };
  const inputs = raws.map((raw) => financialBookingInput.parse(raw));
  const rows = await transactionsForBooking(
    db,
    inputs,
    projections,
    known?.transactions,
  );
  const names = rows.map((row, index) => {
    const fallback = row.merchant || row.rawDescription || "Reviewed spending";
    return inputs[index]!.economicRole === "reimbursement"
      ? (reimbursementDescriptor(row)?.name ?? fallback)
      : fallback;
  });
  const merchantHistories = [];
  for (const [index, input] of inputs.entries())
    merchantHistories.push(
      await resolveBookingVendor(db, input, rows[index]!.merchant),
    );
  const purchaseIds = await resolveOptional(
    db,
    "purchase",
    inputs.map((input) => input.purchaseId),
  );
  const loadedGraphs = await bookingGraphs(
    db,
    purchaseIds.filter((id) => id !== null),
  );
  const graphs = purchaseIds.map((purchaseId) => {
    if (!purchaseId) return { target: null, lines: [], attributions: [] };
    const graph = loadedGraphs.get(purchaseId);
    if (!graph)
      return constraintViolation("The selected Purchase is no longer live.");
    return graph;
  });
  const overrideIds =
    knownCodes(
      inputs.map((input) => input.spendingCategoryId),
      known?.categories,
    )?.map((category) => category?.id ?? null) ??
    (await resolveOptional(
      db,
      "spendingCategory",
      inputs.map((input) => input.spendingCategoryId),
    ));
  const categoryIds = inputs.map(
    (_, index) =>
      overrideIds[index] ??
      graphs[index]!.target?.spendingCategoryId ??
      rows[index]!.spendingCategoryId,
  );
  const liveCategories = await liveBookingCategories(
    db,
    uniq(categoryIds.filter((id) => id !== null)),
    known,
  );
  const categories = inputs.map((input, index) => {
    const categoryId = categoryIds[index];
    if (!categoryId) return null;
    const category = liveCategories.get(categoryId);
    if (!category && input.spendingCategoryId)
      return constraintViolation("The spending category is no longer live.");
    // Retired inherited defaults leave display unclassified; only explicit intent refuses.
    return category ?? null;
  });
  const vendorIds =
    knownCodes(
      inputs.map((input) => input.vendorId),
      known?.vendorIds,
    ) ??
    (await resolveOptional(
      db,
      "vendor",
      inputs.map((input) => input.vendorId),
    ));
  const { purchaserIds, purchasers } = await bookingPurchasers(
    db,
    inputs.map((input) => input.purchaserId),
    known,
  );
  for (const purchaserId of purchaserIds)
    if (purchaserId && purchasers.get(purchaserId)?.kind !== "member")
      return constraintViolation(
        "A purchaser override must name a live member LedgerParty.",
      );
  const storedAllocations = groupBy(
    (known?.fresh
      ? []
      : await getDb(db)
          .select()
          .from(financialTransactionAllocation)
          .where(
            and(
              inArray(
                financialTransactionAllocation.transactionId,
                uniq(rows.map((row) => row.id)),
              ),
              notDeleted(financialTransactionAllocation),
            ),
          )
          .orderBy(asc(financialTransactionAllocation.purchaseId))
    ).map(allocationDollars),
    (allocation) => allocation.transactionId,
  );
  const allocations = rows.map((row) => storedAllocations[row.id] ?? []);
  const capacities: Awaited<ReturnType<typeof bookingAction>>[] = [];
  for (const [index, input] of inputs.entries()) {
    const purchaseId = purchaseIds[index];
    const held = allocations[index]!;
    if (
      held.length &&
      !held.every((allocation) => allocation.purchaseId === purchaseId)
    )
      return constraintViolation(
        "This transaction already settles another Purchase. Review that allocation before booking.",
      );
    if (
      held.length &&
      cents(held.reduce((sum, allocation) => sum + allocation.amount, 0)) !==
        cents(rows[index]!.amount)
    )
      return constraintViolation(
        "Existing partial allocations require reconciliation before booking.",
      );
    const capacity = await bookingAction(
      db,
      input,
      rows[index]!,
      graphs[index]!,
    );
    if (
      input.beneficiaries !== undefined &&
      capacity.action !== "create_aggregate"
    )
      return constraintViolation(
        "Beneficiaries apply only to a new aggregate Expense; preserve existing spending attribution.",
      );
    capacities.push(capacity);
  }
  const beneficiaries = [];
  for (const input of inputs)
    beneficiaries.push(
      await readExpenseAttributionParties(db, input.beneficiaries),
    );
  const aggregates = inputs.flatMap((_, index) =>
    capacities[index]!.action === "create_aggregate" ? [index] : [],
  );
  const resolvedCategories = await resolveAggregateExpenseCategories(
    db,
    aggregates.map((index) => {
      return {
        purchaseId: purchaseIds[index]!,
        vendorId: vendorIds[index]!,
        spendingCategoryId: overrideIds[index]!,
        name: names[index]!,
      };
    }),
  );
  const effectiveCategories = new Map(
    aggregates.map((index, position) => [index, resolvedCategories[position]!]),
  );
  const existingCategories = [];
  for (const [index, graph] of graphs.entries())
    existingCategories.push(
      graph.lines.length
        ? (
            await getDb(db)
              .select({
                shortcode: expense.shortcode,
                // A suggestion saved between preview and commit must not
                // change what was reviewed.
                resolution: expenseSpendingCategoryResolutionSql("Expense", {
                  withoutSuggestions: true,
                }),
              })
              .from(expense)
              .where(
                and(
                  eq(expense.purchaseId, purchaseIds[index]!),
                  notDeleted(expense),
                ),
              )
              .orderBy(expense.id)
          ).map((line) => ({
            expenseId: parseShortcodeFor("expense", line.shortcode),
            resolution: parseExpenseCategoryResolution(line.resolution),
          }))
        : [],
    );
  const { dated, proofs } = await bookingAccountProofs(db, rows, known);
  const purchaserProofs = dated.map(({ account, date }) =>
    account && !financialAccountPurchaser(account, undefined)
      ? proofs.get(accountPurchaserKey(account.id, date))
      : undefined,
  );
  const escrowIds = await withProvenLoanEscrow(
    db,
    inputs,
    rows,
    dated.map(({ account }) => account),
    loanEscrowIds,
  );
  const openOrders: Awaited<ReturnType<typeof openOrdersBeside>>[] = [];
  for (const [index, input] of inputs.entries()) {
    const refusal = assignBookingPurchaser(
      input,
      dated[index]!.account,
      rows[index]!,
      Boolean(purchaseIds[index]),
      purchaserProofs[index],
      escrowIds,
    );
    if (refusal) return constraintViolation(refusal);
    const vendorId = vendorIds[index];
    const { account } = dated[index]!;
    openOrders.push(
      vendorId && !purchaseIds[index]
        ? await openOrdersBeside(
            db,
            input,
            rows[index]!,
            vendorId,
            purchaserIds[index] ??
              (account &&
                financialAccountPurchaser(account, purchaserProofs[index])
                  ?.id) ??
              null,
          )
        : [],
    );
  }
  const classificationRevisions = await bookingClassificationRevisions(
    db,
    inputs.map((_, index) =>
      [vendorIds[index], graphs[index]!.target?.vendorId].filter(
        (id): id is NonNullable<typeof id> => Boolean(id),
      ),
    ),
  );
  const previews = [];
  for (const [index, input] of inputs.entries()) {
    const row = rows[index]!;
    const category = categories[index]!;
    const capacity = capacities[index]!;
    const effectiveCategory = effectiveCategories.get(index);
    const { account } = dated[index]!;
    const purchaserProof = purchaserProofs[index];
    const decision = {
      // Reparse after inference so optional keys have the same order on commit replay.
      ...financialBookingInput.parse(input),
      categoryOverride: input.spendingCategoryId,
      spendingCategoryId: category
        ? parseShortcodeFor("spendingCategory", category.shortcode)
        : null,
      candidateCategoryId: category
        ? parseShortcodeFor("spendingCategory", category.shortcode)
        : null,
      existingCategories: existingCategories[index]!,
      action: capacity.action,
      ...(effectiveCategory ? { effectiveCategory } : {}),
    };
    const snapshot = digestValue({
      decision,
      row,
      graph: graphs[index]!,
      allocations: allocations[index]!,
      account,
      purchaserProof,
      category,
      merchantHistory:
        input.confirmsMerchant === false ? merchantHistories[index] : null,
      classificationRevision: classificationRevisions[index]!,
      ...(input.beneficiaries === undefined
        ? {}
        : { beneficiaries: beneficiaries[index] }),
    });
    previews.push(
      financialBookingPreview.parse({
        ...decision,
        purchaserSnapshot: digestValue({ account, purchaserProof }),
        snapshot,
        accountName: account?.name ?? "Account",
        funderName: account?.ledgerParty?.name ?? null,
        ...capacity,
        amount: row.amount,
        date: row.transactionDate ?? row.postedDate,
        name: names[index]!,
        ...(openOrders[index]!.length ? { openOrders: openOrders[index] } : {}),
      }),
    );
  }
  return { previews, rows };
}

/**
 * Each booking's classification policy revision: the live spending
 * categories, the Product category mappings, and the booking's own Vendors
 * (its Vendor and its target Purchase's Vendor). Every preview and commit path
 * uses this one definition; a policy change to another Vendor cannot change
 * this booking, so it is not part of its snapshot.
 */
async function bookingClassificationRevisions(
  db: Database,
  vendorSets: readonly (readonly string[])[],
): Promise<string[]> {
  if (!vendorSets.length) return [];
  const wanted = requestedRows(
    vendorSets.flatMap((vendors, ordinal) =>
      vendors.map((vendor) => ({ ordinal, vendor })),
    ),
    { ordinal: "int", vendor: "uuid" },
    "wanted",
  );
  const rows = await unwrapDb(db).execute<{ ordinal: number; policy: unknown }>(
    sql`
    WITH policy AS (
      SELECT
        (SELECT jsonb_agg(jsonb_build_array(id,name,"parentId") ORDER BY id) FROM "SpendingCategory" WHERE ${notDeleted("SpendingCategory")}) AS categories,
        (SELECT jsonb_agg(jsonb_build_array(id,"parentId",feature,"spendingCategoryMode","spendingCategoryId") ORDER BY id) FROM "ProductCategory" WHERE ${notDeleted("ProductCategory")}) AS mappings
    )
    SELECT booking.ordinal, jsonb_build_object(
      'categories', policy.categories,
      'mappings', policy.mappings,
      'vendors', (
        SELECT jsonb_agg(jsonb_build_array(v.id,v."spendingProfile",v."defaultSpendingCategoryId") ORDER BY v.id)
        FROM "Vendor" v
        WHERE v.id IN (SELECT ${wanted.col("vendor")} FROM ${wanted.from} WHERE ${wanted.col("ordinal")} = booking.ordinal)
          AND ${notDeleted("v")}
      )) AS policy
    FROM generate_series(0, ${vendorSets.length - 1}) AS booking(ordinal), policy
    ORDER BY booking.ordinal`,
    "objects",
  );
  return Promise.all(rows.map((row) => sha256Hex(JSON.stringify(row.policy))));
}

export async function loadFinancialBookingLineage(
  db: Database,
  transactionCode: FinancialBookingInput["transactionId"],
) {
  return (await loadFinancialBookingLineages(db, [transactionCode])).get(
    transactionCode,
  )!;
}

/** Each transaction's booked Expense lineage, read in three statements. */
async function loadFinancialBookingLineages(
  db: Database,
  transactionCodes: readonly FinancialBookingInput["transactionId"][],
) {
  const codes = uniq(transactionCodes);
  const lines = await getDb(db)
    .select()
    .from(expense)
    .where(
      and(inArray(expense.bookingTransactionCode, codes), notDeleted(expense)),
    )
    .orderBy(expense.id)
    .then((rows) => rows.map(dollarExpense));
  const attributions = await getDb(db)
    .select()
    .from(expenseAttribution)
    .innerJoin(expense, eq(expense.id, expenseAttribution.expenseId))
    .where(
      and(
        inArray(expense.bookingTransactionCode, codes),
        notDeleted(expense),
        notDeleted(expenseAttribution),
      ),
    )
    .orderBy(expenseAttribution.id)
    .then((rows) => rows.map(dollarJoinedExpense));
  const sourceClaims = await getDb(db)
    .select()
    .from(ledgerSourceClaim)
    .innerJoin(expense, eq(expense.id, ledgerSourceClaim.expenseId))
    .where(
      and(
        inArray(expense.bookingTransactionCode, codes),
        notDeleted(expense),
        notDeleted(ledgerSourceClaim),
      ),
    )
    .orderBy(ledgerSourceClaim.id)
    .then((rows) => rows.map(dollarJoinedExpense));
  return new Map(
    codes.map((code) => [
      code,
      {
        lines: lines.filter((line) => line.bookingTransactionCode === code),
        attributions: attributions.filter(
          (row) => row.Expense.bookingTransactionCode === code,
        ),
        sourceClaims: sourceClaims
          .filter((row) => row.Expense.bookingTransactionCode === code)
          .map((row) => ({
            ...row,
            // Preserve predecessor fingerprint key order and dollar values; storage bigint never enters JSON.
            LedgerSourceClaim: Object.fromEntries(
              Object.entries(row.LedgerSourceClaim).map(([key, value]) =>
                key === "targetAmountMinor"
                  ? [
                      "targetAmountAtClaim",
                      minorToMoney(row.LedgerSourceClaim.targetAmountMinor),
                    ]
                  : [key, value],
              ),
            ),
          })),
      },
    ]),
  );
}

/** A reviewed booking records choices; the event owner applies the money plan. */
async function replayBooking(
  db: Database,
  review: FinancialBookingPreview,
  row: Awaited<ReturnType<typeof transactionsForBooking>>[number],
) {
  if (!row.bookingDecisionFingerprint) return null;
  if (
    row.bookingDecisionFingerprint !==
      digestValue(financialBookingPreview.parse(review)) ||
    row.amount !== review.amount
  )
    return constraintViolation(
      "This transaction already has a different reviewed booking. Review its existing Expenses.",
    );
  const account = await getRelationalDb(db).query.financialAccount.findFirst({
    where: {
      RAW: (account, { eq }) =>
        relationalSql(account, eq(account.id, row.accountId)),
    },
    with: { ledgerParty: true },
  });
  const date = row.transactionDate ?? row.postedDate;
  const purchaserProof =
    account && !financialAccountPurchaser(account, undefined)
      ? (
          await loadAccountPurchaserProofs(db, [
            { accountId: account.id, date },
          ])
        ).get(accountPurchaserKey(account.id, date))
      : undefined;
  // Unknown remains unknown across access/owner changes; compare its proof too.
  if (review.purchaserSnapshot !== digestValue({ account, purchaserProof }))
    return constraintViolation(
      "The approved account or purchaser evidence changed.",
    );
  const allocations = await getDb(db)
    .select()
    .from(financialTransactionAllocation)
    .where(
      and(
        eq(financialTransactionAllocation.transactionId, row.id),
        notDeleted(financialTransactionAllocation),
      ),
    )
    .then((rows) => rows.map(allocationDollars));
  const allocation = allocations[0];
  if (
    allocations.length !== 1 ||
    !allocation ||
    cents(allocation.amount) !== cents(row.amount)
  )
    return constraintViolation("The approved booking allocation changed.");
  const graph = await bookingGraph(db, allocation.purchaseId);
  if (review.action === "link_existing") {
    const capacity = await bookingAction(db, review, row, graph);
    if (capacity.action !== "link_existing")
      return constraintViolation(
        "Existing itemized spending no longer covers the approved settlement.",
      );
  }
  if (!review.purchaseId && review.vendorId) {
    const vendorId = await resolveOrThrow(db, "vendor", review.vendorId);
    if (graph.target?.vendorId !== vendorId)
      return constraintViolation("The approved vendor changed.");
  }
  if (review.purchaseId && graph.target?.shortcode !== review.purchaseId)
    return constraintViolation("The approved Purchase changed.");
  const lineage = graph.lines.filter(
    (line) => line.bookingTransactionCode === review.transactionId,
  );
  if (
    review.action === "create_aggregate" &&
    (!lineage.length ||
      lineage.some(
        (line) =>
          line.cost === null || line.economicRole !== review.economicRole,
      ) ||
      lineage.reduce((sum, line) => sum + cents(line.cost ?? 0), 0) !==
        cents(row.amount))
  )
    return constraintViolation("The approved booking lineage changed.");
  return {
    purchaseId: parseShortcodeFor("purchase", graph.target!.shortcode),
    expenseId: lineage[0]
      ? parseShortcodeFor("expense", lineage[0].shortcode)
      : null,
    replayed: true,
  };
}
export async function commitFinancialBooking(
  db: Database,
  review: FinancialBookingPreview,
  member: ActorContext,
) {
  // Only a charge that creates its own Purchase books one.
  const actor: ActorContext = review.purchaseId
    ? member
    : { ...member, writeSource: "bank_booking" };
  return withMoneyLock(db, async (database) => {
    const id = await resolveOrThrow(
      database,
      "financialTransaction",
      review.transactionId,
    );
    const [held] = await getDb(database)
      .select()
      .from(decision)
      .where(
        and(
          eq(decision.subject, `purchaseEvent:${id}`),
          eq(decision.field, "bookingReview"),
        ),
      )
      .orderBy(sql`${decision.at} DESC`)
      .limit(1);
    if (isEqual(held?.value, review)) {
      const [row] = await transactionsForBooking(database, [review]);
      const result = await replayBooking(database, review, row!);
      if (!result)
        return constraintViolation("The approved booking receipt is missing.");
      return result;
    }
    const fresh = await previewFinancialBooking(database, {
      ...review,
      spendingCategoryId: review.categoryOverride,
    });
    const reviewedInput = financialBookingInput.parse({
      ...review,
      spendingCategoryId: review.categoryOverride,
    });
    const freshInput = financialBookingInput.parse({
      ...fresh,
      spendingCategoryId: fresh.categoryOverride,
    });
    if (
      fresh.snapshot !== review.snapshot ||
      fresh.name !== review.name ||
      fresh.date !== review.date ||
      fresh.action !== review.action ||
      !isEqual(reviewedInput, freshInput)
    )
      return constraintViolation(
        "Booking changed after review; preview it again",
      );
    if (fresh.openOrders)
      return constraintViolation(openOrderRefusal(fresh.openOrders));
    const actorKind =
      actor.channel === "system"
        ? ("system" as const)
        : actor.agentId
          ? ("agent" as const)
          : ("member" as const);
    const actorId = actor.agentId ?? actor.userId;
    const choices = Object.entries({
      ...freshInput,
      book: true,
      bookingReview: review,
    })
      .filter(([field]) => field !== "transactionId")
      .map(([field, value]) => ({
        channel: "assignment" as const,
        kind: value === null ? ("none" as const) : ("set" as const),
        subject: `purchaseEvent:${id}`,
        slot: field,
        field,
        value: jsonSnapshot.parse(value),
        other: null,
        actorKind,
        actorId,
      }));
    const rejected = await resolveAllOrThrow(
      database,
      "purchase",
      review.rejectedPurchaseIds ?? [],
    );
    await getDb(database)
      .insert(decision)
      .values([
        ...choices,
        ...rejected.map((purchaseId) => ({
          ...keptApart(id, purchaseId),
          actorKind,
          actorId,
        })),
      ]);
    const [ft] = await getDb(database)
      .select()
      .from(financialTransaction)
      .where(
        and(eq(financialTransaction.id, id), notDeleted(financialTransaction)),
      )
      .limit(1);
    if (!ft) {
      return constraintViolation("The selected transaction is no longer live.");
    }
    let purchaseUuid = review.purchaseId
      ? await resolveOrThrow(database, "purchase", review.purchaseId)
      : null;
    if (purchaseUuid) {
      const orders = await getDb(database)
        .select()
        .from(acceptedOrdersBoundTo((boundId) => eq(boundId, purchaseUuid!)));
      if (orders.length) await settleOrderEvidence(database, orders, { actor });
    } else {
      if (!fresh.vendorId) {
        return constraintViolation(
          "Select a Vendor before creating a Purchase.",
        );
      }
      const [vendorUuid, purchaserUuid] = await Promise.all([
        resolveOrThrow(database, "vendor", fresh.vendorId),
        fresh.purchaserId
          ? resolveOrThrow(database, "ledgerParty", fresh.purchaserId)
          : Promise.resolve(null),
      ]);
      const createdPurchase = await createPurchaseEventRecord(
        database,
        "purchase",
        {
          vendorId: vendorUuid,
          defaultTrade: review.trade,
          date: fresh.date,
          displayLabel: review.name,
          purchaserOverrideId: purchaserUuid,
          spendingCategoryId: null,
        },
        actor,
      );
      purchaseUuid = createdPurchase.id;
    }
    const confirmsMerchant = fresh.confirmsMerchant ?? true;
    // Reload live allocations under lock AFTER `settleOrderEvidence` and route
    // through the shared complete-set settlement writer, refusing unexpected
    // pre-existing splits while preserving explicit reviewed `confirmsMerchant`.
    await commitSettlementAllocations(
      database,
      [
        {
          transactionId: ft.id,
          next: [
            {
              purchaseId: purchaseUuid,
              amountMinor: ft.amount,
              confirmsMerchant,
            },
          ],
        },
      ],
      actor,
      {
        merchantConfirmation: "explicit",
        assertBefore: (before) => {
          const existing = before.get(ft.id) ?? [];
          if (existing.length === 0) return;
          const settledHere =
            existing.length === 1 &&
            existing[0]!.purchaseId === purchaseUuid &&
            existing[0]!.amountMinor === ft.amount;
          if (!settledHere) {
            return constraintViolation(
              "This transaction already has settlement allocations that differ from this booking. Review its existing allocations before booking.",
            );
          }
        },
      },
    );
    if (fresh.action === "create_aggregate") {
      const categoryUuid = review.categoryOverride
        ? await resolveOrThrow(
            database,
            "spendingCategory",
            review.categoryOverride,
          )
        : null;
      const createdExpense = await createPurchaseEventRecord(
        database,
        "expense",
        {
          purchaseId: purchaseUuid,
          name: review.name,
          cost: ft.amount,
          date: fresh.date,
          lineKind: "principal",
          lineBasis: "allocation",
          economicRole: review.economicRole,
          costType: review.costType,
          trade: review.trade,
          bookingTransactionCode: ft.shortcode,
          spendingCategoryId: categoryUuid,
        },
        actor,
      );
      if (review.beneficiaries?.length) {
        const partyIds = await resolveOptional(
          database,
          "ledgerParty",
          review.beneficiaries.map((share) => share.partyId),
        );
        await createPurchaseEventRecords(
          database,
          "ExpenseAttribution",
          review.beneficiaries.map((share, index) => ({
            expenseId: createdExpense.id,
            role: "beneficiary" as const,
            ledgerPartyId: partyIds[index] ?? null,
            weight: share.weight,
          })),
          actor,
        );
      }
    }
    await dismissNeedsYouForRecord(database, "financialTransaction", id);
    if (review.purchaseId)
      await refreshAllocatedOrderReview(database, purchaseUuid);
    if (
      review.purchaseId &&
      fresh.action === "create_aggregate" &&
      (await recordOpenOrderJoin(database, actor, purchaseUuid))
    )
      await reconcileSiblingSettlementReviews(database, actor, purchaseUuid);
    const saved = await readSettlementBooking(
      database,
      id,
      review.transactionId,
    );
    if (!saved) {
      return constraintViolation("Booking is waiting for evidence");
    }
    await getDb(database)
      .update(financialTransaction)
      .set({
        bookingDecisionFingerprint: digestValue(
          financialBookingPreview.parse(review),
        ),
        bookingExpenseFingerprint: digestValue(
          await loadFinancialBookingLineage(database, review.transactionId),
        ),
      })
      .where(eq(financialTransaction.id, id));
    return {
      purchaseId: parseShortcodeFor("purchase", saved.purchaseId),
      expenseId: saved.expenseId
        ? parseShortcodeFor("expense", saved.expenseId)
        : null,
      replayed: false,
    };
  });
}

export async function bookFinancialTransaction(
  db: Database,
  raw: FinancialBookingInput,
  actor: ActorContext,
) {
  return commitFinancialBooking(
    db,
    await previewFinancialBooking(db, raw),
    actor,
  );
}
