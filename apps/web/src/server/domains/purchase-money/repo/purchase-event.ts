import { cardLastFoursOn } from "@cubby/schemas/financial-account";
import {
  financialSpendingAdvice,
  financialSpendingCostType,
} from "@cubby/schemas/financial-booking";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { sourceActor, type KernelGapAction } from "@cubby/schemas/kernel/stage";
import { RECONCILIATION_TOLERANCE } from "@cubby/schemas/purchase";
import {
  statementMerchantIdentityInput,
  statementMerchantKey,
  STATEMENT_SELLER_RESEARCH,
  STATEMENT_SELLER_UNKNOWN,
  statementSellerCandidates,
  statementMerchantSupportInput,
  statementEscrowInput,
} from "@cubby/schemas/statement-answers";
import { cents, minorToMoney } from "@cubby/shared";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import {
  householdLocalDate,
  plainDateDaysBetween,
  shiftPlainDate,
} from "~/lib/household-date";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  canonicalUuids,
  idOrShortcodeIn,
  uuidArrayParam,
} from "~/server/db/helpers/query";
import { activeRecordKeySql } from "~/server/db/helpers/record-key";
import { decision, recordKey } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  expense,
  expenseAttribution,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  ledgerParty,
  purchase,
  product,
  purchasePaymentEvidence,
  entityAttachment,
  entityExternalId,
  entityLink,
  shipment,
  sourceOrderObservation,
  sourceTransactionRecord,
  spendingCategory,
  vendor,
  vendorAccount,
  email,
} from "~/server/db/schema";
import { financialAccountPurchaser } from "~/server/domains/financial-account/policy/purchaser";
import { allocationSetViolation } from "~/server/domains/financial-transaction/policy/allocation-set";
import { bookingAction } from "~/server/domains/financial-transaction/policy/booking-action";
import { statementBookingRows } from "~/server/domains/financial-transaction/policy/booking-rows";
import {
  availableSpendingMinor,
  recordedSpendingOutcome,
  type CapacityRead,
} from "~/server/domains/financial-transaction/policy/recorded-spending";
import {
  opposesSettlementDirection,
  purchaseSettlementDirection,
} from "~/server/domains/financial-transaction/policy/settlement-direction";
import { spendingCategoryForDiscovery } from "~/server/domains/financial-transaction/policy/spending-category";
import { spendingBlocker } from "~/server/domains/financial-transaction/policy/spending-prerequisites";
import {
  DUPLICATE_SPEND_DAY_WINDOW,
  duplicatePurchaseCandidatesSql,
  duplicateSpendCandidatesSql,
  type DuplicatePurchaseMatchKind,
  type DuplicatePurchaseRow,
  type DuplicateSpendRow,
} from "~/server/domains/financial-transaction/repo/duplicate-spend";
import {
  purchaseFinancialMismatch,
  vendorExpenseAggregate,
} from "~/server/domains/financial-transaction/repo/financial-reconciliation";
import { manualTransactionEvidence } from "~/server/domains/financial-transaction/repo/manual-evidence";
import {
  acceptedOccurrences,
  transactionAllocations,
  purchaseAllocations,
  idsFor,
  purchaseExpenses,
  bookingAttachments,
  bookingExternalIds,
  bookingLinks,
  purchaseShipments,
  unlinkedProductExpenses,
  expenseAttributions,
  vendorPurchases,
  accountCore,
  accountCoreColumns,
  amountDayValue,
  bookingExpenses,
  transactionCandidates,
  amountPayments,
  purchaseRemainderBands,
  purchasesForCharge,
  purchasePayments,
  orderPayments,
  vendorMerchants,
  vendorIdentityRows,
} from "~/server/domains/financial-transaction/repo/money-read-indexes";
import {
  allocationRecords,
  attributionRecords,
  bookingVendors,
  expenseRecords,
  purchaseEventTables,
  purchaseRecords,
  restorePurchaseValues,
} from "~/server/domains/financial-transaction/repo/purchase-event-records";
import {
  postingGraceEndSql,
  purchasePostingStartSql,
} from "~/server/domains/financial-transaction/repo/settlement-grace";
import {
  duplicatePurchaseCohort,
  duplicateSpendCohort,
  missingPurchasePaperwork,
  purchaseHasOrderOwner,
  settlementCohort,
} from "~/server/domains/financial-transaction/repo/work-facts";
import { resolvePurchaseOwner } from "~/server/domains/purchase-money/policy/order-identity";
import { paymentBankEventKey } from "~/server/domains/purchase-money/policy/payment-keys";
import {
  orderEvidence,
  retainedPaymentEvidence,
} from "~/server/domains/purchase-money/repo/order-evidence";
import { reconcileOrderPurchase } from "~/server/domains/purchase-money/repo/order-purchase-event";
import {
  orderProofDependencies,
  paymentMatching,
  type PaymentMatchInput,
} from "~/server/domains/purchase-money/repo/payment-match";
import {
  KEYED_PAYMENT_DAYS,
  PURCHASE_CANDIDATE_DAYS,
  purchaseEventDependents,
} from "~/server/domains/purchase-money/repo/purchase-event-dependents";
import type {
  Input,
  PurchaseEventBankInput,
} from "~/server/domains/purchase-money/repo/purchase-event-input";
import {
  purchaseEventTargets,
  recordPurchaseValue as record,
  rejectedRecord,
} from "~/server/domains/purchase-money/repo/purchase-record";
import { purchaserMembers } from "~/server/domains/purchase-money/repo/purchaser-read-indexes";
import { independentBankOccurrences } from "~/server/domains/transaction-import/repo/statement-evidence";
import {
  bookingVendorCreations,
  bookingVendorSelection,
} from "~/server/domains/vendor/policy/booking-vendor";
import {
  distinctVendorPairs,
  vendorNameResolution,
} from "~/server/domains/vendor/policy/vendor-identity";
import {
  offerStandingFact,
  standingFactKey,
  standingFactRef,
  standingFactSubject,
} from "~/server/domains/work/repo/standing-facts";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { evaluateLiveQuality } from "~/server/generic/data-quality/repo/stored";
import {
  bindingWrites,
  defineReconciler,
  indexKey,
  recordSubject,
  scopeOwnerKey,
  source,
  type Binding,
  type ColumnRef,
  type Pure,
  type Reads,
  type ScopeReads,
} from "~/server/kernel/declare";
import { rowKey } from "~/server/kernel/keys";
import { decisionKey, recordIdentity } from "~/server/kernel/keys";

import type { purchaseAsks } from "../service/purchase-asks";
import { conservedChargeFirstAllocation } from "./first-allocation-proof";
import {
  chargeSettlementRule,
  orderedChargeSettlementRule,
  keyedChargeSettlement,
} from "./keyed-charge-settlement";
import { loadOrderPurchaseInput } from "./order-purchase-input";
import { provenOrderSettlement } from "./proven-order-settlement";
import {
  conservesPurchaseRewrite,
  purchaseConservationFacts,
} from "./purchase-money-facts";

type ChargeRoutingInput = Input & {
  vendorDistinctions: ReadonlySet<string>;
  sellerCandidates: readonly string[] | null;
  sellerConfirmedUnknown: boolean;
  cashPurchaser: string | null;
  reviewPurchaseIds: ReadonlySet<string>;
  sourcesByTransaction: ReadonlyMap<
    string,
    readonly (typeof sourceTransactionRecord.$inferSelect)[]
  >;
  vendorAccounts: readonly (typeof vendorAccount.$inferSelect)[];
  peerCharges: readonly (typeof financialTransaction.$inferSelect)[];
  peerAllocations: readonly (typeof financialTransactionAllocation.$inferSelect)[];
  peerPurchaseOwners: ReadonlySet<string>;
  bookedExpenses: readonly (typeof expense.$inferSelect)[];
  statementHeads: readonly (typeof sourceTransactionRecord.$inferSelect)[];
  statementOwners: readonly (typeof sourceTransactionRecord.$inferSelect)[];
  /** Statement rows the scope's stored bindings name, with their successors. */
  statementRecords: readonly StatementRecord[];
};

function uniqueSellerCandidates(input: ChargeRoutingInput, c: Pure) {
  const ids = new Set(
    (input.sellerCandidates ?? []).map((code) => c.reference("vendor", code)),
  );
  return input.vendors.filter((row) => !row.deletedAt && ids.has(row.id));
}

const tableReads = [
  source.table(product, ["name", "deletedAt"]),
  source.table(email, ["receivedAt", "mailboxId", "messageId", "checksum"]),
  source.table(
    financialTransaction,
    [
      "accountId",
      "kind",
      "status",
      "amount",
      "transactionDate",
      "postedDate",
      "merchant",
      "rawDescription",
      "itemizationExpectation",
      "deletedAt",
    ],
    [transactionCandidates],
    ["ledgerTransferId"],
  ),
  source.table(financialAccount, accountCoreColumns, [accountCore]),
  source.table(
    sourceTransactionRecord,
    [
      "eventId",
      "providerStatus",
      "providerTransactionId",
      "providerAccountId",
      "source",
      "amount",
      "statementDate",
      "deletedAt",
      "acceptedTransactionId",
      "accountId",
      "currentObservationId",
      "identityKind",
      "identityScope",
      "providerIdentity",
      "physicalImportId",
      "physicalPosition",
      "disposition",
      "supersededByEventId",
      "withdrawnAt",
      "replacementObservationId",
      "reviewState",
      "retiredAt",
    ],
    [acceptedOccurrences],
  ),
  source.table(
    ledgerParty,
    ["kind", "userId", "deletedAt"],
    [purchaserMembers],
  ),
  source.table(vendorAccount, ["vendorId", "ledgerPartyId", "deletedAt"]),
  // SAFETY: the target declares columns of this exact table.
  source.table(
    purchase,
    purchaseRecords.columns as (keyof typeof purchase.$inferSelect)[],
    [vendorPurchases, purchaseRemainderBands],
  ),
  // SAFETY: the target declares columns of this exact table.
  source.table(
    expense,
    expenseRecords.columns as (keyof typeof expense.$inferSelect)[],
    [purchaseExpenses, unlinkedProductExpenses, bookingExpenses],
  ),
  source.table(
    financialTransactionAllocation,
    [
      "transactionId",
      "purchaseId",
      "amountMinor",
      "confirmsMerchant",
      "deletedAt",
    ],
    [transactionAllocations, purchaseAllocations],
  ),
  source.table(
    expenseAttribution,
    ["expenseId", "role", "ledgerPartyId", "weight", "deletedAt"],
    [expenseAttributions],
  ),
  source.table(
    vendor,
    ["name", "aliases", "itemizationExpectation", "orderEvidence", "deletedAt"],
    [vendorMerchants, vendorIdentityRows],
    ["systemKey"],
  ),
  source.table(spendingCategory, ["deletedAt"]),
  source.table(
    entityAttachment,
    ["entityId", "deletedAt"],
    [bookingAttachments],
  ),
  source.table(
    entityExternalId,
    ["entityId", "deletedAt"],
    [bookingExternalIds],
  ),
  source.table(
    entityLink,
    ["fromEntityId", "toEntityId", "deletedAt"],
    [bookingLinks],
  ),
  source.table(shipment, ["purchaseId", "deletedAt"], [purchaseShipments]),
  source.table(
    purchasePaymentEvidence,
    ["purchaseId", "amountMinor", "chargedAt", "tender", "cardLastFour"],
    [amountPayments, purchasePayments, orderPayments],
  ),
  source.table(
    recordKey,
    ["scopeKind", "scopeKey", "entity", "entityId"],
    undefined,
    ["mergedAt", "rejectedAt"],
  ),
  source.table(entityIdentity, [
    "kind",
    "shortcode",
    "deletedAt",
    "mergedIntoId",
  ]),
  source.table(
    decision,
    ["subject", "other", "channel", "kind", "value", "at"],
    undefined,
    ["slot"],
  ),
];
/**
 * Keep a record this scope does not re-derive. A member's decisions on its
 * own fields still apply, so a gap never swallows an edit.
 */
function keep(c: Pure, target: ColumnRef, key: string) {
  const id = c.recordId(target, key);
  const stored = c.stored(target, key);
  const decided =
    !!id &&
    !!stored &&
    !stored.deletedAt &&
    [
      ...c.assignments(recordSubject(target.entity ?? target.name, id)).keys(),
    ].some((field) => target.columns.includes(field));
  if (decided) record(c, target, key, {});
  else c.retire(target, key, "keep");
}
type StatementRecord = Pick<
  typeof sourceTransactionRecord.$inferSelect,
  | "id"
  | "eventId"
  | "currentObservationId"
  | "deletedAt"
  | "retiredAt"
  | "withdrawnAt"
  | "disposition"
  | "supersededByEventId"
  | "replacementObservationId"
>;
/**
 * Every statement row a stored binding names, read by id so an occurrence
 * this charge no longer reaches through its record keys (merged or moved) is
 * still judged, plus each observation's owning occurrence and every
 * supersession successor. Each id is requested once, so a cycle ends.
 */
async function boundStatementRecords(
  scoped: ScopeReads,
  bindings: readonly Binding[],
) {
  const records = new Map<
    string,
    typeof sourceTransactionRecord.$inferSelect
  >();
  const requested = new Set<string>();
  let next = bindings.flatMap(({ fact, basis }) =>
    basis !== "baseline" && fact.kind === "statementObservation"
      ? [fact.id]
      : [],
  );
  while (next.length) {
    const ids = [...new Set(next)].filter((id) => !requested.has(id));
    for (const id of ids) requested.add(id);
    next = [];
    if (!ids.length) break;
    for (const row of (
      await scoped.rows(sourceTransactionRecord, ids)
    ).values()) {
      records.set(row.id, row);
      for (const id of [
        row.eventId,
        row.supersededByEventId,
        row.replacementObservationId,
      ])
        if (id && !requested.has(id)) next.push(id);
    }
  }
  return [...records.values()];
}
/**
 * A booking that waits keeps its records and exactly the statement bindings
 * of its current evidence. Each bound statement row resolves to its owning
 * occurrence (an observation through its `eventId`), then along its
 * supersession chain to the terminal occurrence; a revision or replacement
 * without a recorded successor event is superseded too. A live terminal
 * binds itself and its current observation; a deleted, retired, withdrawn or
 * ignored one, or a chain that loops or loses its successor, loses the
 * binding. A moved binding never re-binds a fact a live occurrence or
 * unjudged evidence already holds, in any basis. Bindings whose rows this
 * read did not load stay as stored.
 */
export function retained(c: Pure, records: readonly StatementRecord[]) {
  const byId = new Map<string, StatementRecord>(
    records.map((row) => [row.id, row]),
  );
  const superseded = (row: StatementRecord) =>
    row.supersededByEventId !== null || row.replacementObservationId !== null;
  // `undefined`: unjudged, keep as stored. Otherwise the facts it binds now
  // and whether it reached them through supersession.
  const resolve = (
    id: string,
  ): { ids: readonly string[]; moved: boolean } | undefined => {
    const row = byId.get(id);
    if (!row) return undefined;
    // A retired occurrence may name another event; only an observation
    // belongs to the occurrence its eventId names.
    const owner =
      row.id !== row.eventId && !row.retiredAt ? byId.get(row.eventId) : row;
    if (!owner) return undefined;
    let terminal = owner;
    let replacement: string | null = null;
    const seen = new Set<string>();
    while (superseded(terminal)) {
      if (seen.has(terminal.id)) return { ids: [], moved: true };
      seen.add(terminal.id);
      replacement = terminal.replacementObservationId ?? replacement;
      const successor =
        terminal.supersededByEventId ??
        (terminal.replacementObservationId
          ? byId.get(terminal.replacementObservationId)?.eventId
          : undefined);
      const next = successor ? byId.get(successor) : undefined;
      if (!next) return { ids: [], moved: true };
      terminal = next;
    }
    const moved = terminal !== owner;
    if (
      terminal.deletedAt ||
      terminal.retiredAt ||
      terminal.withdrawnAt ||
      terminal.disposition === "ignored"
    )
      return { ids: [], moved };
    return {
      ids: [terminal.id, terminal.currentObservationId ?? replacement].filter(
        (fact): fact is string => !!fact,
      ),
      moved,
    };
  };
  type Bound = {
    fact: Binding["fact"];
    eventKey: string;
    basis: "proven" | "decision";
  };
  const claimed = new Set<string>();
  const emitted = new Set<string>();
  const emit = ({ fact, eventKey, basis }: Bound) => {
    const slot = JSON.stringify([fact.id, basis]);
    if (emitted.has(slot)) return;
    emitted.add(slot);
    claimed.add(fact.id);
    c.bind(fact, eventKey, basis);
  };
  const moved: Bound[] = [];
  for (const { fact, eventKey, basis } of c.existingBindings()) {
    if (basis === "baseline") {
      c.keepBaselineBinding(fact, eventKey);
      continue;
    }
    if (fact.kind !== "statementObservation") {
      c.bind(fact, eventKey, basis);
      continue;
    }
    const resolved = resolve(fact.id);
    if (!resolved) emit({ fact, eventKey, basis });
    else
      for (const id of resolved.ids) {
        const binding = { fact: { ...fact, id }, eventKey, basis };
        if (resolved.moved) moved.push(binding);
        else emit(binding);
      }
  }
  // Live occurrences and unjudged evidence keep their own bindings first; a
  // moved binding takes only a fact none of them holds in any basis.
  for (const binding of moved) if (!claimed.has(binding.fact.id)) emit(binding);
  for (const target of purchaseEventTargets)
    for (const key of c.existing(target)) keep(c, target, key);
}
/**
 * Member decisions on the booking itself hold it once its charge stops
 * supporting spending. `book` only permits a lump and holds nothing.
 */
function decidedBooking(c: Pure, subject: string) {
  return (
    [...c.assignments(subject).keys()].some((field) => field !== "book") ||
    purchaseEventTargets.some((target) =>
      c.existing(target).some((key) => {
        const id = c.recordId(target, key);
        return (
          !!id &&
          c.assignments(recordSubject(target.entity ?? target.name, id)).size >
            0
        );
      }),
    )
  );
}
/** Whether a Purchase this scope created holds spending of another charge or author. */
function holdsOtherSpending(c: Pure, input: Input, purchaseId: string | null) {
  const own = new Set(
    purchaseEventTargets.flatMap((target) =>
      c.existing(target).map((key) => c.recordId(target, key)),
    ),
  );
  return (
    input.expenses.some(
      (row) =>
        !row.deletedAt && row.purchaseId === purchaseId && !own.has(row.id),
    ) ||
    input.allocations.some(
      (row) =>
        !row.deletedAt &&
        row.purchaseId === purchaseId &&
        row.transactionId !== input.key,
    )
  );
}
function ownKey(c: Pure, target: ColumnRef, fallback: string) {
  return c.existing(target)[0] ?? fallback;
}
function graph(
  input: Input,
  purchaseId: string,
  without: ReadonlySet<string | null> = new Set(),
): CapacityRead {
  return {
    lines: input.expenses
      .filter(
        (row) =>
          !row.deletedAt &&
          row.purchaseId === purchaseId &&
          !without.has(row.id) &&
          !input.carriedExpenseIds.includes(row.id),
      )
      .map((row) => ({ ...row, costMinor: row.cost })),
    settlements: input.allocations
      .filter((row) => !row.deletedAt && row.purchaseId === purchaseId)
      .flatMap((row) => {
        const transaction = input.transactions.find(
          (t) => t.id === row.transactionId,
        );
        if (!transaction) return [];
        const account = input.accounts.find(
          (a) => a.id === transaction.accountId,
        );
        return [
          {
            ...row,
            transactionCode: transaction.shortcode,
            transactionAmountMinor: transaction.amount,
            allocatedMinor: input.allocations
              .filter((a) => !a.deletedAt && a.transactionId === transaction.id)
              .reduce((sum, a) => sum + a.amountMinor, 0n),
            deleted: !!transaction.deletedAt,
            accountDeleted: !account || !!account.deletedAt,
            status: transaction.status,
            ledgerTransferId: transaction.ledgerTransferId,
            kind: transaction.kind,
          },
        ];
      }),
  };
}

type StatementCharge = ChargeRoutingInput["transactions"][number];

function statementHeadProof(
  input: ChargeRoutingInput,
  charge: StatementCharge,
) {
  const owners =
    charge.id === input.key
      ? input.statementOwners
      : (input.sourcesByTransaction.get(charge.id) ?? []);
  const liveHeads = owners.filter(
    (owner) =>
      !owner.retiredAt &&
      !owner.withdrawnAt &&
      !owner.supersededByEventId &&
      !owner.replacementObservationId &&
      owner.disposition !== "ignored",
  );
  if (!liveHeads.length) return "missing";
  const heads = liveHeads.map((owner) =>
    owner.reviewState === "ready" &&
    owner.disposition === "open" &&
    (owner.accountId === null || owner.accountId === charge.accountId)
      ? input.statementHeads.find(
          (head) =>
            head.id === owner.currentObservationId &&
            !head.deletedAt &&
            head.amount === charge.amount &&
            (head.statementDate === charge.transactionDate ||
              head.statementDate === charge.postedDate),
        )
      : undefined,
  );
  if (heads.some((head) => !head)) return "conflicting";
  if (heads.every((head) => head?.providerStatus === "posted")) return "posted";
  return heads.every(
    (head) =>
      head?.providerStatus === "posted" || head?.providerStatus === "pending",
  )
    ? "pending"
    : "missing";
}

export const orderPurchaser = (
  input: Pick<ChargeRoutingInput, "vendorAccounts">,
  row: Pick<
    ChargeRoutingInput["purchases"][number],
    "vendorAccountId" | "vendorId" | "purchaserOverrideId"
  >,
) =>
  row.purchaserOverrideId ??
  input.vendorAccounts.find(
    (account) =>
      account.id === row.vendorAccountId &&
      account.vendorId === row.vendorId &&
      !account.deletedAt,
  )?.ledgerPartyId;

/**
 * Every party {@link orderPurchaser} can name for these Purchases: a charge
 * can take a recorded Purchase's purchaser, so its booking must load them.
 */
export const recordedPurchaserIds = (
  purchases: readonly Pick<
    ChargeRoutingInput["purchases"][number],
    "purchaserOverrideId"
  >[],
  vendorAccounts: ChargeRoutingInput["vendorAccounts"],
) => [
  ...purchases.flatMap((row) =>
    row.purchaserOverrideId ? [row.purchaserOverrideId] : [],
  ),
  ...vendorAccounts.flatMap((row) =>
    row.ledgerPartyId ? [row.ledgerPartyId] : [],
  ),
];

type KeyedProofPreview =
  | { fact: "posted statement" }
  | { fact: "dated payment"; purchaseId: string; day: string };

type ChargeAccount = ChargeRoutingInput["accounts"][number];

function accountSupportsPurchaser(
  account: ChargeAccount | undefined,
  purchaser: string,
  day: string,
): account is ChargeAccount {
  return (
    account?.ledgerPartyId === purchaser &&
    (!account.primaryCardholderId ||
      account.primaryCardholderId === purchaser) &&
    ![...account.authorizedUsers, ...account.fundingPeriods].some(
      (period) =>
        period.ledgerPartyId !== purchaser &&
        (!period.validFrom || period.validFrom <= day) &&
        (!period.validTo || period.validTo >= day),
    )
  );
}

function paymentFitsAccount(
  payment: ChargeRoutingInput["payments"][number] | undefined,
  account: ChargeAccount,
  day: string,
) {
  return (
    (payment?.tender !== "stored_value" ||
      account.identity.kind === "stored_value") &&
    (payment?.tender !== "card" || account.identity.kind === "credit_card") &&
    (!payment?.cardLastFour ||
      cardLastFoursOn(account.cardNumbers, day).includes(payment.cardLastFour))
  );
}

function blocksAutomaticCharge(
  input: ChargeRoutingInput,
  charge: StatementCharge,
  row: ChargeRoutingInput["purchases"][number],
  capacity: CapacityRead,
  remaining: bigint | null,
) {
  const date = charge.transactionDate ?? charge.postedDate;
  return (
    (remaining === 0n &&
      capacity.settlements.some((leg) => {
        const settled = input.transactions.find(
          (row) => row.id === leg.transactionId,
        );
        const day = settled?.transactionDate ?? settled?.postedDate ?? row.date;
        return (
          leg.transactionId !== charge.id &&
          leg.transactionAmountMinor === charge.amount &&
          (!day ||
            !date ||
            Math.abs(plainDateDaysBetween(day, date)) <=
              PURCHASE_CANDIDATE_DAYS) &&
          !(input.sourcesByTransaction.get(charge.id) ?? []).some((own) =>
            (input.sourcesByTransaction.get(leg.transactionId) ?? []).some(
              (other) => independentBankOccurrences(own, other),
            ),
          )
        );
      })) ||
    (remaining !== 0n &&
      (remaining === null ||
        (charge.amount < 0n
          ? remaining > charge.amount
          : remaining < charge.amount)) &&
      input.payments.some(
        (payment) =>
          payment.purchaseId === row.id &&
          payment.amountMinor === charge.amount &&
          payment.chargedAt === null,
      ))
  );
}

function soleKeyedSeller(
  input: ChargeRoutingInput,
  charge: StatementCharge,
  vendorId: string,
) {
  const key = standingFactKey("vendorMerchant", {
    description: charge.rawDescription ?? charge.merchant,
  });
  const matches = input.vendors.filter(
    (row) =>
      !row.deletedAt &&
      [row.name, ...row.aliases].some(
        (name) => statementMerchantKey(name) === key,
      ),
  );
  return matches.length === 1 && matches[0]!.id === vendorId;
}

/** The same amount/date edges drive discovery in both directions. */
function keyedPurchase(
  input: ChargeRoutingInput,
  c: Pure,
  charge: StatementCharge,
  vendorId: string,
  purchaser: string,
  // Counterfactuals classify a gap only. The allocation caller supplies no preview.
  preview?: KeyedProofPreview,
  blocked = false,
) {
  const vendor = input.vendors.find(
    (row) => row.id === vendorId && !row.deletedAt,
  );
  const date = charge.transactionDate ?? charge.postedDate;
  if (
    !date ||
    !vendor ||
    charge.kind !== "purchase" ||
    (charge.status !== "posted" && preview?.fact !== "posted statement") ||
    charge.amount <= 0n ||
    input.bookedExpenses.some(
      (row) => row.bookingTransactionCode === charge.shortcode,
    )
  )
    return null;
  if (
    preview?.fact !== "posted statement" &&
    statementHeadProof(input, charge) !== "posted"
  )
    return null;
  const sameSeller = (row: typeof charge) =>
    standingFactKey("vendorMerchant", {
      description: row.rawDescription ?? row.merchant,
    }) &&
    [vendor.name, ...vendor.aliases].some(
      (name) =>
        statementMerchantKey(name) ===
        standingFactKey("vendorMerchant", {
          description: row.rawDescription ?? row.merchant,
        }),
    );
  if (!sameSeller(charge)) return null;
  const unused = (peer: typeof charge) =>
    !peer.deletedAt &&
    !peer.ledgerTransferId &&
    peer.kind === "purchase" &&
    peer.amount === charge.amount &&
    ["observed", "pending", "posted"].includes(peer.status) &&
    !input.peerAllocations.some(
      (row) => !row.deletedAt && row.transactionId === peer.id,
    );
  const accountOf = (peer: typeof charge) =>
    input.accounts.find((row) => row.id === peer.accountId && !row.deletedAt);
  const splitOrders: Array<{
    row: ChargeRoutingInput["purchases"][number];
    days: string[];
  }> = [];
  const orders = input.purchases.flatMap((row) => {
    if (row.deletedAt || row.vendorId !== vendorId || !row.orderId) return [];
    if (orderPurchaser(input, row) !== purchaser) return [];
    const capacity = graph(input, row.id);
    if (
      opposesSettlementDirection(purchaseSettlementDirection(capacity.lines), {
        amountMinor: charge.amount,
        kind: charge.kind,
      })
    )
      return [];
    const remaining = availableSpendingMinor(capacity, charge.amount);
    const payments = input.payments.filter(
      (payment) => payment.purchaseId === row.id,
    );
    if (remaining !== null && remaining > charge.amount) {
      const paymentDays = payments.flatMap((payment) =>
        payment.chargedAt ? [householdLocalDate(payment.chargedAt)] : [],
      );
      splitOrders.push({
        row,
        days: paymentDays.length ? paymentDays : row.date ? [row.date] : [],
      });
      return [];
    }
    if (
      remaining !== charge.amount ||
      capacity.lines.some(
        (line) => line.bookingTransactionCode || line.economicRole !== "vendor",
      )
    )
      return [];
    const [payment] = payments;
    const paymentDay = payment?.chargedAt
      ? householdLocalDate(payment.chargedAt)
      : preview?.fact === "dated payment" && preview.purchaseId === row.id
        ? preview.day
        : null;
    // Split tickets retain one identical leg per traveller, each its own
    // equal charge; the leg left after the others settled is this charge's.
    const provenPayment =
      !payment ||
      (payments.every(
        (leg) =>
          leg.amountMinor === charge.amount &&
          leg.cardLastFour === payment.cardLastFour &&
          leg.tender === payment.tender &&
          leg.chargedAt?.getTime() === payment.chargedAt?.getTime(),
      ) &&
        !!paymentDay);
    const day = payment ? (paymentDay ?? row.date) : row.date;
    // The keyed writer checks the whole signed USD roster, including refunds.
    const signedTotal = input.expenses
      .filter(
        (line) =>
          line.purchaseId === row.id &&
          !line.deletedAt &&
          !line.future &&
          line.economicRole === "vendor",
      )
      .reduce((total, line) => total + (line.cost ?? 0n), 0n);
    return day ? [{ row, day, payment, provenPayment, signedTotal }] : [];
  });
  const eligible = (order: (typeof orders)[number], peer: typeof charge) => {
    const day = peer.transactionDate ?? peer.postedDate;
    if (
      !day ||
      !order.provenPayment ||
      Math.abs(plainDateDaysBetween(order.day, day)) > KEYED_PAYMENT_DAYS ||
      c.decision(
        "identity",
        recordSubject("financialTransaction", peer.id),
        recordSubject("purchase", order.row.id),
      )?.kind === "distinct"
    )
      return false;
    const account = accountOf(peer);
    return (
      accountSupportsPurchaser(account, purchaser, day) &&
      paymentFitsAccount(order.payment, account, day)
    );
  };
  const distance = (order: (typeof orders)[number], peer: typeof charge) =>
    Math.abs(
      plainDateDaysBetween(
        order.day,
        (peer.transactionDate ?? peer.postedDate)!,
      ),
    );
  const unique = <T>(choices: readonly T[], rank: (choice: T) => number) => {
    const [first, second] = [...choices].sort((a, b) => rank(a) - rank(b));
    return first && (!second || rank(second) - rank(first) >= 2) ? first : null;
  };
  const peers = [
    charge,
    ...input.peerCharges.filter((peer) => peer.id !== charge.id),
  ].filter((peer) => unused(peer) && sameSeller(peer));
  const splitCandidates = (peers: Iterable<StatementCharge>) => {
    const charges = [...peers];
    return splitOrders
      .filter(({ row, days }) =>
        charges.some((peer) => {
          const day = peer.transactionDate ?? peer.postedDate;
          return (
            !!day &&
            days.some(
              (candidate) =>
                Math.abs(plainDateDaysBetween(candidate, day)) <=
                KEYED_PAYMENT_DAYS,
            ) &&
            c.decision(
              "identity",
              recordSubject("financialTransaction", peer.id),
              recordSubject("purchase", row.id),
            )?.kind !== "distinct"
          );
        }),
      )
      .map(({ row }) => row);
  };
  if (preview && splitCandidates([charge]).length) return null;
  if (!preview) {
    const sameAccount = peers.filter(
      (peer) => peer.accountId === charge.accountId,
    );
    const dayOf = (peer: StatementCharge) =>
      peer.transactionDate ?? peer.postedDate ?? "";
    // Keep refusals and other negative proof in the roster. They can veto
    // the group, but removing them first could pair the wrong remaining lines.
    const groupCharges = new Set<StatementCharge>([charge]);
    const groupOrders = new Set<(typeof orders)[number]>();
    let changed = true;
    while (changed) {
      const size = groupCharges.size + groupOrders.size;
      for (const order of orders)
        if (
          [...groupCharges].some(
            (peer) => distance(order, peer) <= KEYED_PAYMENT_DAYS,
          )
        )
          groupOrders.add(order);
      for (const peer of sameAccount)
        if (
          dayOf(peer) &&
          [...groupOrders].some(
            (order) => distance(order, peer) <= KEYED_PAYMENT_DAYS,
          )
        )
          groupCharges.add(peer);
      changed = size !== groupCharges.size + groupOrders.size;
    }
    const splits = splitCandidates(groupCharges);
    if (groupOrders.size && splits.length)
      return {
        kind: "review" as const,
        orders: [...[...groupOrders].map(({ row }) => row), ...splits],
      };
    if (groupOrders.size && (groupCharges.size > 1 || groupOrders.size > 1)) {
      const charges = [...groupCharges].sort((a, b) =>
        dayOf(a).localeCompare(dayOf(b)),
      );
      const ordered = [...groupOrders].sort((a, b) =>
        a.day.localeCompare(b.day),
      );
      const distinctDays = (days: string[]) =>
        new Set(days).size === days.length;
      if (
        charges.length !== ordered.length ||
        !distinctDays(charges.map(dayOf)) ||
        !distinctDays(ordered.map((order) => order.day)) ||
        charges.some((peer, index) => {
          const order = ordered[index]!;
          const choices = c.assignments(`purchaseEvent:${peer.id}`);
          const peersMayBeCopies = charges
            .slice(index + 1)
            .some(
              (other) =>
                !(input.sourcesByTransaction.get(peer.id) ?? []).some((own) =>
                  (input.sourcesByTransaction.get(other.id) ?? []).some(
                    (occurrence) => independentBankOccurrences(own, occurrence),
                  ),
                ),
            );
          return (
            peer.status !== "posted" ||
            order.signedTotal !== peer.amount ||
            input.peerPurchaseOwners.has(peer.id) ||
            c.decision("rejection", `purchaseEvent:${peer.id}`)?.kind ===
              "reject" ||
            !soleKeyedSeller(input, peer, vendorId) ||
            statementHeadProof(input, peer) !== "posted" ||
            input.purchases.some((candidate) => {
              if (
                candidate.deletedAt ||
                candidate.vendorId !== vendorId ||
                c.decision(
                  "identity",
                  recordSubject("financialTransaction", peer.id),
                  recordSubject("purchase", candidate.id),
                )?.kind === "distinct"
              )
                return false;
              const capacity = graph(input, candidate.id);
              return blocksAutomaticCharge(
                input,
                peer,
                candidate,
                capacity,
                availableSpendingMinor(capacity, peer.amount, peer.id),
              );
            }) ||
            peersMayBeCopies ||
            choices.has("purchaseId") ||
            choices.has("book") ||
            input.bookedExpenses.some(
              (row) => row.bookingTransactionCode === peer.shortcode,
            ) ||
            !eligible(order, peer) ||
            input.allocations.some(
              (row) => !row.deletedAt && row.purchaseId === order.row.id,
            ) ||
            input.peerAllocations.some(
              (row) =>
                row.deletedAt &&
                row.transactionId === peer.id &&
                row.purchaseId === order.row.id,
            ) ||
            ordered.some(
              ({ row }) =>
                c.decision(
                  "identity",
                  recordSubject("financialTransaction", peer.id),
                  recordSubject("purchase", row.id),
                )?.kind === "same",
            )
          );
        }) ||
        // An eligible charge on another Account means the orders do not
        // identify one Account cohort. Preserve the existing review.
        peers.some(
          (peer) =>
            peer.accountId !== charge.accountId &&
            ordered.some((order) => eligible(order, peer)),
        )
      )
        return {
          kind: "review" as const,
          orders: ordered.map(({ row }) => row),
        };
      return {
        kind: "matched" as const,
        row: ordered[charges.indexOf(charge)]!.row,
        peers: charges,
        rule: orderedChargeSettlementRule,
      };
    }
  }
  if (blocked) return null;
  const candidate = unique(
    orders.filter(
      (order) =>
        eligible(order, charge) &&
        !input.peerAllocations.some(
          (row) =>
            row.deletedAt &&
            row.transactionId === charge.id &&
            row.purchaseId === order.row.id,
        ),
    ),
    (order) => distance(order, charge) + (order.payment ? 0 : 6),
  );
  if (!candidate) return null;
  const peer = unique(
    peers.filter((peer) => eligible(candidate, peer)),
    (peer) => distance(candidate, peer),
  );
  return peer?.id === charge.id
    ? {
        kind: "matched" as const,
        row: candidate.row,
        rule: chargeSettlementRule,
        peers: peers.filter(
          (peer) =>
            Math.abs(
              plainDateDaysBetween(
                date,
                (peer.transactionDate ?? peer.postedDate)!,
              ),
            ) <=
            2 * KEYED_PAYMENT_DAYS,
        ),
      }
    : null;
}

/** Check that supplying one missing fact can complete the unchanged proof. */
function exactPurchaseEvidenceWait(
  input: ChargeRoutingInput,
  c: Pure,
  charge: StatementCharge,
  candidate: ChargeRoutingInput["purchases"][number],
  purchaser: string,
  day: string,
) {
  const vendorId = candidate.vendorId;
  if (!vendorId) return null;
  const completesProof = (preview: KeyedProofPreview) => {
    const result = keyedPurchase(
      input,
      c,
      charge,
      vendorId,
      purchaser,
      preview,
    );
    return result?.kind === "matched" && result.row.id === candidate.id;
  };
  if (
    statementHeadProof(input, charge) === "pending" &&
    completesProof({ fact: "posted statement" })
  )
    return {
      input: "a posted bank statement confirming the charge",
      actor: sourceActor("the bank"),
    };
  // Use retained evidence already in this candidate read, without scanning Vendor history.
  const datedEvidenceFromVendor = input.payments.some(
    (payment) =>
      payment.chargedAt &&
      input.purchases.some(
        (purchase) =>
          purchase.id === payment.purchaseId &&
          purchase.id !== candidate.id &&
          !purchase.deletedAt &&
          purchase.vendorId === vendorId,
      ),
  );
  if (
    datedEvidenceFromVendor &&
    input.payments.some(
      (payment) => payment.purchaseId === candidate.id && !payment.chargedAt,
    ) &&
    Array.from({ length: KEYED_PAYMENT_DAYS * 2 + 1 }, (_, offset) =>
      shiftPlainDate(day, offset - KEYED_PAYMENT_DAYS),
    ).some((paymentDay) =>
      completesProof({
        fact: "dated payment",
        purchaseId: candidate.id,
        day: paymentDay,
      }),
    )
  )
    return {
      input: "dated payment evidence confirming the charge",
      actor: sourceActor("the merchant"),
    };
  return null;
}

type ResearchCandidate = Pick<
  ChargeRoutingInput["purchases"][number],
  | "id"
  | "shortcode"
  | "date"
  | "orderId"
  | "vendorAccountId"
  | "vendorId"
  | "purchaserOverrideId"
>;

function missingExactPurchaseProof(
  input: ChargeRoutingInput,
  charge: StatementCharge,
  candidate: ResearchCandidate,
  purchaser: string | null,
  rawResolved: boolean,
  date: string,
) {
  const missing: string[] = [];
  if (
    charge.status !== "posted" ||
    statementHeadProof(input, charge) !== "posted"
  )
    missing.push("a matching posted statement head");
  const account = input.accounts.find(
    (row) => row.id === charge.accountId && !row.deletedAt,
  );
  if (
    !purchaser ||
    orderPurchaser(input, candidate) !== purchaser ||
    !accountSupportsPurchaser(account, purchaser, date)
  )
    missing.push("the matching purchaser and account");
  if (!rawResolved) missing.push("the statement merchant identity");
  const payments = input.payments.filter(
    (payment) => payment.purchaseId === candidate.id,
  );
  const [payment] = payments;
  const paidDay = payment
    ? payment.chargedAt && householdLocalDate(payment.chargedAt)
    : candidate.date;
  if (
    !candidate.orderId ||
    !paidDay ||
    Math.abs(plainDateDaysBetween(paidDay, date)) > KEYED_PAYMENT_DAYS ||
    (payment &&
      (payments.length !== 1 ||
        payment.amountMinor !== charge.amount ||
        !account ||
        !paymentFitsAccount(payment, account, date)))
  )
    missing.push(
      payment && !payment.chargedAt
        ? "the payment date"
        : "the order and payment evidence",
    );
  return (
    missing.join(", ") ||
    "the unique charge-to-Purchase match and its payment evidence"
  );
}

/** Presentation order only. Neither date preference nor this roster feeds settlement. */
function rankedPurchaseResearch(
  fitting: readonly ResearchCandidate[],
  date: string,
) {
  const distance = (candidate: ResearchCandidate) =>
    candidate.date
      ? Math.abs(plainDateDaysBetween(candidate.date, date))
      : Infinity;
  const ranked = [...fitting].sort((a, b) => distance(a) - distance(b));
  const [nearest, runnerUp] = ranked;
  const highlight =
    nearest?.date &&
    runnerUp?.date &&
    distance(runnerUp) - distance(nearest) > 3
      ? ` (nearest order date: ${nearest.shortcode})`
      : "";
  return {
    ranked,
    roster: `Candidates by order date: ${ranked.map(({ shortcode }) => shortcode).join(", ")}${highlight}`,
  };
}

/** One economic purchase event; a source charge is an event until an identity decision joins it. */
const purchasePrefix = "work:purchase:";
const expensePrefix = "work:expense:";

function isPurchaseProblemScope(key: string) {
  return key.startsWith(purchasePrefix) || key.startsWith(expensePrefix);
}

function discoverPurchaseProblems(keys: readonly string[]) {
  const purchases = [
    ...new Set([
      ...idsFor(keys, "row:Purchase:"),
      ...idsFor(keys, `index:${purchaseExpenses.name}:`),
      ...idsFor(keys, `index:${purchaseAllocations.name}:`),
    ]),
  ];
  const expenses = idsFor(keys, "row:Expense:");
  const transactions = idsFor(keys, "row:FinancialTransaction:");
  const products = idsFor(keys, "row:Product:");
  if (
    !purchases.length &&
    !expenses.length &&
    !transactions.length &&
    !products.length
  )
    return null;

  const changedPurchases: SQL[] = [];
  if (purchases.length)
    changedPurchases.push(
      sql`SELECT unnest(${uuidArrayParam(purchases)}) AS id`,
    );
  if (expenses.length)
    changedPurchases.push(
      sql`SELECT "purchaseId" AS id FROM "Expense" WHERE id = ANY(${uuidArrayParam(expenses)}) AND "purchaseId" IS NOT NULL`,
    );
  if (transactions.length)
    changedPurchases.push(
      sql`SELECT "purchaseId" AS id FROM "FinancialTransactionAllocation" a WHERE a."transactionId" = ANY(${uuidArrayParam(transactions)}) AND ${notDeleted("a")}`,
    );
  if (products.length)
    changedPurchases.push(
      sql`SELECT "purchaseId" AS id FROM "Expense" e WHERE e."productId" = ANY(${uuidArrayParam(products)}) AND e."purchaseId" IS NOT NULL AND ${notDeleted("e")}`,
    );

  return sql`
    WITH affected AS MATERIALIZED (${sql.join(changedPurchases, sql` UNION `)}), candidate_totals AS MATERIALIZED (
      SELECT
        p.id,
        p."vendorId",
        p.date,
        p."statedTotalMinor",
        lower(regexp_replace(COALESCE(p."orderId", ''), '[^a-zA-Z0-9]', '', 'g')) AS norm_oid,
        (
          SELECT sum(line."costMinor") FROM "Expense" line
          WHERE line."purchaseId" = p.id AND ${notDeleted("line")}
        ) AS line_total,
        (
          SELECT array_agg(DISTINCT a."transactionId")
          FROM "FinancialTransactionAllocation" a
          WHERE a."purchaseId" = p.id AND ${notDeleted("a")}
        ) AS tx_ids
      FROM affected JOIN "Purchase" p USING (id)
      WHERE ${notDeleted("p")} AND p.date IS NOT NULL
    ),
    candidate_effective AS MATERIALIZED (
      SELECT
        id,
        "vendorId",
        date,
        norm_oid,
        tx_ids,
        COALESCE("statedTotalMinor", COALESCE(line_total, 0))::bigint AS eff_total
      FROM candidate_totals
      WHERE COALESCE("statedTotalMinor", COALESCE(line_total, 0)) <> 0
    ),
    -- Peers near the candidate's day (an indexed range per candidate) or
    -- printing its order ID (one hashed pass over Purchases): an OR of both
    -- would rescan every Purchase for each candidate.
    peer_ids AS MATERIALIZED (
      SELECT ce.id AS affected_id, peer.id AS peer_id
      FROM candidate_effective ce
      JOIN "Purchase" peer
        ON peer.date BETWEEN ce.date - ${sql.raw(String(DUPLICATE_SPEND_DAY_WINDOW))}::integer
                         AND ce.date + ${sql.raw(String(DUPLICATE_SPEND_DAY_WINDOW))}::integer
      UNION
      SELECT ce.id, printed.id
      FROM candidate_effective ce
      JOIN (
        SELECT peer.id, lower(regexp_replace(peer."orderId", '[^a-zA-Z0-9]', '', 'g')) AS norm_oid
        FROM "Purchase" peer
        WHERE peer."orderId" IS NOT NULL
          AND EXISTS (SELECT 1 FROM candidate_effective given WHERE given.norm_oid <> '')
      ) printed ON printed.norm_oid = ce.norm_oid
      WHERE ce.norm_oid <> ''
    ),
    peer_purchases AS MATERIALIZED (
      SELECT DISTINCT
        ce.id AS affected_id,
        peer.id AS peer_id
      FROM peer_ids
      JOIN candidate_effective ce ON ce.id = peer_ids.affected_id
      JOIN "Purchase" peer
        ON peer.id = peer_ids.peer_id
       AND peer.id <> ce.id
       AND ${notDeleted("peer")}
       AND peer.date IS NOT NULL
      CROSS JOIN LATERAL (
        SELECT
          lower(regexp_replace(COALESCE(peer."orderId", ''), '[^a-zA-Z0-9]', '', 'g')) AS norm_oid,
          (
            SELECT array_agg(DISTINCT a."transactionId")
            FROM "FinancialTransactionAllocation" a
            WHERE a."purchaseId" = peer.id AND ${notDeleted("a")}
          ) AS tx_ids
      ) peer_meta
      WHERE NOT (
          ce.tx_ids IS NOT NULL
          AND peer_meta.tx_ids IS NOT NULL
          AND NOT (ce.tx_ids && peer_meta.tx_ids)
        )
        AND NOT (
          ce.norm_oid <> ''
          AND peer_meta.norm_oid <> ''
          AND ce.norm_oid <> peer_meta.norm_oid
        )
        AND COALESCE(
          peer."statedTotalMinor",
          COALESCE(
            (
              SELECT sum(line."costMinor") FROM "Expense" line
              WHERE line."purchaseId" = peer.id AND ${notDeleted("line")}
            ),
            0
          )
        )::bigint = ce.eff_total
    ),
    -- Constant containment probes let "ScopeState_gaps_idx" find the few open
    -- duplicate gaps; probing per affected purchase scanned every purchaseEvent
    -- ScopeState for each one.
    open_duplicates AS MATERIALIZED (
      SELECT state."scopeKey", state.gaps FROM "ScopeState" state
      WHERE state."scopeKind" = 'purchaseEvent'
        AND (state.gaps @> ${JSON.stringify([{ cohort: duplicateSpendCohort }])}::jsonb
          OR state.gaps @> ${JSON.stringify([{ cohort: duplicatePurchaseCohort }])}::jsonb)
    )
    SELECT ${sql.raw(`'${purchasePrefix}'`)} || affected.id::text AS key FROM affected
    LEFT JOIN "Purchase" p ON p.id = affected.id AND ${notDeleted("p")}
    WHERE EXISTS (SELECT 1 FROM "ScopeState" state WHERE state."scopeKind" = 'purchaseEvent'
        AND state."scopeKey" = ${sql.raw(`'${purchasePrefix}'`)} || affected.id::text AND state.gaps <> '[]'::jsonb)
      OR EXISTS (SELECT 1 FROM peer_purchases pp WHERE pp.affected_id = affected.id)
      OR (p.id IS NOT NULL AND (
        ${purchaseFinancialMismatch(sql`p.id`)}
        OR (p."statedTotalMinor" IS NOT NULL AND EXISTS (
          SELECT 1 FROM (${vendorExpenseAggregate(sql`p.id`)}) vendor_lines
          WHERE vendor_lines."expenseCount" > 0
            AND abs(floor(vendor_lines.total * 100 + 0.5) - p."statedTotalMinor") > ${sql.raw(String(cents(RECONCILIATION_TOLERANCE)))}
        ) AND NOT ${purchaseHasOrderOwner(sql`p.id`)})
      ))
    UNION
    SELECT ${sql.raw(`'${purchasePrefix}'`)} || pp.peer_id::text FROM peer_purchases pp
    UNION
    SELECT ${sql.raw(`'${expensePrefix}'`)} || e.id::text FROM "Expense" e
    WHERE (e."purchaseId" IS NULL AND ${notDeleted("e")} AND NOT e.future
        AND e."costMinor" IS NOT NULL AND e."costMinor" <> 0
        AND (${expenses.length ? sql`e.id = ANY(${uuidArrayParam(expenses)}) OR` : sql``}
          EXISTS (SELECT 1 FROM candidate_totals p
            WHERE e.date BETWEEN p.date - ${sql.raw(String(DUPLICATE_SPEND_DAY_WINDOW))}::integer AND p.date + ${sql.raw(String(DUPLICATE_SPEND_DAY_WINDOW))}::integer
              AND e."costMinor" IN (p.line_total, p."statedTotalMinor"))))
      ${
        expenses.length
          ? sql`OR (e.id = ANY(${uuidArrayParam(expenses)}) AND EXISTS (
        SELECT 1 FROM "ScopeState" state WHERE state."scopeKind" = 'purchaseEvent'
          AND state."scopeKey" = ${sql.raw(`'${expensePrefix}'`)} || e.id::text AND state.gaps <> '[]'::jsonb))`
          : sql``
      }
    UNION
    SELECT s."scopeKey" FROM affected
    JOIN open_duplicates s ON (
        s.gaps @> jsonb_build_array(jsonb_build_object('cohort', ${sql.raw(`'${duplicateSpendCohort}'`)}::text,
          'relatedSubjects', jsonb_build_array('purchase:' || affected.id::text)))
        OR s.gaps @> jsonb_build_array(jsonb_build_object('cohort', ${sql.raw(`'${duplicatePurchaseCohort}'`)}::text,
          'relatedSubjects', jsonb_build_array('purchase:' || affected.id::text)))
      )`;
}

type PurchaseProblem = {
  moneyProblem: true;
  missingPaperworkFor?: string;
  settlement?: boolean;
  postingUntil?: string | null;
  duplicate?: DuplicateSpendRow;
  duplicatePurchases?: DuplicatePurchaseRow[];
};

const DUPLICATE_PURCHASE_MATCH_LABEL: Record<
  DuplicatePurchaseMatchKind,
  string
> = {
  same_order_id: "matching order ID",
  same_vendor: "same vendor",
  similar_vendor: "similar vendor",
  cross_vendor_lump: "bank charge vs unsettled order",
};

async function loadPurchaseProblemScopes(
  reads: Reads,
  keys: readonly string[],
) {
  const purchaseKeys = keys.filter((key) => key.startsWith(purchasePrefix));
  const expenseKeys = keys.filter((key) => key.startsWith(expensePrefix));
  const purchases = purchaseKeys.map((key) => key.slice(purchasePrefix.length));
  const expenses = expenseKeys.map((key) => key.slice(expensePrefix.length));
  const purchaseKeyMap = new Map(
    purchaseKeys.map((key, i) => [key, [rowKey("Purchase", purchases[i]!)]]),
  );
  const [grace, quality, duplicates, duplicatePurchases] = await Promise.all([
    purchaseKeys.length
      ? reads.prepareEach<{
          key: string;
          postingUntil: string | null;
          orderOwned: boolean;
        }>(
          purchaseKeyMap,
          sql`SELECT ${purchasePrefix} || p.id::text AS key,
        ${purchaseHasOrderOwner(sql`p.id`)} AS "orderOwned",
        CASE WHEN deadline.until::timestamptz > statement_timestamp() THEN deadline.until END AS "postingUntil"
      FROM "Purchase" p
      CROSS JOIN LATERAL (SELECT ${postingGraceEndSql(purchasePostingStartSql("p"))} AS until OFFSET 0) deadline
      WHERE p.id = ANY(${uuidArrayParam(purchases)}) AND ${notDeleted("p")}`,
        )
      : [],
    purchases.length
      ? reads
          .for(purchaseKeys)
          .prepare([], (db) =>
            evaluateLiveQuality(db, storedEntryFor("purchase"), purchases),
          )
      : [],
    expenseKeys.length
      ? reads.prepareEach<DuplicateSpendRow>(
          new Map(
            expenseKeys.map((key, i) => [
              key,
              [rowKey("Expense", expenses[i]!)],
            ]),
          ),
          duplicateSpendCandidatesSql(expenses),
          (scope, row) => scope === `${expensePrefix}${row.expenseId}`,
        )
      : [],
    purchaseKeys.length
      ? reads.prepareEach<DuplicatePurchaseRow>(
          purchaseKeyMap,
          duplicatePurchaseCandidatesSql(purchases),
          (scope, row) => scope === `${purchasePrefix}${row.purchaseEntityId}`,
        )
      : [],
  ]);
  const problems = new Map<string, PurchaseProblem>(
    keys.map((key) => [key, { moneyProblem: true }]),
  );
  const awaiting = new Map(grace.map(({ key, ...row }) => [key, row]));
  for (const { id, checks } of quality) {
    const key = `${purchasePrefix}${id}`;
    problems.set(key, {
      moneyProblem: true,
      ...(checks.paperwork_mismatch === "gap" &&
        awaiting.get(key)?.orderOwned === false && {
          missingPaperworkFor: recordSubject("purchase", id),
        }),
      settlement: checks.settlement_mismatch === "gap",
      postingUntil: awaiting.get(key)?.postingUntil ?? null,
    });
  }
  for (const duplicate of duplicates)
    problems.set(`${expensePrefix}${duplicate.expenseId}`, {
      moneyProblem: true,
      duplicate,
    });
  for (const match of duplicatePurchases) {
    const key = `${purchasePrefix}${match.purchaseEntityId}`;
    const current = problems.get(key) ?? { moneyProblem: true };
    problems.set(key, {
      ...current,
      duplicatePurchases: [...(current.duplicatePurchases ?? []), match],
    });
  }
  return problems;
}

function declarePurchaseProblem(problem: PurchaseProblem, c: Pure) {
  if (problem.missingPaperworkFor)
    c.gap.evidence(missingPurchasePaperwork, sourceActor("order paperwork"), {
      cause: "purchaseEvent.missing-purchase-paperwork",
      relatedSubjects: [problem.missingPaperworkFor],
    });
  if (problem.settlement) {
    const options = { cohort: settlementCohort };
    if (problem.postingUntil)
      c.gap.time(
        `the posted statement confirming the Purchase settlement amounts by ${householdLocalDate(new Date(problem.postingUntil))}`,
        new Date(problem.postingUntil),
        {
          cause:
            "purchaseEvent.posted-statement-confirming-purchase-settlement-am",
          ...options,
        },
      );
    else
      c.gap.agent(
        "Compare the incurred Expense lines with the posted transactions and their allocations to find the settlement difference.",
        {
          cause:
            "purchaseEvent.compare-incurred-expense-lines-posted-transactions",
          ...options,
        },
      );
  }
  if (problem.duplicate) {
    const match = problem.duplicate;
    c.gap.agent(
      `Possible duplicate expense and Purchase ${match.purchaseId}, ${match.dayDelta} days apart.`,
      {
        cause: "purchaseEvent.possible-duplicate-expense-purchase-days-apart",
        cohort: duplicateSpendCohort,
        relatedSubjects: [recordSubject("purchase", match.purchaseEntityId)],
      },
    );
  }
  if (problem.duplicatePurchases?.length) {
    for (const match of problem.duplicatePurchases) {
      const selfSubject = recordSubject("purchase", match.purchaseEntityId);
      const peerSubject = recordSubject("purchase", match.peerPurchaseEntityId);
      if (
        c.decision("identity", selfSubject, peerSubject)?.kind === "distinct" ||
        c.decision("identity", peerSubject, selfSubject)?.kind === "distinct"
      )
        continue;
      const vendorNote = match.peerVendorName
        ? ` (${match.peerVendorName})`
        : "";
      c.gap.agent(
        `Possible duplicate of Purchase ${match.peerPurchaseId}${vendorNote}, ${match.dayDelta} days apart (${DUPLICATE_PURCHASE_MATCH_LABEL[match.matchKind]}).`,
        {
          cause: "purchaseEvent.possible-duplicate-purchase",
          cohort: duplicatePurchaseCohort,
          relatedSubjects: [peerSubject],
          actions: [
            {
              channel: "identity",
              kind: "distinct",
              subject: selfSubject,
              field: peerSubject,
              label: `Distinct from ${match.peerPurchaseId}`,
            },
          ],
        },
      );
      break;
    }
  }
  return c.done();
}

export const FUNDED_STATEMENT_SPENDING = "Funded statement spending evidence";

export function createPurchaseEvent({
  historyMerchant,
  historySupport,
  historyEscrow,
  historySupportRequest,
  historyEscrowRequest,
  merchantIdentityAsk,
  merchantIdentityRequest,
  merchantAnswer,
  supportRequest,
  supportAnswer,
  escrowRequest,
  escrowAnswer,
  merchantSupportAsk,
  escrowAsk,
}: typeof purchaseAsks) {
  const purchaseEvent = defineReconciler<ChargeRoutingInput>({
    scope: "purchaseEvent",
    lane: "money",
    version: 1,
    after: ["bankEvent"],
    reads: [
      ...tableReads,
      source.evidence(orderEvidence),
      source.evidence(retainedPaymentEvidence),
      source.table(sourceOrderObservation, [
        "extraction",
        "productBindings",
        "orderKey",
        "vendorId",
        "purchaseId",
        "sourceKind",
        "sourceExternalKey",
        "createdAt",
      ]),
      source.evidence(manualTransactionEvidence),
      source.bindings,
    ],
    writes: [...purchaseEventTargets, bindingWrites],
    asks: [
      merchantIdentityAsk,
      merchantSupportAsk,
      escrowAsk,
      historyMerchant,
      historySupport,
      historyEscrow,
    ],
    // Cubby approves a rewrite when the Purchase's money reads back unchanged,
    // or when a balanced aggregate-to-item split preserves total spend,
    // attributions, bank allocations, and effective spending categories.
    drift: {
      conserved: purchaseConservationFacts,
      conserves: conservesPurchaseRewrite,
    },
    async load(reads, keys) {
      const unique = <T extends { id: string }>(rows: T[]) => [
        ...new Map(rows.map((row) => [row.id, row])).values(),
      ];
      // Every read records its keys for the scope that needs them, so a
      // batchmate's charge, decision or new Vendor never wakes this scope.
      const each = async <T>(
        run: (key: string, scoped: ScopeReads) => Promise<T>,
      ) =>
        new Map(
          await Promise.all(
            keys.map(
              async (key) => [key, await run(key, reads.for(key))] as const,
            ),
          ),
        );
      const subjectsOf = (key: string) => [
        `purchaseEvent:${key}`,
        recordSubject("financialTransaction", key),
      ];
      const [transactionRows, manuals, ownAllocationsByScope] =
        await Promise.all([
          each(async (key, scoped) =>
            (
              await scoped.rows(
                financialTransaction,
                key.startsWith("order:") ? [] : [key],
              )
            ).get(key),
          ),
          each(
            async (key, scoped) =>
              (
                await scoped.facts(manualTransactionEvidence, [
                  `purchaseEvent:${key}`,
                ])
              ).get(`purchaseEvent:${key}`) ?? [],
          ),
          each((key, scoped) =>
            scoped.lookup(
              financialTransactionAllocation,
              transactionAllocations,
              key.startsWith("order:") ? [] : [key],
            ),
          ),
        ]);
      const standingSubjects = new Map<
        string,
        { seller: string | null; cash: string | null }
      >(
        keys.map((key) => {
          const charge = transactionRows.get(key);
          if (
            !charge ||
            ownAllocationsByScope.get(key)?.some((row) => !row.deletedAt)
          )
            return [key, { seller: null, cash: null }] as const;
          const sellerKey = standingFactKey("vendorMerchant", {
            description: charge.rawDescription ?? charge.merchant,
          });
          return [
            key,
            {
              seller: sellerKey
                ? standingFactSubject("vendorMerchant", sellerKey)
                : null,
              cash: standingFactSubject(
                "cashPurchaser",
                standingFactKey("cashPurchaser", {
                  accountId: charge.accountId,
                }),
              ),
            },
          ] as const;
        }),
      );
      const standingKeys = new Map(
        [...standingSubjects].map(([key, refs]) => [
          key,
          [refs.seller, refs.cash].flatMap((subject) =>
            subject ? [subject] : [],
          ),
        ]),
      );
      const decisionSubjects = (key: string) => [
        ...subjectsOf(key),
        ...(standingKeys.get(key) ?? []),
      ];
      const allSubjects = [...new Set(keys.flatMap(decisionSubjects))];
      // Split OR branches into an indexed id UNION so Postgres uses
      // `Decision_slot_idx`, `Decision_other_idx`, and `RecordKey` instead of
      // scanning the whole Decision table per batch.
      const decisions = await reads.selectEach(
        decision,
        new Map(
          keys.map((key) => [key, decisionSubjects(key).map(decisionKey)]),
        ),
        // includes-merged-record-key -- checks historical minting decision at k.createdAt
        sql`${decision.id} = ANY(ARRAY(
                SELECT d.id FROM "Decision" d WHERE d.subject = ANY(${textArrayParam(allSubjects)})
                UNION
                SELECT d.id FROM "Decision" d WHERE d.other = ANY(${textArrayParam(allSubjects)})
                UNION
                SELECT a.id FROM "RecordKey" k CROSS JOIN LATERAL (
                  SELECT d.id,d.value FROM "Decision" d WHERE d.subject='bank:' || k."scopeKey" AND d.channel=${"assignment"}
                    AND d.slot=${"accept"} AND d.at <= k."createdAt" ORDER BY d.at DESC,d.id DESC LIMIT 1
                ) a WHERE k."scopeKind"='bankEvent' AND k.entity=${"financialTransaction"} AND k.minted
                  AND k."entityId"=ANY(${uuidArrayParam(canonicalUuids(keys))}) AND a.value ? 'observationId'
              ))`,
      );
      // Only the bank scope that minted the charge can confer history funding.
      // Another source attaching a copy cannot change its owner's route.
      const historyBookings = new Set(
        decisions
          .filter(
            (row) => row.subject.startsWith("bank:") && row.slot === "accept",
          )
          .flatMap((row) => {
            const id = recordIdentity(
              { kind: "bankEvent", key: row.subject.slice(5) },
              "FinancialTransaction",
              "transaction",
            );
            // Later explicit spending instructions own their ordinary immediate route.
            return decisions.some(
              (d) => subjectsOf(id).includes(d.subject) && d.at > row.at,
            )
              ? []
              : [id];
          }),
      );
      const choicesOf = (key: string) =>
        decisions.filter((row) => row.subject === `purchaseEvent:${key}`);
      // Purchases a member's identity decision names, booked or not.
      const decidedPurchasesOf = (key: string) =>
        decisions.flatMap((row) =>
          [row.subject, row.other].includes(
            recordSubject("financialTransaction", key),
          )
            ? [row.subject, row.other].flatMap((subject) =>
                subject?.startsWith("purchase:")
                  ? [subject.slice("purchase:".length)]
                  : [],
              )
            : [],
        );
      const strings = (value: unknown): string[] =>
        typeof value === "string"
          ? [value]
          : Array.isArray(value)
            ? value.flatMap(strings)
            : value && typeof value === "object"
              ? Object.values(value).flatMap(strings)
              : [];
      const standingValues = new Map(
        decisions
          .filter(
            (row) =>
              row.channel === "assignment" &&
              (row.field === "purchaserId" || row.field === "candidates"),
          )
          .sort(
            (a, b) =>
              a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id),
          )
          .map((row) => [row.subject, row.kind === "set" ? row.value : null]),
      );
      const standingOf = (key: string) => {
        const refs = standingSubjects.get(key);
        const purchaser = refs?.cash ? standingValues.get(refs.cash) : null;
        const seller = refs?.seller ? standingValues.get(refs.seller) : null;
        return {
          sellerConfirmedUnknown: seller === STATEMENT_SELLER_UNKNOWN,
          sellerCandidates:
            seller === STATEMENT_SELLER_UNKNOWN
              ? []
              : refs?.seller
                ? (statementSellerCandidates.safeParse(
                    standingValues.get(refs.seller),
                  ).data ?? null)
                : null,
          cashPurchaser: typeof purchaser === "string" ? purchaser : null,
        };
      };
      const referencesOf = new Map(
        keys.map((key) => [
          key,
          [
            ...choicesOf(key).flatMap((row) => strings(row.value)),
            ...strings(standingOf(key)),
          ],
        ]),
      );
      const allReferences = [...new Set([...referencesOf.values()].flat())];
      const identityInputs = new Map(
        keys.map((key) => {
          const row = transactionRows.get(key);
          return [
            key,
            row
              ? statementMerchantIdentityInput({
                  ...row,
                  amount: minorToMoney(row.amount),
                })
              : null,
          ] as const;
        }),
      );
      const [referenced, identities] = await Promise.all([
        allReferences.length
          ? reads.selectEach(
              entityIdentity,
              new Map(
                keys.map((key) => [
                  key,
                  referencesOf.get(key)!.length
                    ? [
                        decisionKey(`purchaseEvent:${key}`),
                        ...(standingKeys.get(key) ?? []).map(decisionKey),
                      ]
                    : [],
                ]),
              ),
              idOrShortcodeIn(entityIdentity, allReferences),
              (scope, row) => {
                const refs = referencesOf.get(scope)!;
                return (
                  refs.includes(row.id) ||
                  (row.shortcode !== null && refs.includes(row.shortcode))
                );
              },
            )
          : [],
        // The reconcile asks the same questions; it reuses these answers.
        each(async (key, scoped) => {
          const identityInput = identityInputs.get(key);
          if (!identityInput) return null;
          const [output] = await scoped.answers([
            {
              kind: historyBookings.has(key)
                ? historyMerchant
                : merchantIdentityAsk,
              input: merchantIdentityRequest(identityInput),
            },
          ]);
          return merchantAnswer(output);
        }),
      ]);
      // Each scope follows the merge redirects of the records it references.
      const identitiesByScope = await each(async (key, scoped) => {
        const own = new Set(referencesOf.get(key));
        const identities = referenced.filter(
          (row) =>
            own.has(row.id) || (!!row.shortcode && own.has(row.shortcode)),
        );
        const visited = new Set(identities.map((row) => row.id));
        let redirects = identities.flatMap((row) =>
          row.mergedIntoId && !visited.has(row.mergedIntoId)
            ? [row.mergedIntoId]
            : [],
        );
        while (redirects.length) {
          const rows = await scoped.rows(entityIdentity, redirects);
          for (const row of rows.values()) {
            identities.push(row);
            visited.add(row.id);
          }
          redirects = [...rows.values()].flatMap((row) =>
            row.mergedIntoId && !visited.has(row.mergedIntoId)
              ? [row.mergedIntoId]
              : [],
          );
        }
        return identities;
      });
      const referenceIdsOf = (key: string, kind: string) =>
        identitiesByScope
          .get(key)!
          .filter(
            (row) => row.kind === kind && !row.deletedAt && !row.mergedIntoId,
          )
          .map((row) => row.id);
      const answerNameOf = (key: string) => identities.get(key)?.name ?? null;
      const namesOf = (key: string) => {
        const transaction = transactionRows.get(key);
        return new Set(
          [
            transaction?.merchant,
            transaction?.rawDescription,
            standingFactKey("vendorMerchant", {
              description: transaction?.rawDescription ?? transaction?.merchant,
            }),
            answerNameOf(key),
            ...choicesOf(key)
              .filter(
                (row) =>
                  row.field === "vendorName" && typeof row.value === "string",
              )
              .map((row) => String(row.value)),
          ]
            .filter((name): name is string => !!name?.trim())
            .map(statementMerchantKey),
        );
      };
      const [, namedVendors, retainedPurchases, referencedVendors] =
        await Promise.all([
          each(async (key, scoped) => {
            const identity = identities.get(key);
            const identityInput = identityInputs.get(key);
            const supportInput =
              identity && identityInput
                ? statementMerchantSupportInput(identityInput, identity)
                : null;
            if (supportInput)
              await scoped.answers([
                {
                  kind: historyBookings.has(key)
                    ? historySupport
                    : merchantSupportAsk,
                  input: historyBookings.has(key)
                    ? historySupportRequest(supportInput)
                    : supportRequest(supportInput),
                },
              ]);
          }),
          each((key, scoped) =>
            scoped.lookup(vendor, vendorMerchants, [...namesOf(key)]),
          ),
          each((key, scoped) =>
            scoped.rows(
              purchase,
              (ownAllocationsByScope.get(key) ?? []).map(
                (row) => row.purchaseId,
              ),
            ),
          ),
          each((key, scoped) =>
            scoped.lookup(
              vendor,
              vendorIdentityRows,
              referenceIdsOf(key, "vendor"),
            ),
          ),
        ]);
      const retainedVendors = await each((key, scoped) =>
        scoped.lookup(
          vendor,
          vendorIdentityRows,
          [...retainedPurchases.get(key)!.values()].flatMap((row) =>
            row.vendorId ? [row.vendorId] : [],
          ),
        ),
      );
      const vendorsOf = (key: string) =>
        unique([
          ...namedVendors.get(key)!,
          ...retainedVendors.get(key)!.values(),
          ...referencedVendors.get(key)!.values(),
        ]);
      const booked = (key: string) =>
        ownAllocationsByScope.get(key)?.some((row) => !row.deletedAt);
      const purchaseRequests = keys.flatMap((key) => {
        const transaction = transactionRows.get(key);
        const day = transaction?.transactionDate ?? transaction?.postedDate;
        return transaction && day && !booked(key)
          ? vendorsOf(key).map(({ id }) => ({
              key,
              vendor: id,
              amount: String(transaction.amount),
              day,
              refund: transaction.kind === "refund",
            }))
          : [];
      });
      const candidatesByCharge = purchaseRequests.length
        ? await reads.prepareEach<{ key: string; id: string }>(
            new Map(
              keys.map((key) => [
                key,
                purchaseRequests
                  .filter((request) => request.key === key)
                  .flatMap(({ vendor, amount, day }) => [
                    ...Array.from(
                      { length: PURCHASE_CANDIDATE_DAYS * 2 + 1 },
                      (_, i) =>
                        indexKey(
                          vendorPurchases.name,
                          `${vendor}:${shiftPlainDate(day, i - PURCHASE_CANDIDATE_DAYS)}`,
                        ),
                    ),
                    ...(BigInt(amount) > 0n
                      ? [
                          indexKey(
                            purchaseRemainderBands.name,
                            `${vendor}:${amount.length}`,
                          ),
                        ]
                      : []),
                  ]),
              ]),
            ),
            purchasesForCharge(purchaseRequests, PURCHASE_CANDIDATE_DAYS),
          )
        : [];
      const inputs = await Promise.all(
        keys.map(async (key) => {
          const scoped = reads.for(key);
          const transaction = transactionRows.get(key);
          const ownManuals = manuals.get(key) ?? [];
          const ownSeeds = ownManuals.flatMap((row) => {
            const parsed = row.payload;
            return parsed &&
              typeof parsed === "object" &&
              !Array.isArray(parsed) &&
              typeof parsed.table === "string" &&
              parsed.values &&
              typeof parsed.values === "object" &&
              !Array.isArray(parsed.values)
              ? [{ id: row.id, table: parsed.table, values: parsed.values }]
              : [];
          });
          const ownIds = (table: string) =>
            ownSeeds.filter((row) => row.table === table).map((row) => row.id);
          const currentAllocations = ownAllocationsByScope.get(key) ?? [];
          const vendors = vendorsOf(key);
          const alreadyBooked = booked(key);
          const date = transaction?.transactionDate ?? transaction?.postedDate;
          const orderEvents = [key, paymentBankEventKey(key)];
          const [
            exactPayments,
            ownedPurchases,
            bindings,
            ownBindings,
            eventBindings,
            storedBindings,
          ] = await Promise.all([
            scoped.lookup(
              purchasePaymentEvidence,
              amountPayments,
              transaction && !alreadyBooked ? [String(transaction.amount)] : [],
            ),
            scoped.rows(purchase, [
              ...(!transaction && !key.startsWith("order:") ? [key] : []),
              ...ownIds("Purchase"),
              ...referenceIdsOf(key, "purchase"),
              ...decidedPurchasesOf(key),
            ]),
            scoped.bindings({
              events: [key],
              facts: ownSeeds.map((row) => ({
                kind: "manualEntry",
                id: row.id,
              })),
            }),
            // Load every binding this scope owns (including statementObservation
            // bindings keyed on Purchase ids) so retained() sees withdrawn,
            // revised, and superseded evidence during waits.
            scoped.bindings({ own: true, accepted: true }),
            // These three binding views share a single fenced read for the batch.
            scoped.bindings({ events: orderEvents }),
            scoped.bindings({
              events: orderEvents,
              accepted: true,
            }),
          ]);
          const reviewPurchaseIds = new Set([
            ...candidatesByCharge
              .filter((row) => row.key === key)
              .map((row) => row.id),
            ...exactPayments.flatMap((row) =>
              row.purchaseId &&
              date &&
              (!row.chargedAt ||
                Math.abs(
                  plainDateDaysBetween(householdLocalDate(row.chargedAt), date),
                ) <= 3)
                ? [row.purchaseId]
                : [],
            ),
          ]);
          const purchaseIds = [
            ...new Set([
              ...reviewPurchaseIds,
              ...ownedPurchases.keys(),
              ...currentAllocations.map((row) => row.purchaseId),
            ]),
          ];
          const [purchases, expenses, allocations, payments] =
            await Promise.all([
              scoped.rows(purchase, purchaseIds),
              scoped.lookup(expense, purchaseExpenses, purchaseIds),
              scoped.lookup(
                financialTransactionAllocation,
                purchaseAllocations,
                purchaseIds,
              ),
              scoped.lookup(
                purchasePaymentEvidence,
                purchasePayments,
                purchaseIds,
              ),
            ]);
          const settlementIds = [
            ...new Set([
              ...allocations.map((row) => row.transactionId),
              ...referenceIdsOf(key, "financialTransaction"),
            ]),
          ];
          const [settlementTransactions, attributions, settlementAllocations] =
            await Promise.all([
              scoped.rows(financialTransaction, settlementIds),
              // Only records this scope keeps read attributions; a
              // candidate's capacity never depends on who benefits.
              scoped.lookup(
                expenseAttribution,
                expenseAttributions,
                expenses
                  .filter(
                    (row) =>
                      !!row.purchaseId &&
                      (ownedPurchases.has(row.purchaseId) ||
                        currentAllocations.some(
                          (allocation) =>
                            allocation.purchaseId === row.purchaseId,
                        )),
                  )
                  .map((row) => row.id),
              ),
              scoped.lookup(
                financialTransactionAllocation,
                transactionAllocations,
                settlementIds,
              ),
            ]);
          const allTransactions = unique([
            ...(transaction ? [transaction] : []),
            ...settlementTransactions.values(),
          ]);
          const allVendors = unique([
            ...vendors,
            ...(
              await scoped.lookup(
                vendor,
                vendorIdentityRows,
                [...purchases.values()].flatMap((row) =>
                  row.vendorId ? [row.vendorId] : [],
                ),
              )
            ).values(),
          ]);
          const categories = await scoped.rows(
            spendingCategory,
            referenceIdsOf(key, "spendingCategory"),
          );
          return [
            key,
            {
              key,
              historyBooking: historyBookings.has(key),
              transactions: allTransactions,
              purchases: [...purchases.values()],
              expenses,
              allocations: unique([
                ...currentAllocations,
                ...allocations,
                ...settlementAllocations,
              ]),
              attributions,
              vendors: allVendors,
              categories: [...categories.values()],
              payments,
              occurrences: [],
              bindings: bindings.filter(
                (binding) =>
                  binding.scope.kind === "purchaseEvent" &&
                  binding.scope.key === key,
              ),
              manuals: ownManuals,
            } satisfies Omit<PurchaseEventBankInput, "accounts" | "parties">,
            { eventBindings, storedBindings, ownBindings, reviewPurchaseIds },
          ] as const;
        }),
      );
      const peerChargesByScope = new Map<string, readonly StatementCharge[]>(
        await Promise.all(
          inputs.map(async ([key, input]) => {
            const charge = input.transactions.find((row) => row.id === key);
            const date = charge?.transactionDate ?? charge?.postedDate;
            if (
              charge?.kind !== "purchase" ||
              !date ||
              !input.purchases.some((row) => !row.deletedAt && row.orderId) ||
              input.allocations.some(
                (row) => !row.deletedAt && row.transactionId === key,
              )
            )
              return [key, []] as const;
            const near = Array.from({ length: 13 }, (_, offset) =>
              shiftPlainDate(date, offset - 6),
            );
            const openOrders = input.purchases.filter(
              (row) =>
                !row.deletedAt &&
                row.orderId &&
                !input.allocations.some(
                  (allocation) =>
                    allocation.purchaseId === row.id && !allocation.deletedAt,
                ),
            );
            const orderDays = new Set(
              openOrders.flatMap((row) => [
                ...(row.date ? [row.date] : []),
                ...input.payments.flatMap((payment) =>
                  payment.purchaseId === row.id &&
                  payment.amountMinor === charge.amount &&
                  payment.chargedAt
                    ? [householdLocalDate(payment.chargedAt)]
                    : [],
                ),
              ]),
            );
            const days = new Set([
              ...near,
              ...[...orderDays].flatMap((day) =>
                Array.from(
                  { length: KEYED_PAYMENT_DAYS * 2 + 1 },
                  (_, offset) =>
                    shiftPlainDate(day, offset - KEYED_PAYMENT_DAYS),
                ),
              ),
            ]);
            const peers = await reads.for(key).lookup(
              financialTransaction,
              transactionCandidates,
              [...days].map((day) => amountDayValue(charge.amount, day)),
            );
            return [key, peers] as const;
          }),
        ),
      );
      const transactionIds = new Map(
        inputs.map(([key, input]) => {
          const charge = input.transactions.find((row) => row.id === key);
          return [
            key,
            charge
              ? [
                  ...new Set([
                    ...input.transactions
                      .filter((row) => row.amount === charge.amount)
                      .map((row) => row.id),
                    ...(peerChargesByScope.get(key) ?? []).map((row) => row.id),
                  ]),
                ]
              : [],
          ] as const;
        }),
      );
      const owners = await reads.selectEach(
        recordKey,
        new Map(
          [...transactionIds].map(([key, ids]) => [
            key,
            ids.map((id) => `record:financialTransaction:${id}`),
          ]),
        ),
        sql`${recordKey.scopeKind}='bankEvent' AND ${recordKey.entity}=${"financialTransaction"}
          AND ${recordKey.entityId}=ANY(${textArrayParam([...new Set([...transactionIds.values()].flat())])}::uuid[])
          AND ${activeRecordKeySql()}`,
      );
      return new Map(
        await Promise.all(
          inputs.map(
            async ([
              key,
              input,
              { ownBindings, reviewPurchaseIds, ...orderBindings },
            ]) => {
              const scoped = reads.for(key);
              const ids = transactionIds.get(key)!;
              const links = owners.filter(
                (row) =>
                  ids.some((id) => id === row.entityId) &&
                  !row.scopeKey.startsWith("manual:"),
              );
              const [ownedOccurrences, acceptingOccurrences] =
                await Promise.all([
                  scoped.rows(
                    sourceTransactionRecord,
                    links.map((row) => row.scopeKey),
                  ),
                  scoped.lookup(
                    sourceTransactionRecord,
                    acceptedOccurrences,
                    ids,
                  ),
                ]);
              const sourcesByTransaction = new Map(
                ids.map((id) => [
                  id,
                  unique([
                    ...links.flatMap((link) => {
                      const occurrence = ownedOccurrences.get(link.scopeKey);
                      return link.entityId === id && occurrence
                        ? [occurrence]
                        : [];
                    }),
                    ...acceptingOccurrences.filter(
                      (row) => row.acceptedTransactionId === id,
                    ),
                  ]).filter(
                    (row) =>
                      !row.retiredAt &&
                      !row.supersededByEventId &&
                      row.disposition !== "ignored" &&
                      !row.withdrawnAt &&
                      !row.replacementObservationId,
                  ),
                ]),
              );
              const canonical = links.flatMap((link) => {
                const occurrence = ownedOccurrences.get(link.scopeKey);
                return link.entityId === key && occurrence ? [occurrence] : [];
              });
              const statementOwners = unique([
                ...canonical,
                ...acceptingOccurrences.filter(
                  (row) => row.acceptedTransactionId === key,
                ),
              ]);
              const statementHeads = await scoped.rows(
                sourceTransactionRecord,
                [...sourcesByTransaction.values(), statementOwners].flatMap(
                  (owners) =>
                    owners.flatMap((row) =>
                      row.currentObservationId
                        ? [row.currentObservationId]
                        : [],
                    ),
                ),
              );
              const charge = input.transactions.find((row) => row.id === key);
              const peerCharges = peerChargesByScope.get(key) ?? [];
              const [
                accounts,
                vendorAccounts,
                peerAllocations,
                bookedExpenses,
                peerVendors,
                peerOwners,
              ] = await Promise.all([
                scoped.lookup(
                  financialAccount,
                  accountCore,
                  [...input.transactions, ...peerCharges].map(
                    (row) => row.accountId,
                  ),
                ),
                scoped.rows(
                  vendorAccount,
                  input.purchases.flatMap((row) =>
                    row.vendorAccountId ? [row.vendorAccountId] : [],
                  ),
                ),
                scoped.lookup(
                  financialTransactionAllocation,
                  transactionAllocations,
                  peerCharges.map((row) => row.id),
                ),
                scoped.lookup(
                  expense,
                  bookingExpenses,
                  charge && peerCharges.length
                    ? [
                        ...new Set([
                          charge.shortcode,
                          ...peerCharges.map((row) => row.shortcode),
                        ]),
                      ]
                    : [],
                ),
                scoped.lookup(vendor, vendorMerchants, [
                  ...new Set(
                    peerCharges.flatMap((peer) => {
                      const seller = standingFactKey("vendorMerchant", {
                        description: peer.rawDescription ?? peer.merchant,
                      });
                      return seller ? [seller] : [];
                    }),
                  ),
                ]),
                peerCharges.length
                  ? scoped.select(
                      recordKey,
                      peerCharges.map((peer) =>
                        scopeOwnerKey({ kind: "purchaseEvent", key: peer.id }),
                      ),
                      sql`${recordKey.scopeKind} = 'purchaseEvent' AND ${recordKey.scopeKey} = ANY(${textArrayParam(peerCharges.map((peer) => peer.id))})
                        AND ${recordKey.entity} = ${"purchase"} AND ${activeRecordKeySql()}`,
                    )
                  : [],
              ]);
              const parties = await scoped.rows(ledgerParty, [
                ...referenceIdsOf(key, "ledgerParty"),
                ...accounts.flatMap((row) =>
                  [row.ledgerPartyId, row.primaryCardholderId].filter(
                    (id): id is NonNullable<typeof id> => !!id,
                  ),
                ),
                ...input.attributions.flatMap((row) =>
                  row.ledgerPartyId ? [row.ledgerPartyId] : [],
                ),
                ...recordedPurchaserIds(input.purchases, [
                  ...vendorAccounts.values(),
                ]),
              ]);
              const account = accounts.find(
                (row) => row.id === charge?.accountId,
              );
              const party = account?.ledgerPartyId
                ? parties.get(account.ledgerPartyId)
                : null;
              const purchaserChoices =
                charge &&
                account &&
                (!party ||
                  party.kind === "guest" ||
                  (party.kind === "household" &&
                    account.identity.kind === "cash"))
                  ? await scoped.lookup(ledgerParty, purchaserMembers, [
                      "member",
                    ])
                  : [];
              return [
                key,
                {
                  ...(await loadOrderPurchaseInput(
                    scoped,
                    {
                      ...input,
                      vendors: unique([...input.vendors, ...peerVendors]),
                      accounts,
                      parties: unique([
                        ...parties.values(),
                        ...purchaserChoices,
                      ]),
                      occurrences: canonical,
                    },
                    referenceIdsOf(key, "product"),
                    orderBindings,
                  )),
                  vendorDistinctions: await (async () => {
                    const subjects = input.vendors
                      .filter((row) => !row.deletedAt && !row.systemKey)
                      .map((row) => recordSubject("vendor", row.id));
                    if (booked(key) || subjects.length < 2)
                      return new Set<string>();
                    return distinctVendorPairs(
                      await scoped.select(
                        decision,
                        subjects.map(decisionKey),
                        sql`${decision.channel} = ${"identity"}
                        AND ${decision.subject} = ANY(${textArrayParam(subjects)})
                        AND ${decision.other} = ANY(${textArrayParam(subjects)})`,
                      ),
                    );
                  })(),
                  reviewPurchaseIds,
                  ...standingOf(key),
                  sourcesByTransaction,
                  vendorAccounts: [...vendorAccounts.values()],
                  peerCharges,
                  peerAllocations,
                  peerPurchaseOwners: new Set(
                    peerOwners.map((row) => row.scopeKey),
                  ),
                  bookedExpenses: bookedExpenses.filter(
                    (row) => !row.deletedAt,
                  ),
                  statementHeads: [...statementHeads.values()],
                  statementOwners,
                  statementRecords: await boundStatementRecords(
                    scoped,
                    ownBindings,
                  ),
                },
              ] as const;
            },
          ),
        ),
      );
    },
    // oxlint-disable-next-line complexity -- prerequisite, identity and conservation refusals form one atomic money plan.
    reconcile(input, c) {
      const subject = `purchaseEvent:${input.key}`;
      if (c.decision("rejection", subject)?.kind === "reject") {
        retained(c, input.statementRecords);
        return c.done();
      }
      // Manual entries and the later order-evidence writer's reviewed record decisions
      // use the same ownership and precedence as statement-derived records.
      let seeds: {
        target: ColumnRef;
        naturalKey: string;
        values: Parameters<Pure["record"]>[2];
        fact?: string;
        decision?: string;
        baseline?: boolean;
      }[] = [];
      const addSeed = (
        data: Input["manuals"][number]["payload"],
        authority: { fact: string } | { decision: string },
      ) => {
        if (
          !data ||
          typeof data !== "object" ||
          Array.isArray(data) ||
          typeof data.table !== "string" ||
          typeof data.naturalKey !== "string" ||
          !data.values ||
          typeof data.values !== "object" ||
          Array.isArray(data.values)
        )
          return;
        const target = Object.values(purchaseEventTables).find(
          (item) => item.target.name === data.table,
        )?.target;
        if (target)
          seeds.push({
            target,
            naturalKey: data.naturalKey,
            values: restorePurchaseValues(data.values),
            ...authority,
            baseline: "fact" in authority && !!data.acceptedScope,
          });
      };
      const orderedManuals = [...input.manuals].sort(
        (left, right) =>
          left.createdAt.getTime() - right.createdAt.getTime() ||
          left.id.localeCompare(right.id),
      );
      for (const entry of orderedManuals)
        addSeed(entry.payload, { fact: entry.id });
      const manualSeeds = [...seeds];
      for (const [field, decision] of c.assignments(subject)) {
        if (field.startsWith("record:") && decision.kind === "set")
          addSeed(decision.value, { decision: decision.id });
      }
      const combined = new Map<string, (typeof seeds)[number]>();
      for (const seed of seeds) {
        const key = `${seed.target.name}:${seed.naturalKey}`;
        combined.set(key, { ...combined.get(key), ...seed });
      }
      seeds = [...combined.values()];
      // A computation that could not read a solely accepted order holds no
      // evidence against it: the order and its own payments stay accepted.
      for (const accepted of input.unreadAccepted)
        c.keepBaselineBinding(accepted.fact, accepted.eventKey);
      const order = reconcileOrderPurchase(input, c, seeds, manualSeeds);
      if (order) return order;
      if (seeds.length) {
        const acceptedTransaction = input.transactions.find(
          (row) => row.id === input.key && !row.deletedAt,
        );
        const slices = input.allocations.filter(
          (row) => !row.deletedAt && row.transactionId === input.key,
        );
        for (const seed of seeds) {
          const id = c.identity(seed.target, seed.naturalKey).id;
          for (const [field, decision] of c.assignments(
            recordSubject(seed.target.entity ?? seed.target.name, id),
          )) {
            if (seed.target.columns.includes(field))
              Object.assign(
                seed.values,
                restorePurchaseValues({
                  [field]: decision.kind === "none" ? null : decision.value,
                }),
              );
          }
        }
        // Read after field decisions apply: a member who itemizes the bank
        // lump re-bases it to an item line, and it stops being an aggregate.
        const aggregateSeeds = seeds.filter(
          (seed) =>
            seed.target === expenseRecords &&
            !rejectedRecord(c, seed.target, seed.naturalKey) &&
            seed.values.lineBasis === "allocation" &&
            seed.values.economicRole !== "reimbursement",
        );
        const projectedAmount = (slice: Input["allocations"][number]) => {
          const seed = seeds.find(
            (seed) =>
              seed.target === allocationRecords &&
              c.recordId(allocationRecords, seed.naturalKey) === slice.id,
          );
          return seed && typeof seed.values.amountMinor === "bigint"
            ? seed.values.amountMinor
            : slice.amountMinor;
        };
        const projectedSlices = slices.map(projectedAmount);
        const purchaseTotal =
          aggregateSeeds.length === 1
            ? input.allocations
                .filter(
                  (row) =>
                    !row.deletedAt &&
                    row.purchaseId === aggregateSeeds[0]!.values.purchaseId &&
                    input.transactions.some(
                      (transaction) =>
                        transaction.id === row.transactionId &&
                        !transaction.deletedAt,
                    ),
                )
                .reduce((sum, row) => sum + projectedAmount(row), 0n)
            : null;
        // The aggregate holds the spending no other line records: beside a
        // tax line or friends' reimbursement lines, the Purchase's lines
        // together, not the aggregate alone, settle its allocations.
        const purchaseLinesTotal = () => {
          const purchaseId = aggregateSeeds[0]!.values.purchaseId;
          const costs = new Map<string, bigint | null>();
          for (const row of input.expenses)
            if (!row.deletedAt && !row.future && row.purchaseId === purchaseId)
              costs.set(row.id, row.cost);
          for (const seed of seeds) {
            if (
              seed.target !== expenseRecords ||
              rejectedRecord(c, seed.target, seed.naturalKey)
            )
              continue;
            const id = c.identity(seed.target, seed.naturalKey).id;
            costs.delete(id);
            if (seed.values.purchaseId === purchaseId && !seed.values.future)
              costs.set(
                id,
                typeof seed.values.cost === "bigint" ? seed.values.cost : null,
              );
          }
          let total = 0n;
          for (const cost of costs.values()) {
            if (cost === null) return null;
            total += cost;
          }
          return total;
        };
        if (
          acceptedTransaction &&
          slices.length &&
          (projectedSlices.reduce((sum, value) => sum + value, 0n) !==
            acceptedTransaction.amount ||
            (aggregateSeeds.length === 1 &&
              aggregateSeeds[0]!.values.cost !== purchaseTotal &&
              purchaseLinesTotal() !== purchaseTotal))
        ) {
          c.disagree(
            "the recorded spending and allocation slices disagree with the statement movement",
          );
        }
        for (const seed of seeds) c.identity(seed.target, seed.naturalKey);
        const seeded = new Set<string>();
        const livePurchaseKeys = new Set(c.existing(purchaseRecords));
        for (const seed of seeds) {
          const key = `${seed.target.name}:${seed.naturalKey}`;
          seeded.add(key);
          const provenance = seed.decision
            ? Object.fromEntries(
                Object.keys(seed.values).map((field) => [
                  field,
                  seed.decision!,
                ]),
              )
            : {};
          const id = record(
            c,
            seed.target,
            seed.naturalKey,
            seed.values,
            provenance,
          );
          if (!seed.fact) continue;
          const fact = { kind: "manualEntry", id: seed.fact };
          const originalPurchaseId =
            seed.baseline &&
            seed.target === purchaseRecords &&
            seed.naturalKey.startsWith("legacy:")
              ? seed.naturalKey.slice("legacy:".length)
              : null;
          const retiredPurchase = originalPurchaseId
            ? c.stored(purchaseRecords, seed.naturalKey)
            : null;
          // A retired Purchase key preserves its snapshot and cannot prove a new binding.
          if (
            originalPurchaseId &&
            originalPurchaseId !== id &&
            retiredPurchase &&
            retiredPurchase.deletedAt === null &&
            !livePurchaseKeys.has(seed.naturalKey) &&
            c.reference("purchase", originalPurchaseId) === id
          ) {
            c.keepBaselineBinding(fact, originalPurchaseId);
            const proof = input.bindings.find(
              (binding) =>
                binding.fact.kind === fact.kind &&
                binding.fact.id === fact.id &&
                binding.basis === "proven",
            );
            if (proof) c.bind(fact, proof.eventKey);
            continue;
          }
          c.bind(fact, id);
        }
        for (const target of purchaseEventTargets)
          for (const key of c.existing(target))
            if (!seeded.has(`${target.name}:${key}`)) keep(c, target, key);
        return c.done();
      }
      const transaction = input.transactions.find(
        (row) => row.id === input.key && !row.deletedAt,
      );
      if (
        !transaction ||
        (!["purchase", "fee", "refund"].includes(transaction.kind) &&
          !(
            transaction.kind === "income" &&
            c.decision("assignment", subject, "economicRole")?.value ===
              "reimbursement" &&
            c.decision("assignment", subject, "book")?.value === true
          )) ||
        ["void", "expected"].includes(transaction.status) ||
        transaction.ledgerTransferId
      ) {
        // A removed, voided or reclassified charge supports no spending. Its
        // generated booking goes unless a member decision holds it; a merged
        // charge's booking now settles the survivor.
        const stored = input.transactions.find((row) => row.id === input.key);
        const survivor = stored
          ? c.reference("financialTransaction", input.key)
          : null;
        if (
          !stored ||
          (survivor !== null && survivor !== input.key) ||
          !purchaseEventTargets.some((target) => c.existing(target).length)
        ) {
          retained(c, input.statementRecords);
          return c.done();
        }
        if (decidedBooking(c, subject)) {
          c.gap.unsupported(
            "the charge no longer supports this spending, and the booking carries member decisions",
            {
              cause:
                "purchaseEvent.charge-no-longer-supports-spending-booking-carries",
            },
          );
          retained(c, input.statementRecords);
          return c.done();
        }
        // The Purchase it created stays while it holds other spending: its
        // delete policy would unbook the other charges.
        for (const target of purchaseEventTargets)
          for (const key of c.existing(target))
            c.retire(
              target,
              key,
              target === bookingVendors ||
                (target === purchaseRecords &&
                  holdsOtherSpending(c, input, c.recordId(target, key)))
                ? "keep"
                : "remove",
            );
        return c.done();
      }
      const chosen = (field: string) =>
        c.decision("assignment", subject, field);
      const value = (field: string) => chosen(field)?.value;
      const existingPurchaseKey = c.existing(purchaseRecords)[0];
      const existingPurchaseId = existingPurchaseKey
        ? c.recordId(purchaseRecords, existingPurchaseKey)
        : null;
      const existingPurchase = input.purchases.find(
        (row) => row.id === existingPurchaseId,
      );
      const recorded = input.allocations.filter(
        (row) => !row.deletedAt && row.transactionId === transaction.id,
      );
      const ownAllocations = new Set(
        c
          .existing(allocationRecords)
          .map((key) => c.recordId(allocationRecords, key)),
      );
      const prior = recordedSpendingOutcome({
        amountMinor: transaction.amount,
        beneficiariesSpecified: false,
        lineageMatches: true,
        allocations: recorded,
        purchases: recorded.map((allocation) => {
          const row = input.purchases.find(
            (p) => p.id === allocation.purchaseId && !p.deletedAt,
          );
          return {
            id: allocation.purchaseId,
            shortcode: row?.shortcode ?? "",
            availableMinor: availableSpendingMinor(
              graph(input, allocation.purchaseId),
              transaction.amount,
              transaction.id,
            ),
          };
        }),
      });
      if (
        recorded.length &&
        !recorded.every((row) => ownAllocations.has(row.id))
      ) {
        if (prior?.kind === "review")
          c.gap.agent(prior.reason, { cause: "purchaseEvent.prior-booking" });
        retained(c, input.statementRecords);
        return c.done();
      }
      const account = input.accounts.find(
        (row) => row.id === transaction.accountId && !row.deletedAt,
      );
      if (!account) {
        c.gap.evidence("a live financial account", "cubby", {
          cause: "purchaseEvent.live-financial-account",
        });
        retained(c, input.statementRecords);
        return c.done();
      }
      const accountParty =
        input.parties.find((row) => row.id === account.ledgerPartyId) ?? null;
      const spendingDate =
        transaction.transactionDate ?? transaction.postedDate;
      const primaryId =
        account.primaryCardholderId ??
        (account.primaryCardholderMode === "inherit" &&
        accountParty?.kind === "member"
          ? accountParty.id
          : null);
      const primaryCardholder =
        input.parties.find((row) => row.id === primaryId) ?? null;
      const soleAccess =
        !!spendingDate &&
        !account.authorizedUsers.some(
          (period) =>
            (!period.validFrom || period.validFrom <= spendingDate) &&
            (!period.validTo || period.validTo >= spendingDate),
        );
      const purchaser = financialAccountPurchaser(
        { ...account, ledgerParty: accountParty },
        { soleAccess, primaryCardholder },
      );
      const householdCash =
        account.identity.kind === "cash" &&
        accountParty?.kind === "household" &&
        !accountParty.deletedAt;
      const acceptedPurchase =
        existingPurchase ??
        (recorded.length === 1
          ? input.purchases.find(
              (row) => row.id === recorded[0]!.purchaseId && !row.deletedAt,
            )
          : undefined);
      const unaccepted = !existingPurchase && !recorded.length;
      const cashPurchaser =
        unaccepted && householdCash && input.cashPurchaser
          ? c.reference("ledgerParty", input.cashPurchaser)
          : null;
      const purchaserChoice =
        typeof value("purchaserId") === "string"
          ? c.reference("ledgerParty", String(value("purchaserId")))
          : (purchaser?.id ??
            (acceptedPurchase
              ? orderPurchaser(input, acceptedPurchase)
              : null) ??
            input.parties.find(
              (party) =>
                party.id === cashPurchaser &&
                !party.deletedAt &&
                party.kind === "member" &&
                party.userId,
            )?.id ??
            null);
      const merchant =
        transaction.merchant?.trim() ||
        transaction.rawDescription?.trim() ||
        "";
      const reviewedName =
        typeof value("vendorName") === "string"
          ? String(value("vendorName")).trim()
          : null;
      const spendingSubject = {
        ...transaction,
        amount: minorToMoney(transaction.amount),
      };
      const ordinaryVendors = input.vendors.filter(
        (row) => !row.deletedAt && !row.systemKey,
      );
      const resolve = (name: string) => {
        const result = vendorNameResolution(
          ordinaryVendors,
          name,
          input.vendorDistinctions,
        );
        return {
          row: result.kind === "match" ? result.row : null,
          candidates: result.kind === "ambiguous" ? result.candidates : [],
        };
      };
      const sellerKey = standingFactKey("vendorMerchant", {
        description: transaction.rawDescription ?? transaction.merchant,
      });
      const sellerEvidence = {
        transactionId: transaction.id,
        rawDescription: transaction.rawDescription,
        merchant: transaction.merchant,
      };
      const raw = resolve(merchant);
      const seller = sellerKey ? resolve(sellerKey) : raw;
      const standing = seller.row?.aliases.some(
        (alias) => statementMerchantKey(alias) === sellerKey,
      )
        ? seller.row
        : null;
      const standingRef =
        standing && sellerKey
          ? standingFactRef("vendorMerchant", sellerKey)
          : undefined;
      const selectedFromDecision = typeof value("vendorId") === "string";
      const acceptedVendorId = acceptedPurchase?.vendorId;
      const selectedId = selectedFromDecision
        ? c.reference("vendor", String(value("vendorId")))
        : (acceptedVendorId ?? standing?.id);
      const selected = input.vendors.find(
        (row) => row.id === selectedId && !row.deletedAt,
      );
      const identityInput =
        selected ||
        raw.row ||
        raw.candidates.length ||
        seller.row ||
        seller.candidates.length
          ? null
          : statementMerchantIdentityInput(spendingSubject);
      if (
        identityInput &&
        !selectedFromDecision &&
        !reviewedName &&
        value("advice") === undefined &&
        c.existingBindings().some((binding) => binding.basis === "baseline")
      ) {
        c.gap.evidence(
          "a supported Vendor for the retained merchant",
          "agent",
          { cause: "purchaseEvent.supported-vendor-retained-merchant" },
        );
        retained(c, input.statementRecords);
        return c.done();
      }
      const identityAnswer = identityInput
        ? c.answer(
            input.historyBooking ? historyMerchant : merchantIdentityAsk,
            merchantIdentityRequest(identityInput),
            {
              request: !input.historyBooking,
            },
          )
        : null;
      const identity =
        identityAnswer?.status === "answered"
          ? merchantAnswer(identityAnswer.output)
          : null;
      const supportInput =
        identity && identityInput
          ? statementMerchantSupportInput(identityInput, identity)
          : null;
      const support = supportInput
        ? c.answer(
            input.historyBooking ? historySupport : merchantSupportAsk,
            input.historyBooking
              ? historySupportRequest(supportInput)
              : supportRequest(supportInput),
            {
              request: !input.historyBooking,
            },
          )
        : null;
      const escrowInput = statementEscrowInput(
        spendingSubject,
        account.identity.kind === "loan",
      );
      const escrow = escrowInput
        ? c.answer(
            input.historyBooking ? historyEscrow : escrowAsk,
            input.historyBooking
              ? historyEscrowRequest(escrowInput)
              : escrowRequest(escrowInput),
            { request: !input.historyBooking },
          )
        : null;
      if (
        input.historyBooking &&
        [identityAnswer, support, escrow].some(
          (answer) => answer?.status === "missing",
        )
      ) {
        c.gap.evidence(FUNDED_STATEMENT_SPENDING, "cubby", {
          cause: "purchaseEvent.funded-statement-spending",
        });
        retained(c, input.statementRecords);
        return c.done();
      }
      const storedAdvice = {
        vendorName: identity?.name ?? null,
        vendorConfidence:
          support?.status === "answered" && supportAnswer(support.output)
            ? identity?.confidence
            : "low",
        counterparty: identity?.counterparty ?? "unknown",
        ...(escrow?.status === "answered"
          ? { escrowDisbursement: escrowAnswer(escrow.output) }
          : {}),
      };
      const adviceResult = financialSpendingAdvice.safeParse(
        value("advice") ?? storedAdvice,
      );
      const advice = adviceResult.success ? adviceResult.data : null;
      const cleanName = reviewedName ?? advice?.vendorName ?? merchant;
      const checked = [seller, resolve(cleanName)];
      if (!seller.row && raw.row) checked.push(raw);
      const rawResolved = !!seller.row;
      const resolvedVendor =
        selected ??
        checked.find((result) => result.row)?.row ??
        raw.row ??
        null;
      const descriptorVendor =
        unaccepted &&
        sellerKey &&
        !seller.row &&
        !seller.candidates.length &&
        !selectedFromDecision &&
        !reviewedName &&
        raw.row?.id === resolvedVendor?.id &&
        raw.row &&
        !raw.row.systemKey &&
        [raw.row.name, ...raw.row.aliases].some(
          (name) =>
            statementMerchantKey(name) === statementMerchantKey(merchant),
        )
          ? raw.row
          : null;
      const sources = input.occurrences.filter((row) => !row.deletedAt);
      const purchaserParty = purchaserChoice
        ? (input.parties.find(
            (row) => row.id === purchaserChoice && !row.deletedAt,
          ) ?? null)
        : null;
      const blocker = spendingBlocker({
        facts: {
          source: {
            accountId: parseShortcodeFor("financialAccount", account.shortcode),
            kind: transaction.kind,
            status: transaction.status,
            amountMinor: transaction.amount,
            transactionDate: transaction.transactionDate,
            postedDate: transaction.postedDate,
            merchant: transaction.merchant,
            rawDescription: transaction.rawDescription,
            sourceRefs: sources.length
              ? sources.map((row) => ({
                  source: row.source,
                  externalId: row.shortcode,
                }))
              : [{ source: "manual", externalId: transaction.shortcode }],
          },
          account: { ...account, ledgerParty: accountParty },
          purchaser: purchaserParty,
        },
        advice: reviewedName
          ? {
              ...(advice ?? financialSpendingAdvice.parse({})),
              vendorName: reviewedName,
              vendorConfidence: "high",
              counterparty: "business",
            }
          : advice,
        vendorResolved: !!resolvedVendor,
        ambiguous:
          !selected && checked.some((result) => result.candidates.length > 0),
      });
      if (descriptorVendor && sellerKey && !blocker) {
        c.patch(bookingVendors, descriptorVendor.id, {
          aliases: [...descriptorVendor.aliases, sellerKey],
        });
      }
      if (blocker?.purchaserRequired) {
        const standingCash = householdCash && unaccepted;
        c.gap.choose(blocker.reason, {
          cause: "purchaseEvent.purchaser",
          ...(standingCash && { roster: "standing" as const }),
          holdKind: "identity_ambiguity",
          actions: input.parties
            .filter(
              (party) =>
                !party.deletedAt && party.kind === "member" && party.userId,
            )
            .flatMap((party): KernelGapAction[] => {
              const exact: KernelGapAction = {
                channel: "assignment",
                kind: "set",
                subject,
                field: "purchaserId",
                value: party.shortcode,
                label: `Bought by ${party.name}`,
              };
              return standingCash
                ? [
                    offerStandingFact(
                      "cashPurchaser",
                      standingFactKey("cashPurchaser", {
                        accountId: account.id,
                      }),
                      party.shortcode,
                      { transactionId: transaction.id },
                      {
                        subject,
                        label: `Use ${party.name} for purchases from this cash account`,
                      },
                    ),
                    exact,
                  ]
                : [exact];
            }),
        });
        retained(c, input.statementRecords);
        return c.done();
      }
      if (
        unaccepted &&
        sellerKey &&
        !seller.row &&
        !seller.candidates.length &&
        !selectedFromDecision &&
        !reviewedName &&
        value("book") !== true &&
        value("purchaseId") === undefined &&
        !descriptorVendor &&
        (blocker?.actor === "agent" ||
          (!resolvedVendor &&
            (advice?.counterparty === "person" ||
              advice?.counterparty === "payment_processor")) ||
          checked.some(({ candidates }) => candidates.length > 0) ||
          (!blocker && resolvedVendor))
      ) {
        const sellerAction = (choice: string, label: string): KernelGapAction =>
          offerStandingFact(
            "vendorMerchant",
            sellerKey,
            choice,
            sellerEvidence,
            { subject, label },
          );
        const candidates = uniqueSellerCandidates(input, c);
        if (input.sellerCandidates !== null) {
          if (
            input.sellerCandidates.length === 0 &&
            input.sellerConfirmedUnknown
          ) {
            c.gap.evidence(
              "a retained receipt or a supported Vendor alias for this statement seller",
              sourceActor("the bank"),
              {
                cause:
                  "purchaseEvent.retained-receipt-supported-vendor-alias-statement",
              },
            );
          } else {
            c.gap.choose("Which Vendor does this statement seller identify?", {
              cause:
                "purchaseEvent.which-vendor-does-statement-seller-identify",
              holdKind: "identity_ambiguity",
              actions: [
                ...candidates.map((row) =>
                  sellerAction(row.shortcode, `Use ${row.name}`),
                ),
                sellerAction(
                  STATEMENT_SELLER_UNKNOWN,
                  "Wait for evidence identifying this seller",
                ),
              ],
            });
          }
        } else {
          c.gap.agent(
            "Research the statement seller and submit the supported Vendor shortcodes as candidates on this answer.",
            {
              cause:
                "purchaseEvent.research-statement-seller-submit-supported-vendor",
              actions: [
                sellerAction(
                  STATEMENT_SELLER_RESEARCH,
                  "Record researched Vendors (empty if none fit)",
                ),
              ],
            },
          );
        }
        retained(c, input.statementRecords);
        return c.done();
      }
      if (blocker) {
        if (blocker.actor === "agent") {
          c.gap.agent(blocker.reason, {
            cause: "purchaseEvent.vendor-research",
          });
        } else {
          c.gap.choose(blocker.reason, {
            cause: "purchaseEvent.vendor",
            roster:
              sellerKey && !seller.candidates.length ? "standing" : "stable",
            holdKind: "identity_ambiguity",
            actions: input.vendors
              .filter((row) => !row.deletedAt)
              .map((row) =>
                sellerKey && !seller.candidates.length
                  ? offerStandingFact(
                      "vendorMerchant",
                      sellerKey,
                      row.shortcode,
                      sellerEvidence,
                      { subject, label: `Use ${row.name}` },
                    )
                  : {
                      channel: "assignment",
                      kind: "set",
                      subject,
                      field: "vendorId",
                      value: row.shortcode,
                      label: `Use ${row.name}`,
                    },
              ),
          });
        }
        retained(c, input.statementRecords);
        return c.done();
      }
      const bookings = [
        {
          vendorId: resolvedVendor?.shortcode ?? null,
          selectedCode: selected?.shortcode,
          name: cleanName,
          merchant,
        },
      ];
      const creations = bookingVendorCreations(bookings, [checked]);
      if (creations.kind !== "ready") {
        c.gap.agent(creations.reason, { cause: "purchaseEvent.creations" });
        retained(c, input.statementRecords);
        return c.done();
      }
      const vendorNaturalKey = ownKey(
        c,
        bookingVendors,
        `vendor:${statementMerchantKey(cleanName)}`,
      );
      const vendorIdentity = c.identity(bookingVendors, vendorNaturalKey);
      const minted = {
        id: vendorIdentity.id,
        shortcode: vendorIdentity.shortcode!,
      };
      const selection = bookingVendorSelection(
        bookings,
        [checked],
        selected ? [selected] : [],
        new Map([[0, { row: minted, candidates: [] }]]),
      );
      if (selection.kind !== "ready") {
        c.gap.agent(selection.reason, { cause: "purchaseEvent.selection" });
        retained(c, input.statementRecords);
        return c.done();
      }
      const vendorRow = selection.rows[0]!;
      const date = transaction.transactionDate ?? transaction.postedDate!;
      const identitySubject = recordSubject(
        "financialTransaction",
        transaction.id,
      );
      const candidateDecision = (id: string) =>
        c.decision("identity", identitySubject, recordSubject("purchase", id));
      const identityActions = (
        candidate: { id: string; shortcode: string },
        kinds: readonly ("same" | "distinct")[],
      ): KernelGapAction[] =>
        kinds.map((kind) => ({
          channel: "identity",
          kind,
          subject: identitySubject,
          field: recordSubject("purchase", candidate.id),
          label: `${kind === "same" ? "Same" : "Distinct"} Purchase: ${candidate.shortcode}`,
        }));
      const candidates = input.purchases
        .flatMap((row) => {
          if (row.deletedAt || row.id === existingPurchaseId) return [];
          const decision = candidateDecision(row.id);
          if (
            decision?.kind === "distinct" ||
            (!decision &&
              (row.vendorId !== vendorRow.id ||
                !input.reviewPurchaseIds.has(row.id)))
          )
            return [];
          const capacity = graph(input, row.id);
          // A buying charge never settles a sale, nor a payout a purchase,
          // unless a member names that Purchase.
          if (
            !decision &&
            opposesSettlementDirection(
              purchaseSettlementDirection(capacity.lines),
              { amountMinor: transaction.amount, kind: transaction.kind },
            )
          )
            return [];
          const remaining = availableSpendingMinor(
            capacity,
            transaction.amount,
            transaction.id,
          );
          const fits =
            remaining !== null &&
            (transaction.amount < 0n
              ? remaining <= transaction.amount
              : remaining >= transaction.amount);
          return [
            {
              ...row,
              decision,
              remaining,
              fits,
              hardBlock: blocksAutomaticCharge(
                input,
                transaction,
                row,
                capacity,
                remaining,
              ),
            },
          ];
        })
        .sort((a, b) => a.id.localeCompare(b.id));
      const same = candidates.filter(
        ({ decision }) => decision?.kind === "same",
      );
      const fitting = candidates.filter(({ fits }) => fits);
      const exact = fitting.filter(
        ({ remaining }) => remaining === transaction.amount,
      );
      const explicitPurchase =
        typeof value("purchaseId") === "string"
          ? c.reference("purchase", String(value("purchaseId")))
          : null;
      const resolveBankTarget = (id: string) =>
        resolvePurchaseOwner(
          {
            vendorId: vendorRow.id,
            orderId: null,
            date,
            explicit: id,
            explicitAuthority: "member",
          },
          { purchases: input.purchases },
        );
      // A chosen Purchase that is gone is the member's to replace; booking a
      // new one would override their choice.
      if (
        typeof value("purchaseId") === "string" &&
        (!explicitPurchase ||
          resolveBankTarget(explicitPurchase).kind !== "existing")
      ) {
        c.gap.hold(
          "the Purchase chosen for this charge was removed; choose another Purchase or book it on its own",
          {
            cause:
              "purchaseEvent.purchase-chosen-charge-was-removed-choose-another",
            holdKind: "identity_ambiguity",
            actions: [
              {
                channel: "assignment",
                kind: "none",
                subject,
                field: "purchaseId",
                label: "Book it on its own",
              },
            ],
          },
        );
        retained(c, input.statementRecords);
        return c.done();
      }
      // A charge with an accepted allocation keeps that settlement when another
      // plausible order arrives. An exact member choice still takes precedence.
      if (
        recorded.length === 1 &&
        !existingPurchase &&
        value("purchaseId") === undefined &&
        !same.length &&
        c.decision(
          "identity",
          identitySubject,
          recordSubject("purchase", recorded[0]!.purchaseId),
        )?.kind !== "distinct"
      ) {
        retained(c, input.statementRecords);
        return c.done();
      }
      const hardBlock = candidates.find((candidate) => candidate.hardBlock);
      const matchingPurchaser =
        purchaserChoice &&
        accountParty?.id === purchaserChoice &&
        accountParty.kind === "member" &&
        !accountParty.deletedAt &&
        accountParty.userId
          ? purchaserChoice
          : null;
      const keyedPurchaser =
        !recorded.length &&
        !existingPurchase &&
        !same.length &&
        value("purchaseId") === undefined &&
        rawResolved
          ? matchingPurchaser
          : null;
      const automatic = keyedPurchaser
        ? keyedPurchase(
            input,
            c,
            transaction,
            vendorRow.id,
            keyedPurchaser,
            undefined,
            !!hardBlock,
          )
        : null;
      if (automatic?.kind === "review") {
        c.gap.choose(
          `whether this charge matches one of ${automatic.orders.length} candidate Purchases`,
          {
            cause:
              "purchaseEvent.whether-charge-matches-one-candidate-purchases",
            roster: "candidates",
            holdKind: "duplicate",
            actions: [
              ...candidates
                .filter((candidate) =>
                  automatic.orders.some((order) => order.id === candidate.id),
                )
                .flatMap((candidate) =>
                  identityActions(candidate, ["same", "distinct"]),
                ),
              {
                channel: "assignment",
                kind: "none",
                subject,
                field: "purchaseId",
                label: "Book it on its own",
              },
            ],
            cohort: JSON.stringify([vendorRow.shortcode, account.shortcode]),
          },
        );
        retained(c, input.statementRecords);
        return c.done();
      }
      if (automatic) {
        record(
          c,
          allocationRecords,
          "allocation",
          {
            transactionId: transaction.id,
            purchaseId: automatic.row.id,
            amountMinor: transaction.amount,
            confirmsMerchant: true,
          },
          { amountMinor: automatic.rule },
        );
        for (const target of purchaseEventTargets)
          if (target !== allocationRecords)
            for (const key of c.existing(target)) keep(c, target, key);
        for (const peer of automatic.peers)
          if (
            peer.id !== transaction.id &&
            peer.kind === "purchase" &&
            peer.amount === transaction.amount &&
            standingFactKey("vendorMerchant", {
              description: peer.rawDescription ?? peer.merchant,
            }) === sellerKey
          )
            c.emit(
              { kind: "purchaseEvent", key: peer.id },
              { when: "changed" },
            );
        return c.done();
      }
      const targetPurchase =
        explicitPurchase ?? (same.length === 1 ? same[0]!.id : null);
      const evidence =
        hardBlock ??
        exact[0] ??
        fitting[0] ??
        (same.length > 1 ? same[0] : undefined) ??
        candidates.find(
          ({ remaining }) =>
            remaining === null ||
            (remaining !== 0n && remaining < 0n === transaction.amount < 0n),
        );
      if (!targetPurchase && value("purchaseId") !== null && evidence) {
        if (descriptorVendor)
          c.emit(
            { kind: "purchaseEvent", key: transaction.id },
            { when: "changed" },
          );
        const heads = input.statementHeads.filter(
          (head) =>
            !head.deletedAt &&
            head.amount === transaction.amount &&
            (head.statementDate === transaction.transactionDate ||
              head.statementDate === transaction.postedDate) &&
            input.sourcesByTransaction
              .get(transaction.id)
              ?.some((owner) => owner.currentObservationId === head.id),
        );
        const purchaseLabel = `Purchase ${evidence.shortcode}`;
        const conflicting = same.length > 1;
        const plausible = exact.filter(
          (candidate) =>
            (!candidate.orderId ||
              (keyedPurchaser &&
                orderPurchaser(input, candidate) === keyedPurchaser &&
                accountSupportsPurchaser(account, keyedPurchaser, date))) &&
            ((candidate.date &&
              Math.abs(plainDateDaysBetween(candidate.date, date)) <=
                PURCHASE_CANDIDATE_DAYS) ||
              input.payments.some(
                (payment) =>
                  payment.purchaseId === candidate.id &&
                  payment.chargedAt &&
                  Math.abs(
                    plainDateDaysBetween(
                      householdLocalDate(payment.chargedAt),
                      date,
                    ),
                  ) <= KEYED_PAYMENT_DAYS,
              )),
        );
        if (
          !hardBlock &&
          (conflicting ||
            (plausible.length >= 2 &&
              heads.some((head) => head.providerStatus !== "pending")))
        ) {
          const choices = conflicting
            ? candidates.filter(
                (candidate) => candidate.fits || same.includes(candidate),
              )
            : plausible;
          c.gap.choose(
            conflicting
              ? "which Purchase to keep after conflicting charge matches"
              : `whether this charge matches one of ${plausible.length} candidate Purchases`,
            {
              cause: "purchaseEvent.charge-candidate-purchases",
              roster: "candidates",
              holdKind: "duplicate",
              actions: choices.flatMap((candidate) =>
                identityActions(
                  candidate,
                  candidate.fits ? ["same", "distinct"] : ["distinct"],
                ),
              ),
              cohort: JSON.stringify([vendorRow.shortcode, account.shortcode]),
            },
          );
        } else if (
          (hardBlock || exact.length > 1 || !fitting.length) &&
          heads.length &&
          heads.every((head) => head.providerStatus === "pending")
        ) {
          c.gap.evidence(
            `the bank posting for the charge that may match ${purchaseLabel}`,
            sourceActor("the bank"),
            { cause: "purchaseEvent.bank-posting-charge-may-match" },
          );
        } else if (hardBlock || !fitting.length) {
          c.gap.agent(
            `whether this charge duplicates spending on ${purchaseLabel}`,
            {
              cause: "purchaseEvent.whether-charge-duplicates-spending",
              actions: identityActions(
                evidence,
                evidence.fits ? ["same", "distinct"] : ["distinct"],
              ),
            },
          );
        } else {
          const wait =
            !hardBlock && exact.length === 1 && keyedPurchaser
              ? exactPurchaseEvidenceWait(
                  input,
                  c,
                  transaction,
                  evidence,
                  keyedPurchaser,
                  date,
                )
              : null;
          if (wait) {
            c.gap.evidence(`${wait.input} for ${purchaseLabel}`, wait.actor, {
              cause: "purchaseEvent.candidate-purchase-evidence",
            });
          } else {
            const { ranked, roster } = rankedPurchaseResearch(fitting, date);
            const question =
              exact.length === 1
                ? `whether this charge matches ${purchaseLabel}; verify ${missingExactPurchaseProof(input, transaction, evidence, matchingPurchaser, rawResolved, date)}`
                : exact.length === 0
                  ? `whether this charge is a split payment toward one of ${ranked.length} Purchases with room`
                  : "whether this charge matches a candidate Purchase";
            c.gap.agent(`${question}. ${roster}`, {
              cause: "purchaseEvent.charge-candidate-review",
              actions: ranked.flatMap((candidate) =>
                identityActions(candidate, ["same", "distinct"]),
              ),
            });
          }
        }
        retained(c, input.statementRecords);
        return c.done();
      }
      const targetOwner =
        targetPurchase && targetPurchase !== existingPurchaseId
          ? resolveBankTarget(targetPurchase)
          : null;
      const existingTarget =
        targetOwner?.kind === "existing" ? targetOwner.purchase : undefined;
      const resolved = input.vendors.find((row) => row.id === vendorRow.id);
      const waiting =
        transaction.itemizationExpectation ??
        existingTarget?.itemizationExpectation ??
        resolved?.itemizationExpectation;
      if (!existingTarget && waiting === "required" && value("book") !== true) {
        c.gap.evidence("order details", sourceActor("the merchant"), {
          cause: "purchaseEvent.order-details",
          actions: [
            {
              channel: "assignment",
              kind: "set",
              subject,
              field: "book",
              value: true,
              label: "Book a lump Expense",
            },
          ],
        });
        retained(c, input.statementRecords);
        return c.done();
      }
      // Only a member's explicit category is stored and must be live. Absent,
      // weak or retired derived categories never hold booking: the Expense
      // books Uncategorized and its resolver reads Vendor defaults live.
      // A member choice whose category no longer resolves holds the booking:
      // booking without it would record their decision as no category.
      const categoryChosen = typeof value("spendingCategoryId") === "string";
      const selectedCategory = categoryChosen
        ? c.reference("spendingCategory", String(value("spendingCategoryId")))
        : null;
      const category = selectedCategory
        ? spendingCategoryForDiscovery(input.categories, {
            id: selectedCategory,
          })
        : undefined;
      if (categoryChosen && !category) {
        c.gap.evidence("a live spending category", "cubby", {
          cause: "purchaseEvent.live-spending-category",
        });
        retained(c, input.statementRecords);
        return c.done();
      }
      // A charge joins an existing Purchase only where its lines leave room
      // for it; a lump beside priced or unpriced lines counts spending twice.
      // The lump this scope booked there is its own answer, not a line that
      // leaves room, or the next pass would retire it and the one after rebook it.
      const ownExpenses = new Set(
        c
          .existing(expenseRecords)
          .map((key) => c.recordId(expenseRecords, key)),
      );
      const targetGraph = existingTarget
        ? graph(input, existingTarget.id, ownExpenses)
        : undefined;
      const targetLines = (targetGraph?.lines ?? []).filter(
        (line) => !line.future && line.economicRole === "vendor",
      );
      const available = targetLines.length
        ? availableSpendingMinor(
            targetGraph,
            transaction.amount,
            transaction.id,
          )
        : 0n;
      if (available === null) {
        c.gap.agent(
          "the chosen Purchase has an unpriced or unclassified line or an uncertain payment, so its remaining capacity for this charge is unknown",
          {
            cause:
              "purchaseEvent.chosen-purchase-has-unpriced-unclassified-line-unc",
          },
        );
        retained(c, input.statementRecords);
        return c.done();
      }
      const reimbursementCodes = new Set(
        targetGraph?.lines
          .filter((line) => line.economicRole === "reimbursement")
          .map((line) => line.bookingTransactionCode),
      );
      const capacity = bookingAction({
        economicRole:
          value("economicRole") === "reimbursement"
            ? "reimbursement"
            : "vendor",
        transactionAmountMinor: transaction.amount,
        expenses: (targetGraph?.lines ?? []).map((line) => ({
          ...line,
          carriedElsewhere: false,
        })),
        previouslySettledMinor: (targetGraph?.settlements ?? [])
          .filter(
            (entry) =>
              entry.transactionId !== transaction.id &&
              entry.kind !== "income" &&
              !reimbursementCodes.has(entry.transactionCode) &&
              entry.amountMinor < 0n === transaction.amount < 0n,
          )
          .reduce((sum, entry) => sum + entry.amountMinor, 0n),
      });
      if (capacity.kind === "refused") {
        c.gap.agent(capacity.reason, { cause: "purchaseEvent.capacity" });
        retained(c, input.statementRecords);
        return c.done();
      }
      // Moving the charge retires the Purchase this scope created for it, which
      // must not hold anyone else's spending.
      if (
        existingTarget &&
        existingPurchaseId &&
        holdsOtherSpending(c, input, existingPurchaseId)
      ) {
        c.gap.agent(
          "the Purchase this charge booked holds other spending; reconcile it before moving the charge",
          {
            cause:
              "purchaseEvent.purchase-charge-booked-holds-other-spending-reconc",
          },
        );
        retained(c, input.statementRecords);
        return c.done();
      }
      const rows = statementBookingRows({
        charge: {
          transactionId: parseShortcodeFor(
            "financialTransaction",
            transaction.shortcode,
          ),
          amountMinor: transaction.amount,
          date,
          name: merchant,
        },
        purchaseId: existingTarget
          ? parseShortcodeFor("purchase", existingTarget.shortcode)
          : null,
        purchaserId: purchaserParty
          ? parseShortcodeFor("ledgerParty", purchaserParty.shortcode)
          : null,
        vendorId: parseShortcodeFor("vendor", vendorRow.shortcode),
        categoryOverride:
          typeof value("spendingCategoryId") === "string" && category
            ? parseShortcodeFor("spendingCategory", category.shortcode)
            : null,
        economicRole:
          value("economicRole") === "reimbursement"
            ? "reimbursement"
            : "vendor",
        costType: financialSpendingCostType(
          transaction.kind,
          value("costType") === "services"
            ? "services"
            : value("costType") === "tools"
              ? "tools"
              : undefined,
        ),
        trade: "other",
        beneficiaries: undefined,
        confirmsMerchant: value("confirmsMerchant") !== false,
        remainingBookedMinor: capacity.remainingBookedMinor,
      });
      const purchaseKey = ownKey(c, purchaseRecords, "purchase");
      const purchaseId =
        existingTarget?.id ?? c.identity(purchaseRecords, purchaseKey).id;
      const violation = allocationSetViolation({
        transactionAmountMinor: transaction.amount,
        kind: transaction.kind,
        next: [{ purchaseId, amountMinor: rows.allocation.amountMinor }],
      });
      if (violation) {
        c.gap.agent(violation, { cause: "purchaseEvent.allocation-violation" });
        retained(c, input.statementRecords);
        return c.done();
      }
      // The member's attach decision carries the whole move: what it points at
      // the chosen Purchase and what it retires from the generated one apply
      // together, also while a baseline holds other differences.
      const attach = existingTarget
        ? (explicitPurchase
            ? chosen("purchaseId")
            : c.decision(
                "identity",
                identitySubject,
                recordSubject("purchase", existingTarget.id),
              )
          )?.id
        : undefined;
      const moves = attach && existingPurchaseId ? attach : undefined;
      // Each value a member decision supplied cites it, so a held baseline
      // still applies the decision. An explicit Book also covers every other
      // value of the records it creates; it never authorizes changes to
      // records that already exist.
      const decided = (field: string, applies = true) =>
        applies ? chosen(field)?.id : undefined;
      const authority = value("book") === true ? chosen("book")?.id : undefined;
      const vendorChoice =
        selected && selectedFromDecision
          ? decided("vendorId")
          : rawResolved
            ? standingRef
            : (decided("vendorName", !!reviewedName) ??
              decided(
                "advice",
                value("advice") !== undefined && !!advice?.vendorName,
              ));
      const declared = new Set<string>();
      const book = (
        target: ColumnRef,
        naturalKey: string,
        values: Parameters<Pure["record"]>[2],
        cites: Record<string, string | undefined> = {},
      ) => {
        declared.add(`${target.name}:${naturalKey}`);
        const created = !c.existing(target).includes(naturalKey);
        const provenance: Record<string, string> = {};
        for (const field of Object.keys(values)) {
          const id =
            (field === "purchaseId" ? attach : undefined) ??
            cites[field] ??
            (created ? authority : undefined);
          if (id) provenance[field] = id;
        }
        return record(c, target, naturalKey, values, provenance);
      };
      if (!resolvedVendor)
        book(
          bookingVendors,
          vendorNaturalKey,
          {
            name: cleanName,
            aliases:
              sellerKey && sellerKey !== statementMerchantKey(cleanName)
                ? [sellerKey]
                : [],
          },
          { name: vendorChoice, aliases: vendorChoice },
        );
      if (rows.purchase)
        book(
          purchaseRecords,
          purchaseKey,
          {
            ...rows.purchase,
            vendorId: vendorRow.id,
            purchaserOverrideId: purchaserChoice,
          },
          {
            vendorId: vendorChoice,
            purchaserOverrideId: decided(
              "purchaserId",
              typeof value("purchaserId") === "string",
            ),
          },
        );
      if (rows.expense) {
        const expenseKey = ownKey(c, expenseRecords, "expense");
        const expenseId = book(
          expenseRecords,
          expenseKey,
          {
            name: rows.expense.name,
            cost: rows.expense.costMinor,
            date: rows.expense.date,
            spendingCategoryId:
              typeof value("spendingCategoryId") === "string"
                ? (category?.id ?? null)
                : null,
            economicRole: rows.expense.economicRole,
            costType: rows.expense.costType,
            trade: rows.expense.trade,
            lineKind: rows.expense.lineKind,
            lineBasis: rows.expense.lineBasis,
            bookingTransactionCode: transaction.shortcode,
            purchaseId,
            future: false,
          },
          {
            spendingCategoryId: decided(
              "spendingCategoryId",
              typeof value("spendingCategoryId") === "string",
            ),
            costType: decided(
              "costType",
              value("costType") === "services" || value("costType") === "tools",
            ),
          },
        );
        const beneficiary = value("beneficiaries");
        const shares = Array.isArray(beneficiary) ? beneficiary : [];
        for (const [index, share] of shares.entries()) {
          if (!share || typeof share !== "object" || Array.isArray(share))
            continue;
          const partyId =
            typeof share.partyId === "string"
              ? c.reference("ledgerParty", share.partyId)
              : null;
          if (typeof share.weight === "number") {
            const shareDecision = decided("beneficiaries");
            book(
              attributionRecords,
              `beneficiary:${index}`,
              {
                expenseId,
                role: "beneficiary",
                ledgerPartyId: partyId,
                weight: share.weight,
              },
              {
                expenseId: shareDecision,
                role: shareDecision,
                ledgerPartyId: shareDecision,
                weight: shareDecision,
              },
            );
          }
        }
      }
      book(
        allocationRecords,
        ownKey(c, allocationRecords, "allocation"),
        {
          transactionId: transaction.id,
          purchaseId,
          amountMinor: rows.allocation.amountMinor,
          confirmsMerchant: rows.allocation.confirmsMerchant,
        },
        {
          confirmsMerchant: decided(
            "confirmsMerchant",
            value("confirmsMerchant") !== undefined,
          ),
        },
      );
      // A charge that moved to another Purchase, or no longer needs its lump or
      // a beneficiary share, removes what this scope booked for it before.
      for (const target of purchaseEventTargets)
        for (const key of c.existing(target))
          if (!declared.has(`${target.name}:${key}`))
            c.retire(
              target,
              key,
              target === bookingVendors ? "keep" : "remove",
              { decision: moves },
            );
      for (const occurrence of sources) {
        const factIds = new Set<string>([occurrence.id]);
        if (occurrence.currentObservationId)
          factIds.add(occurrence.currentObservationId);
        for (const factId of factIds)
          c.bind(
            {
              kind: "statementObservation",
              id: factId,
            },
            purchaseId,
            existingTarget || authority ? "decision" : "proven",
          );
      }
      return c.done();
    },
  });

  // One scope kind owns every evidence binding and money record. Payment keys
  // plan bindings; bank and order keys publish the resulting purchase graph.
  return defineReconciler<
    ChargeRoutingInput | PaymentMatchInput | PurchaseProblem
  >({
    scope: purchaseEvent.scope,
    lane: purchaseEvent.lane,
    version: 27,
    causes: {
      "kernel.disagreement": 2,
      "kernel.held-baseline": 3,
      // Retired pre-rename cause of the reviewed-product-identity gap; a
      // revision rechecks the held baselines still carrying it.
      "purchaseEvent.decision": 2,
      "purchaseEvent.order.how-new-source-corresponds-recorded-item-spe": 2,
      "purchaseEvent.order.reviewed-product-identity-accepted-item": 2,
      "purchaseEvent.order.which-recorded-item-order-line": 2,
    },
    discover: discoverPurchaseProblems,
    dependents: purchaseEventDependents,
    drift: {
      ...purchaseEvent.drift,
      // A charge's reviewed first booking, from an empty baseline or a Sweep.
      firstBooking: {
        applies: ({ scope, diff }) =>
          diff.inserts.some(({ target }) => target.entity === "purchase") &&
          diff.inserts.some(
            ({ target, values }) =>
              target.name === "FinancialTransactionAllocation" &&
              values.transactionId === scope.key,
          ),
        authority: ({ key }) => ({
          subject: `purchaseEvent:${key}`,
          field: "book",
        }),
        // Book supplies decision authority to the exact statement bindings
        // shown in the preview, which it reviewed as proven.
        replay: (reviewed, accepted) => {
          const bindingKey = ({
            fact,
            eventKey,
          }: (typeof reviewed.bindingsAdd)[number]) =>
            JSON.stringify([fact.kind, fact.id, eventKey]);
          const reviewedProof = new Set(
            reviewed.bindingsAdd
              .filter(
                ({ fact, basis }) =>
                  basis === "proven" && fact.kind === "statementObservation",
              )
              .map(bindingKey),
          );
          return {
            ...accepted,
            diff: {
              ...accepted.diff,
              bindingsAdd: accepted.diff.bindingsAdd.map((binding) =>
                binding.basis === "decision" &&
                reviewedProof.has(bindingKey(binding))
                  ? { ...binding, basis: "proven" as const }
                  : binding,
              ),
            },
          };
        },
      },
      keyedMatch: keyedChargeSettlement,
      provesInsert: provenOrderSettlement,
      // A charge with no records at cutover books its first Purchase on
      // Cubby's check only when the booking settles the posted charge exactly.
      conservesFirstAllocation: conservedChargeFirstAllocation,
      async provesCorrections(tx, corrections) {
        if (corrections.some(({ fact }) => fact.kind !== orderEvidence.kind))
          return false;
        const dependencies = await orderProofDependencies(
          repositoryQueries(tx),
          corrections,
        );
        return corrections.every(
          ({ fact }) => dependencies.get(fact.id)?.length === 0,
        );
      },
    },
    after: [...purchaseEvent.after],
    // Payment decisions resolve saved Purchase references inside the fence.
    identityKinds: ["purchase"],
    reads: [...purchaseEvent.reads, ...paymentMatching.reads],
    writes: [...purchaseEvent.writes],
    asks: purchaseEvent.asks,
    async load(reads, keys) {
      const paymentKeys = keys.filter((key) => key.startsWith("payment:"));
      const bookingKeys = keys.filter(
        (key) => !key.startsWith("payment:") && !isPurchaseProblemScope(key),
      );
      const [payments, bookings, problems] = await Promise.all([
        paymentKeys.length
          ? paymentMatching.load(reads, paymentKeys)
          : new Map<string, PaymentMatchInput>(),
        bookingKeys.length
          ? purchaseEvent.load(reads, bookingKeys)
          : new Map<string, ChargeRoutingInput>(),
        loadPurchaseProblemScopes(reads, keys.filter(isPurchaseProblemScope)),
      ]);
      return new Map<
        string,
        ChargeRoutingInput | PaymentMatchInput | PurchaseProblem
      >([...payments, ...bookings, ...problems]);
    },
    reconcile(input, c) {
      if ("moneyProblem" in input) return declarePurchaseProblem(input, c);
      return "totals" in input
        ? paymentMatching.reconcile(input, c)
        : purchaseEvent.reconcile(input, c);
    },
  });
}
