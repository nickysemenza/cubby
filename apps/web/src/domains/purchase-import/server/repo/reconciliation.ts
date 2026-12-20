import { suggestionStatus } from "@cubby/schemas/ai";
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import { cardLastFoursOn } from "@cubby/schemas/financial-account";
import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
  type ProductId,
  type PurchaseId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  commitAcceptedSourceOrderReconciliationInput,
  commitAcceptedSourceOrderReconciliationOut,
  historicalReconciliationDetails,
  prepareSourceOrderReconciliationInput,
  prepareSourceOrderReconciliationOut,
  proposedImportFix,
  retainedImportWriterInput,
  sourceOrderReconciliationReview,
  storedImportFix,
  type CommitAcceptedSourceOrderReconciliationInput,
  type ExtractedOrderCandidate,
  type ExtractedPurchaseLine,
  type PrepareSourceOrderReconciliationInput,
  type PrepareSourceOrderReconciliationOut,
  type ProposedImportFix,
  type ReviewImportEvidenceInput,
  type SourceOrderReconciliationResolution,
} from "@cubby/schemas/purchase-import";
import {
  cents,
  minorToMoney,
  moneyToMinor,
  nullableWholeCentToMinor,
} from "@cubby/schemas/values/money";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { removeExpenseChildren } from "~/domains/expense/server/repo/remove-children";
import { allocationDollars } from "~/domains/financial-transaction/server/repo/allocation-money";
import {
  createPurchaseEventRecord,
  updatePurchaseEventRecords,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  loadExpenseAllocations,
  type ExpenseAllocationRow,
} from "~/domains/household-contribution/server/repo/allocation";
import { convergePhysicalCopyLinksForPurchases } from "~/domains/inventory/server/repo/acquisition-convergence";
import {
  RETAINED_MAIL_PROVIDERS,
  retainedMailJoin,
} from "~/domains/mail/server/repo/retained-mail";
import { requestOrderLineEnrichment } from "~/domains/purchase-import/server/repo/order-line-enrichment";
import { lineProductResolver } from "~/domains/purchase-import/server/repo/writer";
import {
  importedLineMatchesExpense,
  matchCompletePaymentSet,
  sameLineTitle,
  sourceFinancialFacts,
} from "~/domains/purchase-money/server/policy/import-lines";
import { importLineWritePolicy } from "~/domains/purchase-money/server/policy/import-plan";
import {
  orderEventKey as policyOrderEventKey,
  orderSourceHeadField,
  reviewedOrderHead,
} from "~/domains/purchase-money/server/policy/payment-keys";
import { reviewedAttributionPrefix } from "~/domains/purchase-money/server/policy/replacement-attributions";
import {
  acceptedOrderLinesSql,
  acceptedOrders,
  acceptedOrdersBoundTo,
  acceptedOrdersForEmailSql,
} from "~/domains/purchase-money/server/repo/accepted-order-read";
import {
  appendOrderEvidence,
  appendOrderPayments,
  orderEventKey,
} from "~/domains/purchase-money/server/repo/order-evidence";
import {
  findVendorOrderOwner,
  vendorOrderOwners,
} from "~/domains/purchase-money/server/repo/order-identity";
import { assertCurrentOrderReferences } from "~/domains/purchase-money/server/repo/order-reference-decisions";
import { reconcilePurchaseOrder } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import {
  isLiveSourceOrder,
  readImportSourceClaimFamily,
  readOwnedSourceOrder,
  readSourceFamilyOrder,
  recordRetainedImportAcceptance,
} from "~/domains/purchase-money/server/repo/source-claim-family";
import {
  sourceObservationIdentityMatches,
  sourceObservationIdentitySql,
} from "~/domains/purchase-money/server/repo/source-observation-identity";
import type { LineIdentityDecision } from "~/domains/purchase-money/server/repo/writer-decisions";
import { unpricedForeignExpenseSql } from "~/domains/purchase-money/server/repo/writer-policy";
import {
  purchaseEvidenceAuthority,
  workAcceptedOrderOwnersFor,
  workPurchaseOwners,
} from "~/domains/purchase/server/repo/work-owners";
import { answerImportReview } from "~/domains/run/server/repo/import-review-gaps";
import {
  importReviewColumns,
  importReviewGap,
  importReviewHistory as runFinding,
  importReviewStatus,
  openImportReviewSql,
} from "~/domains/run/server/repo/import-review-read";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer } from "~/server/db/helpers/related";
import { requested } from "~/server/db/helpers/requested";
import { acquireMoneyLock, withMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  email,
  expense,
  expenseAttribution,
  financialTransaction,
  financialTransactionAllocation,
  importSourceClaim,
  importSourceOrder,
  importSourceProduct,
  ledgerParty,
  ledgerSourceClaim,
  ledgerTransfer,
  orderMail,
  product,
  purchase,
  sourceOrderObservation,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { decision } from "~/server/db/tables/field-provenance";
import { AppError, createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { cascadeRemoval } from "~/server/generic/removal/repo/core";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  canonicalJson,
  jsonSnapshot,
  sha256CanonicalJson,
} from "~/server/lib/canonical-json";

import {
  assertAllocationInvariance,
  redistributeBoundReplacementAttributions,
} from "./aggregate-replacement";
import {
  lockHistoricalSettlement,
  publishHistoricalDiscrepancy,
  refreshPurchaseReviews,
} from "./reconciliation-historical-publication";
import {
  acceptedSiblingConflicts,
  freezePreparedNewProductLine,
  readAcceptedPreparation,
  reviewPreparedNewProducts,
  sourceItemConflicts,
} from "./reconciliation-new-product";
import {
  promoteHistoricalAcceptedObservation,
  reconciliationFingerprint,
  recordReviewedSourceMetadata,
} from "./reconciliation-observations";
import { recordReviewedOriginal } from "./reconciliation-original-review";
import {
  originalExpenseQuantity,
  planReconciliationLine,
  planReconciliationRemovals,
  planSourceOrderReconciliation,
} from "./reconciliation-plan";
import {
  historicalDiscrepancyFingerprint,
  loadSourceReconciliationState,
  lockFindingSettlement,
  sourceReconciliationStateFingerprint,
  type ReconciliationFix,
  type ReconciliationState,
} from "./reconciliation-state";

type AcceptedResolution =
  CommitAcceptedSourceOrderReconciliationInput["resolution"];

const acceptedProductReceipt = z.object({
  acceptedSourceProduct: z.object({
    to: z.object({
      sourceOrderId: z.uuid(),
      lineIndex: z.number().int().nonnegative(),
      productId: z.uuid(),
    }),
  }),
});

type OriginalReview = {
  associationId: string;
  preparation: NonNullable<
    CommitAcceptedSourceOrderReconciliationInput["reviewedPreparation"]
  >;
  observationId: string;
  previousObservationId: string | null;
  previousChecksum: string;
};

const originalReviewReceipt = z.object({
  reviewedOriginalPreparation: z.object({
    to: commitAcceptedSourceOrderReconciliationInput.shape.reviewedPreparation
      .unwrap()
      .extend({
        sourceOrderId: z.uuid(),
        acceptedObservationId: z.uuid(),
      }),
  }),
});

class ItemCorrespondenceMismatch extends Error {}

// ---------------------------------------------------------------------------
// Shared reconciliation helpers
// ---------------------------------------------------------------------------

type ReconciliationDecisionInput =
  | {
      channel: "assignment";
      kind: "set" | "none";
      subject: string;
      field: string;
      value: unknown;
    }
  | {
      channel: "identity";
      kind: "same";
      subject: string;
      field: string;
    }
  | {
      channel: "rejection";
      kind: "reject";
      subject: string;
    };

async function insertReconciliationDecisions(
  db: Database,
  actor: ActorContext,
  entries: readonly ReconciliationDecisionInput[],
) {
  if (entries.length === 0) return [];
  const actorKind =
    actor.channel === "system"
      ? ("system" as const)
      : actor.agentId
        ? ("agent" as const)
        : ("member" as const);
  const actorId = actor.agentId ?? actor.userId;
  const inserted = await repositoryQueries(db)
    .insert(decision)
    .values(
      entries.map((entry) => {
        if (entry.channel === "identity") {
          const subject =
            entry.subject <= entry.field ? entry.subject : entry.field;
          const other =
            entry.subject <= entry.field ? entry.field : entry.subject;
          return {
            channel: "identity" as const,
            kind: "same" as const,
            subject,
            slot: other,
            field: null,
            other,
            value: null,
            actorKind,
            actorId,
          };
        }
        if (entry.channel === "rejection") {
          return {
            channel: "rejection" as const,
            kind: "reject" as const,
            subject: entry.subject,
            slot: "",
            field: null,
            other: null,
            value: null,
            actorKind,
            actorId,
          };
        }
        return {
          channel: "assignment" as const,
          kind: entry.kind,
          subject: entry.subject,
          slot: entry.field,
          field: entry.field,
          other: null,
          value: entry.kind === "none" ? null : jsonSnapshot.parse(entry.value),
          actorKind,
          actorId,
        };
      }),
    )
    .returning({ id: decision.id, field: decision.field });
  // Expense rows and their replay instructions must commit together. A later
  // choice can win a slot even when the insert and money checks both succeed.
  const links = inserted.filter(
    ({ field }) =>
      field?.startsWith("line-record:") ||
      field?.startsWith("record:ExpenseAttribution:review:"),
  );
  const ids = links.map((d) => d.id);
  if (ids.length) await assertCurrentOrderReferences(db, ids);
  return ids;
}

/** Shared identity decision factory for reviewed new-product promotions. */
const newProductIdentity = (
  distinctFrom: LineIdentityDecision["distinctFrom"],
): LineIdentityDecision => ({
  productId: null,
  promote: true,
  variantDoubt: false,
  unresolvedReason: null,
  probability: 1,
  lineKind: "principal",
  kitKind: "single",
  reversalKind: null,
  distinctFrom,
});

/** Resolve reviewed existing and new Products under the vendor identity guard. */
async function resolveReviewedLineProducts(
  tx: DrizzleTransaction,
  vendorId: VendorId,
  entries: readonly {
    lineIndex: number;
    line: ExtractedPurchaseLine;
    productId: string | null;
    newProduct?: {
      distinctFrom?: LineIdentityDecision["distinctFrom"];
    };
  }[],
  actor: ActorContext,
  options: { requireCreated?: boolean } = {},
) {
  const resolver = lineProductResolver(
    tx,
    vendorId,
    entries.flatMap(({ line, newProduct }) =>
      newProduct ? [{ line, decision: newProductIdentity([]) }] : [],
    ),
    { actor },
  );
  const resolved = new Map<number, ProductId | null>();
  for (const entry of entries) {
    if (entry.newProduct) {
      const distinctFrom = [];
      for (const distinct of entry.newProduct.distinctFrom ?? [])
        distinctFrom.push({
          ...distinct,
          productId: await resolveOrThrow(tx, "product", distinct.productId),
        });
      const id = await resolver.resolve(
        entry.line,
        newProductIdentity(distinctFrom),
      );
      if (options.requireCreated && !id)
        throw new Error("The reviewed new Product was not created");
      resolved.set(entry.lineIndex, id);
    } else {
      resolved.set(
        entry.lineIndex,
        entry.productId
          ? await resolveOrThrow(tx, "product", entry.productId)
          : null,
      );
    }
  }
  await resolver.flush();
  return resolved;
}

/** Confirm an accepted order observation still binds to the expected Purchase. */
async function assertBoundPurchaseIdentity(
  q: ReturnType<typeof repositoryQueries>,
  observationId: string,
  expectedPurchaseId: PurchaseId,
  message: string,
) {
  const [bound] = await q
    .select({ purchaseId: acceptedOrders.purchaseId })
    .from(acceptedOrders)
    .where(eq(acceptedOrders.id, observationId));
  if (bound?.purchaseId !== expectedPurchaseId) throw new Error(message);
}

/** Shared item-line correspondence check between an Expense and an extracted line. */
function expenseMatchesImportedLine(
  row: Pick<
    typeof expense.$inferSelect,
    | "name"
    | "cost"
    | "lineKind"
    | "productQuantity"
    | "lineBasis"
    | "economicRole"
  >,
  line: ExtractedPurchaseLine,
  currency: "USD" | "unknown",
  requireItemBasis = true,
) {
  return (
    row.economicRole === "vendor" &&
    (!requireItemBasis || row.lineBasis === "item_line") &&
    importedLineMatchesExpense(
      {
        title: row.name,
        amount: row.cost === null ? null : minorToMoney(row.cost),
        lineKind: row.lineKind,
        productQuantity: row.productQuantity,
      },
      line,
      currency,
    )
  );
}

function purchaseIdentityDecision(
  eventKey: string,
  purchaseId: PurchaseId,
): ReconciliationDecisionInput {
  return {
    channel: "assignment",
    kind: "set",
    subject: eventKey,
    field: "purchaseId",
    value: purchaseId,
  };
}

function partyCentTargets(
  rows: readonly Pick<
    ExpenseAllocationRow,
    "role" | "ledgerPartyId" | "allocationKey" | "cents"
  >[],
) {
  const targets = new Map<
    string,
    Pick<
      ExpenseAllocationRow,
      "role" | "ledgerPartyId" | "allocationKey" | "cents"
    >
  >();
  for (const row of rows) {
    const key = `${row.role}:${row.allocationKey}`;
    targets.set(key, {
      ...row,
      cents: row.cents + (targets.get(key)?.cents ?? 0n),
    });
  }
  return [...targets.values()];
}

// A reviewed money split must name the exact party; never fall back to
// unattributed when a party is missing from the locked state.
function partyShortcode(
  state: Pick<ReconciliationState, "parties">,
  id: string,
) {
  const party = state.parties.find((row) => row.id === id);
  if (!party) throw new Error("A reviewed attribution party is not live.");
  return party.shortcode;
}

// ---------------------------------------------------------------------------
// Finding-backed source order reconciliation
// ---------------------------------------------------------------------------

function matchesRecordedPayments(
  state: ReconciliationState,
  payments: ExtractedOrderCandidate["payments"],
) {
  const matched = matchCompletePaymentSet(
    payments,
    state.transactions.map((transaction) => {
      const account = state.financialAccounts.find(
        (row) => row.id === transaction.accountId,
      );
      const date = transaction.transactionDate ?? transaction.postedDate;
      return {
        id: transaction.id,
        amount: state.allocations.find(
          (row) => row.transactionId === transaction.id,
        )!.amount,
        occurredAt: new Date(`${date}T12:00:00Z`),
        cardLastFours: cardLastFoursOn(account?.cardNumbers ?? [], date),
        storedValue: account?.identity.kind === "stored_value",
      };
    }),
  );
  return matched?.length === state.allocations.length;
}

function computeRecordedBeforeCents(
  state: Pick<
    Awaited<ReturnType<typeof loadSourceReconciliationState>>,
    "expenses" | "unpricedForeignExpenses"
  >,
): number | null {
  const unpricedIds = new Set(
    state.unpricedForeignExpenses.map((row) => row.id),
  );
  return state.expenses.every(
    (row) =>
      row.cost !== null ||
      (unpricedIds.has(row.id) &&
        state.expenses.some(
          (item) => item.lineBasis === "allocation" && item.cost !== null,
        )),
  )
    ? state.expenses.reduce((sum, row) => sum + cents(row.cost ?? 0), 0)
    : null;
}

// The review policy keeps money, settlement and Product admission gates together.
// eslint-disable-next-line complexity
async function reviewResolution(
  tx: DrizzleTransaction,
  state: ReconciliationState,
  fix: ReconciliationFix,
  resolution: SourceOrderReconciliationResolution,
) {
  resolution = await reviewPreparedNewProducts(tx, state, resolution);
  const candidate = fix.proposedExtraction.candidate;
  if (!candidate) throw new Error("Reconciliation needs a readable candidate.");
  if (candidate.currency !== "USD")
    throw new Error(
      "Monetary source reconciliation requires explicit USD currency.",
    );
  if (
    candidate.orderId !== null &&
    state.target.orderId !== null &&
    candidate.orderId !== state.target.orderId
  )
    throw new Error(
      "The proposed order identity differs from the accepted Purchase.",
    );
  const candidateOrderId = candidate.orderId;
  if (
    candidateOrderId !== null &&
    state.target.orderId === null &&
    vendorOrderOwners(
      await findVendorOrderOwner(tx, {
        vendorId: state.target.vendorId,
        orderId: candidateOrderId,
      }),
    ).some((row) => row.id !== state.target.id)
  )
    throw new Error(
      "Another Purchase already owns this vendor order. Review the two Purchases before adopting the order identity.",
    );
  const oldPayments = state.payments.filter(
    (row) => row.sourceClaimId === state.observation.sourceClaimId,
  );
  const paymentFacts = (payments: typeof candidate.payments) =>
    sourceFinancialFacts({ ...candidate, payments }).payments;
  const paymentsChanged =
    JSON.stringify(
      paymentFacts(
        oldPayments.map((row) => ({
          amount: row.amount,
          chargedAt: row.chargedAt?.toISOString(),
          cardLastFour: row.cardLastFour ?? undefined,
          tender: row.tender,
        })),
      ),
    ) !== JSON.stringify(paymentFacts(candidate.payments));
  if (
    paymentsChanged &&
    candidate.payments.length &&
    state.allocations.length
  ) {
    const proposed = candidate.payments
      .map((row) => cents(row.amount))
      .sort((a, b) => a - b);
    const allocated = state.allocations
      .map((row) => cents(row.amount))
      .sort((a, b) => a - b);
    if (JSON.stringify(proposed) !== JSON.stringify(allocated))
      throw new Error(
        "Proposed payments disagree with existing statement allocations; explicitly resolve allocations before preparing this correction.",
      );
    if (!matchesRecordedPayments(state, candidate.payments))
      throw new Error(
        "Proposed payment dates or card numbers disagree with existing statement allocations; resolve allocations explicitly.",
      );
  }
  const bindings = resolution.lines;
  if (
    resolution.kind === "attach_only" &&
    new Set(bindings.map((row) => row.expenseId)).size !== bindings.length
  )
    throw createAppError(
      "PURCHASE_IMPORT_REVIEW_INVALID",
      "Attach-only bindings require a distinct Expense for each proposed line.",
    );
  if (
    bindings.length !== candidate.lines.length ||
    new Set(bindings.map((row) => row.lineIndex)).size !== bindings.length ||
    bindings.some((row) => !candidate.lines[row.lineIndex])
  )
    throw createAppError(
      "PURCHASE_IMPORT_REVIEW_INVALID",
      "Review exactly one binding for each proposed order line.",
    );
  for (const binding of bindings) {
    const line = candidate.lines[binding.lineIndex]!;
    const selected = binding.expenseId
      ? state.expenses.find((row) => row.shortcode === binding.expenseId)
      : null;
    if (binding.expenseId && !selected)
      throw createAppError(
        "PURCHASE_IMPORT_REVIEW_STALE",
        "A reviewed Expense no longer belongs to this Purchase.",
      );
    if (
      binding.productId &&
      (!state.products.some(
        (row) => row.shortcode === binding.productId && !row.deletedAt,
      ) ||
        line.lineKind !== "principal")
    )
      throw createAppError(
        "PURCHASE_IMPORT_REVIEW_INVALID",
        "Review a live Product for a principal line.",
      );
    if (
      resolution.kind === "attach_only" &&
      (!selected ||
        (line.amount === null
          ? selected.cost !== null || selected.lineBasis !== "item_line"
          : selected.cost === null ||
            cents(selected.cost) !== cents(line.amount)) ||
        selected.lineKind !== line.lineKind ||
        (selected.productQuantity !== null &&
          binding.productId !== null &&
          line.quantity !== undefined &&
          selected.productQuantity !== line.quantity) ||
        (selected.productId &&
          state.products.find((row) => row.id === selected.productId)
            ?.shortcode !== binding.productId))
    )
      throw createAppError(
        "PURCHASE_IMPORT_REVIEW_INVALID",
        "Attach-only evidence must preserve each reviewed ledger amount, line kind and Product.",
      );
  }
  const unpricedIds = new Set(
    state.unpricedForeignExpenses.map((row) => row.id),
  );
  const beforeCents = computeRecordedBeforeCents(state);
  let afterCents = beforeCents;
  let attributions: NonNullable<
    ReturnType<typeof redistributeBoundReplacementAttributions>
  > = [];
  const originalAllocations = await loadExpenseAllocations(tx, {
    expenseIds: state.expenses.map((row) => row.id),
    includeFuture: true,
  });
  if (resolution.kind === "replace_lines") {
    if (
      candidate.printedGrandTotal === null ||
      candidate.orderedAt === null ||
      fix.proposedExtraction.status !== "ready"
    )
      throw new Error(
        "Expense corrections require reviewed complete USD order facts.",
      );
    const pricedCents = (row: (typeof candidate.lines)[number]) => {
      if (row.amount === null)
        throw new Error("Expense corrections require every line's price.");
      return cents(row.amount);
    };
    if (
      candidate.lines.reduce((sum, row) => sum + pricedCents(row), 0) !==
      cents(candidate.printedGrandTotal)
    )
      throw new Error(
        "Proposed order lines do not conserve the printed total.",
      );
    const selectedIds = new Set<string>(resolution.expenseIds);
    const selected = state.expenses.filter((row) =>
      selectedIds.has(row.shortcode),
    );
    if (
      selected.length !== selectedIds.size ||
      selectedIds.size !== resolution.expenseIds.length ||
      selected.some(
        (row) =>
          row.economicRole !== "vendor" ||
          (row.cost === null && !unpricedIds.has(row.id)),
      )
    )
      throw createAppError(
        "PURCHASE_IMPORT_REVIEW_INVALID",
        "Review live vendor Expenses with known costs for replacement.",
      );
    if (
      unpricedIds.size &&
      (selected.some((row) => unpricedIds.has(row.id)) ||
        candidate.lines.some(
          (line) =>
            line.lineKind === "principal" &&
            line.amount !== null &&
            line.amount >= 0,
        ))
    ) {
      if (
        state.expenses.some(
          (row) =>
            (unpricedIds.has(row.id) || row.lineBasis === "allocation") &&
            !selectedIds.has(row.shortcode),
        )
      )
        throw createAppError(
          "PURCHASE_IMPORT_REVIEW_INVALID",
          "Review the foreign item roster and its USD aggregate together before pricing items.",
        );
      if (
        bindings.some(
          (binding) =>
            candidate.lines[binding.lineIndex]?.lineKind === "principal" &&
            !selected.some(
              (row) =>
                row.shortcode === binding.expenseId && unpricedIds.has(row.id),
            ),
        )
      )
        throw createAppError(
          "PURCHASE_IMPORT_REVIEW_INVALID",
          "USD itemization must reuse the original principal acquisitions.",
        );
      for (const row of selected.filter((item) => unpricedIds.has(item.id))) {
        const binding = bindings.find(
          (item) => item.expenseId === row.shortcode,
        );
        const line = binding && candidate.lines[binding.lineIndex];
        const quantity =
          row.productQuantity ?? originalExpenseQuantity(state, row.id);
        if (
          !line ||
          !sameLineTitle(line.title, row.name) ||
          line.lineKind !== row.lineKind ||
          (line.quantity !== undefined &&
            quantity !== null &&
            line.quantity !== quantity)
        )
          throw createAppError(
            "PURCHASE_IMPORT_REVIEW_INVALID",
            "USD pricing must preserve each source item's identity and supported quantity.",
          );
      }
    }
    if (
      selected.some((row) => unpricedIds.has(row.id)) &&
      selected
        .filter((row) => unpricedIds.has(row.id))
        .some(
          (row) =>
            bindings.filter((binding) => binding.expenseId === row.shortcode)
              .length !== 1,
        )
    )
      throw createAppError(
        "PURCHASE_IMPORT_REVIEW_INVALID",
        "Reuse each unpriced foreign item exactly once when replacing its USD aggregate.",
      );
    if (
      bindings.some((row) => row.expenseId && !selectedIds.has(row.expenseId))
    )
      throw createAppError(
        "PURCHASE_IMPORT_REVIEW_INVALID",
        "Each reused Expense must be in the reviewed replacement roster.",
      );
    if (selected.length && bindings.some((row) => row.expenseId === null))
      throw createAppError(
        "PURCHASE_IMPORT_REVIEW_INVALID",
        "Choose the original Expense context for each replacement line, including a split line.",
      );
    const selectedInternal = new Set(selected.map((row) => row.id));
    if (
      state.ledgerClaims.some(
        (claim) => claim.expenseId && selectedInternal.has(claim.expenseId),
      )
    )
      throw new Error(
        "Source-claimed Expenses need their existing explicit correction workflow.",
      );
    const selectedTotal = selected.reduce(
      (sum, row) => sum + cents(row.cost ?? 0),
      0,
    );
    const proposedTotal = candidate.lines.reduce(
      (sum, row) => sum + pricedCents(row),
      0,
    );
    if (selectedTotal !== proposedTotal && !resolution.attributionTargets)
      throw createAppError(
        "PURCHASE_IMPORT_REVIEW_INVALID",
        "Changed total requires explicit reviewed beneficiary and funder cent targets.",
      );
    const targets: Pick<
      ExpenseAllocationRow,
      "role" | "ledgerPartyId" | "allocationKey" | "cents"
    >[] = [];
    if (resolution.attributionTargets) {
      const keys = resolution.attributionTargets.map(
        (row) => `${row.role}:${row.partyId ?? "~unattributed"}`,
      );
      if (new Set(keys).size !== keys.length)
        throw createAppError(
          "PURCHASE_IMPORT_REVIEW_INVALID",
          "Attribution cent targets must be unique per party and role.",
        );
      for (const role of ["beneficiary", "funder"] as const)
        if (
          resolution.attributionTargets
            .filter((row) => row.role === role)
            .reduce((sum, row) => sum + cents(row.amount), 0) !== proposedTotal
        )
          throw createAppError(
            "PURCHASE_IMPORT_REVIEW_INVALID",
            "Reviewed attribution cent targets must conserve the proposed total for both roles.",
          );
      for (const target of resolution.attributionTargets) {
        const id = target.partyId
          ? await resolveOrThrow(tx, "ledgerParty", target.partyId)
          : null;
        targets.push({
          role: target.role,
          ledgerPartyId: id,
          allocationKey: target.partyId ?? "~unattributed",
          cents: BigInt(cents(target.amount)),
        });
      }
      if (selectedTotal === proposedTotal) {
        const original = partyCentTargets(
          originalAllocations.filter((row) =>
            selectedInternal.has(row.expenseId),
          ),
        );
        const key = (
          row: Pick<ExpenseAllocationRow, "role" | "ledgerPartyId">,
        ) => `${row.role}:${row.ledgerPartyId ?? "~unattributed"}`;
        const originalCents = new Map(
          original.map((row) => [key(row), row.cents]),
        );
        const targetCents = new Map(
          targets.map((row) => [key(row), row.cents]),
        );
        if (
          [...new Set([...originalCents.keys(), ...targetCents.keys()])].some(
            (party) =>
              (originalCents.get(party) ?? 0n) !==
              (targetCents.get(party) ?? 0n),
          )
        )
          throw createAppError(
            "PURCHASE_IMPORT_REVIEW_INVALID",
            "Same-total replacements must preserve each party's beneficiary and funder cents.",
          );
      }
    }
    const bound = redistributeBoundReplacementAttributions({
      expenses: selected,
      allocations: originalAllocations.filter((row) =>
        selectedInternal.has(row.expenseId),
      ),
      lines: candidate.lines.map((line, lineIndex) => ({
        ...line,
        expenseId:
          bindings.find((row) => row.lineIndex === lineIndex)?.expenseId ??
          null,
      })),
      targets:
        resolution.attributionTargets && selectedTotal !== proposedTotal
          ? targets
          : undefined,
    });
    if (!bound)
      throw createAppError(
        "PURCHASE_IMPORT_REVIEW_INVALID",
        "Bind each replacement line to the original Expense it replaces with that Expense's exact cost; lines shared across differently attributed Expenses have no unambiguous beneficiary and funder.",
      );
    attributions = bound;
    afterCents =
      beforeCents === null ? null : beforeCents - selectedTotal + proposedTotal;
  }
  return sourceOrderReconciliationReview.parse({
    reviewedFingerprint: await sourceReconciliationStateFingerprint(
      state,
      fix,
      resolution,
    ),
    resolution,
    source: fix.source,
    orderKey: fix.orderKey,
    accepted: state.accepted,
    proposed: {
      checksum: fix.source.checksum,
      extraction: fix.proposedExtraction,
    },
    spend: {
      before: beforeCents === null ? null : beforeCents / 100,
      after: afterCents === null ? null : afterCents / 100,
      delta:
        beforeCents === null || afterCents === null
          ? null
          : (afterCents - beforeCents) / 100,
    },
    expenses: state.expenses.map((row) => ({
      id: row.shortcode,
      title: row.name,
      amount: row.cost,
      productId:
        state.products.find((p) => p.id === row.productId)?.shortcode ?? null,
    })),
    payments: state.payments.map((row) => ({
      amount: row.amount,
      chargedAt: row.chargedAt?.toISOString(),
      cardLastFour: row.cardLastFour ?? undefined,
      tender: row.tender,
      description: row.description ?? undefined,
    })),
    classificationChanges:
      resolution.kind === "replace_lines"
        ? state.expenses.flatMap((row) => {
            if (!resolution.expenseIds.some((id) => id === row.shortcode))
              return [];
            const rowBindings = bindings.filter(
              (entry) => entry.expenseId === row.shortcode,
            );
            const hasBinding = rowBindings.length > 0;
            const hasPrincipalBinding = rowBindings.some(
              (entry) =>
                candidate.lines[entry.lineIndex]?.lineKind === "principal",
            );
            const clearsClassification =
              !hasBinding ||
              (row.lineKind === "principal" && !hasPrincipalBinding);
            const lost = [
              clearsClassification && row.projectId && "Project",
              clearsClassification &&
                row.spendingCategoryId &&
                "spending category",
              !hasBinding && row.trade && "trade",
            ].filter(Boolean);
            return lost.length
              ? [`${row.shortcode} will lose its recorded ${lost.join(", ")}.`]
              : [];
          })
        : undefined,
    proposedPayments: candidate.payments,
    allocationTotal:
      state.allocations.reduce((sum, row) => sum + cents(row.amount), 0) / 100,
    allocations: state.allocations.map((row) => ({
      transactionId: state.transactions.find((t) => t.id === row.transactionId)!
        .shortcode,
      amount: row.amount,
      postedDate: state.transactions.find((t) => t.id === row.transactionId)!
        .postedDate,
    })),
    originalAttributions: originalAllocations.map((row) => ({
      expenseId: row.expenseShortcode,
      role: row.role,
      partyId:
        state.parties.find((p) => p.id === row.ledgerPartyId)?.shortcode ??
        null,
      amount: Number(row.cents) / 100,
    })),
    attributions: attributions.map((row) => ({
      lineIndex: row.lineIndex,
      role: row.role,
      partyId: row.partyId ? partyShortcode(state, row.partyId) : null,
      amount: row.amount,
      weight: row.weight,
    })),
  });
}

export function prepareSourceOrderReconciliation(
  db: Database,
  input: Extract<PrepareSourceOrderReconciliationInput, { id: string }>,
  actor: ActorContext,
): Promise<Extract<PrepareSourceOrderReconciliationOut, { id: string }>>;
export function prepareSourceOrderReconciliation(
  db: Database,
  input: Extract<
    PrepareSourceOrderReconciliationInput,
    { sourceOrderId: string }
  >,
  actor: ActorContext,
): Promise<
  Extract<PrepareSourceOrderReconciliationOut, { sourceOrderId: string }>
>;
export function prepareSourceOrderReconciliation(
  db: Database,
  input: PrepareSourceOrderReconciliationInput,
  actor: ActorContext,
): Promise<PrepareSourceOrderReconciliationOut>;
export async function prepareSourceOrderReconciliation(
  db: Database,
  rawInput: PrepareSourceOrderReconciliationInput,
  actor: ActorContext,
) {
  const input = prepareSourceOrderReconciliationInput.parse(rawInput);
  if (actor.runId || actor.agentId?.startsWith("pi:"))
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "Order preview requires a household member.",
    );
  if ("sourceOrderId" in input)
    return prepareAcceptedSourceOrderReconciliation(db, input, actor);
  const prepared = await withTransaction(
    db,
    async (tx) => {
      const loaded = await readHistoricalFinding(
        tx,
        input.id,
        actor,
        input.resolution,
      );
      if (loaded) {
        if (input.resolution.kind !== "replace_lines")
          throw createAppError(
            "PURCHASE_IMPORT_REVIEW_INVALID",
            "Choose the recorded Expenses for the replacement.",
          );
        const review = await reviewResolution(
          tx,
          loaded.state,
          loaded.fix,
          input.resolution,
        );
        return {
          out: prepareSourceOrderReconciliationOut.options[0].parse({
            id: input.id,
            ...review,
          }),
        };
      }
      const [finding] = await tx
        .select(importReviewColumns)
        .from(runFinding)
        .where(eq(runFinding.id, input.id));
      if (!finding || finding.status !== importReviewStatus.enum.open)
        throw createAppError(
          "PURCHASE_IMPORT_REVIEW_STALE",
          "This source finding has already been resolved.",
        );
      const fix = storedImportFix.parse(finding.proposedFix);
      if (
        !fix ||
        fix.kind !== "reconcile_source_order" ||
        finding.entityKind !== "purchase" ||
        finding.entityId !== fix.purchaseId
      )
        throw new Error(
          "This finding has no source-order reconciliation proposal.",
        );
      if (fix.retainedPreparation)
        throw createAppError(
          "PURCHASE_IMPORT_REVIEW_STALE",
          "The retained order review changed. Open the current finding.",
        );
      const [owner] = await tx
        .select({ id: ledgerParty.id })
        .from(ledgerParty)
        .where(
          and(
            eq(ledgerParty.id, finding.ledgerPartyId),
            eq(ledgerParty.userId, actor.userId),
            notDeleted(ledgerParty),
          ),
        );
      if (!owner)
        throw new Error("Import finding owner changed for this member.");
      const state = await loadSourceReconciliationState(
        tx,
        fix,
        owner.id,
        input.resolution,
        undefined,
        actor,
        false,
      );
      const review = await reviewResolution(tx, state, fix, input.resolution);
      return {
        out: prepareSourceOrderReconciliationOut.options[0].parse({
          id: input.id,
          ...review,
        }),
        publication: { prior: finding.proposedFix, fix, review },
      };
    },
    { accessMode: "read only", isolationLevel: "repeatable read" },
  );
  const publication = prepared.publication;
  if (!publication) return prepared.out;
  await withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    await lockFindingSettlement(tx, input.id, actor);
    const [current] = await tx
      .select({
        status: importReviewColumns.status,
        fix: importReviewColumns.proposedFix,
      })
      .from(runFinding)
      .where(eq(runFinding.id, input.id));
    if (
      current?.status !== importReviewStatus.enum.open ||
      canonicalJson(jsonSnapshot.parse(current.fix)) !==
        canonicalJson(jsonSnapshot.parse(publication.prior))
    )
      throw createAppError(
        "PURCHASE_IMPORT_REVIEW_STALE",
        "The source finding changed while preparing the preview.",
      );
    await appendRevisedImportReview(
      tx,
      input.id,
      proposedImportFix.parse({
        ...publication.fix,
        reviewedFingerprint: publication.review.reviewedFingerprint,
        review: publication.review,
      }),
    );
  });
  return prepared.out;
}

const storedImportReviewDecisionValue = z
  .object({
    review: z.record(z.string(), z.unknown()).optional(),
  })
  .loose();

/** Append a revised pending import-review Decision without violating Decision insert-only guards. */
async function appendRevisedImportReview(
  tx: DrizzleTransaction,
  id: string,
  proposedFix: z.infer<typeof proposedImportFix>,
) {
  const slot = `work:import-review:${id}`;
  const pendingStatus = sqlEnumConstant(suggestionStatus, "pending");
  const [latest] = await tx
    .select({
      subject: decision.subject,
      value: decision.value,
      at: decision.at,
    })
    .from(decision)
    .where(
      and(
        eq(decision.slot, slot),
        eq(decision.field, "importReview"),
        eq(decision.channel, "assignment"),
        sql`${decision.value}->>'status' = ${pendingStatus}`,
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id))
    .limit(1);
  if (!latest) return;
  const parsed = storedImportReviewDecisionValue.safeParse(latest.value);
  if (!parsed.success) return;
  const prev = parsed.data;
  const prevReview = prev.review ?? {};
  const nextAt = new Date(Math.max(Date.now(), latest.at.getTime() + 1));
  await tx.insert(decision).values({
    channel: "assignment",
    kind: "set",
    field: "importReview",
    subject: latest.subject,
    slot,
    actorKind: "system",
    actorId: null,
    at: nextAt,
    value: jsonSnapshot.parse({
      ...prev,
      status: suggestionStatus.enum.pending,
      review: {
        ...prevReview,
        proposedFix,
      },
    }),
  });
}

/** Verify directly that a zero-delta line replacement conserves every party's beneficiary and funder cents. */
function assertReviewAllocationInvariance(
  current: z.infer<typeof sourceOrderReconciliationReview>,
) {
  if (
    current.resolution.kind !== "replace_lines" ||
    current.spend.delta !== 0 ||
    current.spend.before === null
  )
    return;
  const replacedIds = new Set<string>(current.resolution.expenseIds);
  const replacedExpenses = current.expenses.filter((row) =>
    replacedIds.has(row.id),
  );
  const replacedTotalCents = BigInt(
    replacedExpenses.reduce((sum, row) => sum + cents(row.amount ?? 0), 0),
  );
  assertAllocationInvariance({
    original: current.originalAttributions
      .filter((row) => replacedIds.has(row.expenseId))
      .map((row) => ({
        role: row.role,
        partyKey: row.partyId ?? "~unattributed",
        cents: BigInt(cents(row.amount)),
      })),
    redistributed: current.attributions.map((row) => ({
      role: row.role,
      partyKey: row.partyId ?? "~unattributed",
      cents: BigInt(cents(row.amount)),
    })),
    expectedTotalCents: replacedTotalCents,
  });
}

/** Replace a single recorded aggregate after the retained order and ledger agree to the cent. */
export async function itemiseRecordedSourceOrder(
  tx: DrizzleTransaction,
  findingId: string,
  fix: ReconciliationFix,
  observation: typeof sourceOrderObservation.$inferSelect,
  ownerId: LedgerPartyId,
): Promise<void> {
  const extraction = fix.proposedExtraction;
  if (
    fix.review ||
    observation.sourceKind !== "mail_message" ||
    !observation.emailId ||
    extraction.status !== "ready"
  )
    return;
  const candidate = extraction.candidate;
  if (
    candidate.currency !== "USD" ||
    !candidate.orderId ||
    !candidate.orderedAt ||
    candidate.printedGrandTotal === null ||
    cents(candidate.printedGrandTotal) <= 0 ||
    !candidate.lines.some((line) => line.lineKind === "principal") ||
    candidate.lines.some((line) => line.amount === null)
  )
    return;
  const total = cents(candidate.printedGrandTotal);
  if (
    candidate.lines.reduce((sum, line) => sum + cents(line.amount!), 0) !==
    total
  )
    return;
  const [original] = await tx
    .select({ id: email.id })
    .from(email)
    .innerJoin(orderMail, retainedMailJoin)
    .where(
      and(
        eq(email.id, observation.emailId),
        inArray(email.provider, [...RETAINED_MAIL_PROVIDERS]),
        eq(email.ledgerPartyId, ownerId),
        eq(email.checksum, observation.checksum),
        eq(orderMail.rawChecksum, observation.checksum),
        eq(orderMail.hasRetainedText, true),
        sql`concat(${email.provider}, ':', ${email.mailboxId}, ':', ${email.messageId}) = ${observation.sourceExternalKey}`,
        isNull(email.contentClearedAt),
        notDeleted(email),
      ),
    )
    .for("share");
  if (!original) return;

  const target = sql`${fix.purchaseId}::uuid`;
  const owners = workAcceptedOrderOwnersFor(sql`SELECT ${target}`);
  const {
    rows: [basis],
  } = await tx.execute<{ eligible: boolean }>(sql`
    WITH ${sql.identifier(owners.name)} AS (${owners.sql})
    SELECT ${purchaseEvidenceAuthority(sql`authority.owners`, sql`${ownerId}::uuid`)}
      AND NOT EXISTS (
        SELECT FROM ${importReviewGap}
        WHERE ${openImportReviewSql(importReviewGap)}
          AND ${importReviewGap.id} <> ${findingId}::uuid
          AND ${importReviewGap.entityId} = ${target}
          AND ${importReviewGap.proposedFix}->>'kind' = 'reconcile_source_order'
      ) AND NOT EXISTS (
        SELECT FROM "SourceOrderObservation" newer
        WHERE newer."ledgerPartyId" = ${ownerId} AND newer."sourceKind" = ${observation.sourceKind}
          AND newer."sourceExternalKey" = ${observation.sourceExternalKey} AND newer."orderKey" = ${observation.orderKey}
          AND (newer."createdAt", newer.id) > (
            SELECT observed."createdAt", observed.id FROM "SourceOrderObservation" observed WHERE observed.id = ${observation.id}
          )
      ) AND NOT EXISTS (
        SELECT FROM ${acceptedOrdersForEmailSql(sql`${observation.emailId}`, sql`${ownerId}`)} accepted
        WHERE accepted.id = ${observation.id}
          AND accepted."boundPurchaseId" <> ${target}
      ) AS eligible
    FROM (SELECT ${workPurchaseOwners(target)} AS owners OFFSET 0) authority
  `);
  if (!basis?.eligible) return;

  const state = await loadSourceReconciliationState(tx, fix, ownerId);
  const [aggregate] = state.expenses;
  if (
    state.family.root.checksum !== observation.checksum ||
    (state.target.orderId !== null &&
      state.target.orderId !== candidate.orderId) ||
    (state.target.statedTotal !== null &&
      cents(state.target.statedTotal) !== total) ||
    state.expenses.length !== 1 ||
    !aggregate ||
    aggregate.lineBasis !== "allocation" ||
    aggregate.economicRole !== "vendor" ||
    aggregate.lineKind !== "principal" ||
    aggregate.cost === null ||
    cents(aggregate.cost) !== total ||
    aggregate.productId ||
    aggregate.future ||
    state.ledgerClaims.length ||
    (state.allocations.length &&
      candidate.payments.length &&
      !matchesRecordedPayments(state, candidate.payments)) ||
    state.transactions.some(
      (row) => row.deletedAt || row.status !== "posted",
    ) ||
    (state.allocations.length &&
      state.allocations.reduce((sum, row) => sum + cents(row.amount), 0) !==
        total)
  )
    return;

  const expenseId = parseShortcodeFor("expense", aggregate.shortcode);
  const resolvedLines = [];
  for (const [lineIndex, line] of candidate.lines.entries()) {
    const boundProductId =
      line.lineKind === "principal"
        ? (observation.productBindings.find((b) => b.lineIndex === lineIndex)
            ?.productId ?? null)
        : null;
    if (boundProductId) {
      const liveProduct = state.products.find(
        (p) => p.id === boundProductId && !p.deletedAt,
      );
      if (!liveProduct) return;
      resolvedLines.push({
        lineIndex,
        expenseId,
        productId: parseShortcodeFor("product", liveProduct.shortcode),
      });
    } else {
      resolvedLines.push({
        lineIndex,
        expenseId,
        productId: null,
      });
    }
  }
  let current: z.infer<typeof sourceOrderReconciliationReview>;
  try {
    current = await reviewResolution(tx, state, fix, {
      kind: "replace_lines",
      expenseIds: [expenseId],
      lines: resolvedLines,
    });
  } catch (error) {
    if (
      error instanceof AppError &&
      error.reason === "PURCHASE_IMPORT_REVIEW_INVALID"
    )
      return;
    throw error;
  }
  if (current.spend.delta !== 0 || current.classificationChanges?.length)
    return;
  assertReviewAllocationInvariance(current);
  const approved = {
    ...fix,
    review: current,
    reviewedFingerprint: current.reviewedFingerprint,
  };
  await applySourceOrderReconciliation(
    tx,
    state,
    approved,
    systemActor(),
    current,
    true,
  );
  await answerImportReview(tx, findingId, {
    verdict: "correct",
    intent: "apply",
    actorUserId: null,
    authority: "automatic",
    status: "applied",
    appliedFix: approved,
  });
}

/** Single atomic commit for source-order reconciliation, verifying allocation invariance directly. */
export async function commitSourceOrderReconciliation(
  tx: DrizzleTransaction,
  fix: Extract<ProposedImportFix, { kind: "reconcile_source_order" }>,
  actor: ActorContext,
  ownerId: LedgerPartyId,
  approval: Pick<
    ReviewImportEvidenceInput,
    "id" | "reviewedFingerprint" | "reviewedReplacement"
  >,
) {
  const retained = fix.retainedPreparation;
  const resolution = approval.reviewedReplacement ?? fix.review?.resolution;
  if (!resolution)
    throw createAppError(
      "PURCHASE_IMPORT_REVIEW_STALE",
      "Submit the replacement lines to apply this reconciliation.",
    );
  const state = await loadSourceReconciliationState(
    tx,
    fix,
    ownerId,
    resolution,
    undefined,
    actor,
  );
  if (fix.review && fix.review.spend.before !== null) {
    const liveBeforeCents = computeRecordedBeforeCents(state);
    if (liveBeforeCents !== cents(fix.review.spend.before))
      throw createAppError(
        "PURCHASE_IMPORT_REVIEW_STALE",
        "The recorded spend changed after review; prepare it again.",
      );
  }
  const current = await reviewResolution(tx, state, fix, resolution);
  assertReviewAllocationInvariance(current);
  const approved = {
    ...fix,
    review: current,
    reviewedFingerprint: current.reviewedFingerprint,
  };
  // Save the applied approval onto the finding for idempotent command replay.
  if (retained || !fix.review)
    await appendRevisedImportReview(tx, approval.id, approved);
  if (fix.retainedPreparation) {
    if (!state.association || current.resolution.kind !== "replace_lines")
      throw new Error(
        "Review the retained original and its replacement lines before approval.",
      );
    state.observation = await recordReviewedOriginal(
      tx,
      state.association,
      state.family,
      fix.retainedPreparation,
      actor,
    );
  }
  await applySourceOrderReconciliation(tx, state, approved, actor, current);
}

// oxlint-disable-next-line complexity -- exact Decisions and money read-back share one atomic publication.
async function applySourceOrderReconciliation(
  tx: DrizzleTransaction,
  state: ReconciliationState,
  fix: ReconciliationFix,
  actor: ActorContext,
  current: z.infer<typeof sourceOrderReconciliationReview>,
  automaticItemisation = false,
) {
  const prior = state.observation;
  const target = state.target;
  const database = databaseForTransaction(tx);
  const scopeKey = `purchase:${target.id}`;
  const scope = { kind: "purchaseEvent", key: scopeKey };
  const plan = planSourceOrderReconciliation(state, fix, current.resolution);
  const resolvedProducts = await resolveReviewedLineProducts(
    tx,
    target.vendorId,
    plan.lines.map(({ binding, line }) => ({
      lineIndex: binding.lineIndex,
      line,
      productId: binding.productId,
      newProduct: binding.newProduct,
    })),
    actor,
  );
  // The locked review already proves these immutable source bytes. Product
  // and line choices are Decisions, not another source capture.
  const head = prior;
  await appendOrderPayments(database, [head]);
  const key = orderEventKey(head);
  const priorChoices = await tx
    .selectDistinctOn([decision.field])
    .from(decision)
    .where(
      and(
        eq(decision.channel, "assignment"),
        inArray(decision.subject, [
          `purchaseEvent:${key}`,
          `purchaseEvent:${orderEventKey(prior)}`,
          `purchaseEvent:${scope.key}`,
        ]),
      ),
    )
    .orderBy(decision.field, desc(decision.at), desc(decision.id));
  const decisions: ReconciliationDecisionInput[] = [
    purchaseIdentityDecision(key, target.id),
  ];
  if (
    state.association?.acceptedObservationId &&
    state.association.acceptedObservationId !== head.id
  ) {
    const field = orderSourceHeadField(head);
    const previous = priorChoices.find((row) => row.field === field);
    const retainedHead = reviewedOrderHead.safeParse(
      previous?.kind === "set" ? previous.value : null,
    );
    decisions.push({
      channel: "assignment",
      kind: "set",
      subject: key,
      field,
      value: {
        observationId: head.id,
        supersedes: [
          ...new Set([
            ...(retainedHead.success ? retainedHead.data.supersedes : []),
            state.association.acceptedObservationId,
          ]),
        ],
      },
    });
  }
  // Preserve unchanged bank allocations and their payment facts even when cost changes.
  for (const allocation of state.allocations)
    decisions.push({
      channel: "identity",
      kind: "same",
      subject: key,
      field: `financialTransaction:${allocation.transactionId}`,
    });
  const assign = (subject: string, field: string, value: unknown) =>
    decisions.push({
      channel: "assignment",
      kind: value === null ? "none" : "set",
      subject,
      field,
      value: jsonSnapshot.parse(value),
    });
  const reject = (entity: string, id: string) =>
    decisions.push({
      channel: "rejection",
      kind: "reject",
      subject: `${entity}:${id}`,
    });
  const lineExpenses = new Map<number, string>();
  const reused = new Set<typeof expense.$inferSelect.id>();
  const valuesFor = (
    fields: NonNullable<ReturnType<typeof planReconciliationLine>["fields"]>,
  ) => {
    if (!("cost" in fields)) return fields;
    const cost = fields.cost;
    if (cost !== null && typeof cost !== "number")
      throw new Error("The reviewed Expense cost is invalid");
    return {
      ...fields,
      cost: nullableWholeCentToMinor(cost)?.toString() ?? null,
    };
  };
  const preferredReuseLine = new Map<string, number>();
  for (const entry of plan.lines) {
    if (!entry.existing) continue;
    const prev = preferredReuseLine.get(entry.existing.id);
    if (
      prev === undefined ||
      (entry.line.lineKind === "principal" &&
        plan.lines.find((item) => item.binding.lineIndex === prev)?.line
          .lineKind !== "principal")
    ) {
      preferredReuseLine.set(entry.existing.id, entry.binding.lineIndex);
    }
  }
  const orderedLines = [...plan.lines].sort((a, b) => {
    const aPreferred =
      a.existing &&
      preferredReuseLine.get(a.existing.id) === a.binding.lineIndex
        ? 0
        : 1;
    const bPreferred =
      b.existing &&
      preferredReuseLine.get(b.existing.id) === b.binding.lineIndex
        ? 0
        : 1;
    return aPreferred - bPreferred || a.binding.lineIndex - b.binding.lineIndex;
  });
  const directExpenseUpdates: Array<{
    id: string;
    values: Partial<typeof expense.$inferInsert>;
  }> = [];
  const directExpenseCreates: Array<{
    lineIndex: number;
    stableLine: string;
    values: Omit<typeof expense.$inferInsert, "id" | "shortcode">;
    allocations: Array<{
      role: (typeof expenseAttribution.$inferInsert)["role"];
      ledgerPartyId: (typeof expenseAttribution.$inferInsert)["ledgerPartyId"];
      weight: (typeof expenseAttribution.$inferInsert)["weight"];
    }>;
  }> = [];
  const directAttributionReplaces: Array<{
    lineIndex: number;
    expenseId: typeof expense.$inferSelect.id;
    allocations: Array<{
      role: (typeof expenseAttribution.$inferInsert)["role"];
      ledgerPartyId: (typeof expenseAttribution.$inferInsert)["ledgerPartyId"];
      weight: (typeof expenseAttribution.$inferInsert)["weight"];
    }>;
  }> = [];
  const toExpenseColumns = (
    fields: NonNullable<ReturnType<typeof planReconciliationLine>["fields"]>,
  ): Partial<typeof expense.$inferInsert> => {
    const out: Record<string, unknown> = { ...fields };
    if ("cost" in fields) {
      const cost = fields.cost;
      if (cost !== null && typeof cost !== "number")
        throw new Error("The reviewed Expense cost is invalid");
      out.cost = nullableWholeCentToMinor(cost);
    }
    // SAFETY: `fields` comes from `planReconciliationLine` with Expense column names and `cost` converted to `bigint | null`.
    return out;
  };
  for (const entry of orderedLines) {
    const action = planReconciliationLine(
      state,
      plan,
      entry,
      resolvedProducts.get(entry.binding.lineIndex) ?? null,
      reused,
      current,
    );
    const binding = head.productBindings.find(
      (row) => row.lineIndex === entry.binding.lineIndex,
    );
    const stableLine = binding?.stableLineId ?? String(entry.binding.lineIndex);
    const existing =
      action.kind === "attach" || action.reuse ? entry.existing : undefined;
    if (existing) {
      reused.add(existing.id);
      lineExpenses.set(entry.binding.lineIndex, existing.id);
      assign(`purchaseEvent:${key}`, `line-record:${stableLine}`, existing.id);
    }
    const naturalKey = `line:${stableLine}`;
    const productId = resolvedProducts.get(entry.binding.lineIndex) ?? null;
    assign(
      `purchaseEvent:${key}`,
      `line:${stableLine}`,
      productId ? { kind: "existing", productId } : { kind: "expense_only" },
    );
    if (action.fields) {
      const fields = valuesFor(action.fields);
      const typedFields = toExpenseColumns(action.fields);
      if (existing) {
        for (const [field, value] of Object.entries(fields))
          assign(`expense:${existing.id}`, field, value);
        directExpenseUpdates.push({ id: existing.id, values: typedFields });
      } else {
        assign(`purchaseEvent:${scope.key}`, `record:Expense:${naturalKey}`, {
          table: "Expense",
          naturalKey,
          values: fields,
        });
        // SAFETY: `planReconciliationLine` guarantees all required Expense insert columns for newly created lines.
        directExpenseCreates.push({
          lineIndex: entry.binding.lineIndex,
          stableLine,
          values: {
            purchaseId: target.id,
            ...typedFields,
          } as Omit<typeof expense.$inferInsert, "id" | "shortcode">,
          allocations: action.kind === "replace" ? action.allocations : [],
        });
      }
    }
    if (action.kind === "replace") {
      for (const priorShare of state.attributions.filter(
        (row) => row.expenseId === existing?.id,
      ))
        reject("ExpenseAttribution", priorShare.id);
      if (existing) {
        directAttributionReplaces.push({
          lineIndex: entry.binding.lineIndex,
          expenseId: existing.id,
          allocations: action.allocations,
        });
      }
    }
  }
  const removedExpenseIds = planReconciliationRemovals(plan, reused);
  for (const id of removedExpenseIds) reject("expense", id);
  const headerPatch: Partial<typeof purchase.$inferInsert> = {};
  if (plan.header.statedTotal) {
    assign(
      `purchase:${target.id}`,
      "statedTotal",
      plan.header.statedTotal.value?.toString() ?? null,
    );
    headerPatch.statedTotal = plan.header.statedTotal.value;
  }
  if (plan.header.orderId !== null) {
    assign(`purchase:${target.id}`, "orderId", plan.header.orderId);
    headerPatch.orderId = plan.header.orderId;
  }
  await insertReconciliationDecisions(database, actor, decisions);
  if (directExpenseUpdates.length > 0) {
    await updatePurchaseEventRecords(
      database,
      "expense",
      directExpenseUpdates,
      actor,
    );
  }
  const createdLineRecordDecisions: ReconciliationDecisionInput[] = [];
  for (const createItem of directExpenseCreates) {
    const createdExpense = await createPurchaseEventRecord(
      database,
      "expense",
      createItem.values,
      actor,
    );
    lineExpenses.set(createItem.lineIndex, createdExpense.id);
    createdLineRecordDecisions.push({
      channel: "assignment",
      kind: "set",
      subject: `purchaseEvent:${key}`,
      field: `line-record:${createItem.stableLine}`,
      value: jsonSnapshot.parse(createdExpense.id),
    });
    if (createItem.allocations.length > 0) {
      directAttributionReplaces.push({
        lineIndex: createItem.lineIndex,
        expenseId: createdExpense.id,
        allocations: createItem.allocations,
      });
    }
  }
  // Record shares only after inserts have returned their permanent Expense ids.
  for (const {
    expenseId,
    lineIndex,
    allocations,
  } of directAttributionReplaces) {
    if (reused.has(expenseId)) {
      const now = new Date();
      await tx
        .update(expenseAttribution)
        .set({ deletedAt: now, updatedAt: now })
        .where(
          and(
            eq(expenseAttribution.expenseId, expenseId),
            notDeleted(expenseAttribution),
          ),
        );
    }
    if (!allocations.length) continue;
    const rows = allocations.map((allocation) => ({
      expenseId,
      ...allocation,
    }));
    await tx.insert(expenseAttribution).values(rows);
    for (const values of rows) {
      const naturalKey = `${reviewedAttributionPrefix(head.id)}${lineIndex}:${values.role}:${values.ledgerPartyId ?? "unattributed"}`;
      createdLineRecordDecisions.push({
        channel: "assignment",
        kind: "set",
        subject: `purchaseEvent:${scope.key}`,
        field: `record:ExpenseAttribution:${naturalKey}`,
        value: { table: "ExpenseAttribution", naturalKey, values },
      });
    }
  }
  await insertReconciliationDecisions(
    database,
    actor,
    createdLineRecordDecisions,
  );
  if (removedExpenseIds.length > 0) {
    const removalNow = new Date();
    const parsedRemoved = removedExpenseIds.map((id) =>
      parseEntityId("expense", id),
    );
    await tx
      .update(expense)
      .set({ deletedAt: removalNow, updatedAt: removalNow })
      .where(inArray(expense.id, parsedRemoved));
    await removeExpenseChildren(tx, parsedRemoved);
    await cascadeRemoval(tx, {
      entity: "expense",
      ids: parsedRemoved,
      audit: { actor },
    });
  }
  if (Object.keys(headerPatch).length > 0) {
    await updatePurchaseEventRecords(
      database,
      "purchase",
      [{ id: target.id, values: headerPatch }],
      actor,
    );
  }
  const outcomes = await settleOrderEvidence(database, [head], { actor });
  const failed = outcomes.find(
    (row) => row.status === "failed" || row.status === "conflict",
  );
  if (failed)
    throw new Error(
      failed.error ?? "The reviewed source correction did not reconcile",
    );
  const checkedIds = [
    ...new Set([
      ...state.expenses.map((row) => row.id),
      ...lineExpenses.values(),
    ]),
  ];
  const after = await tx
    .select({ cost: expense.cost, lineBasis: expense.lineBasis })
    .from(expense)
    .where(
      and(
        automaticItemisation
          ? eq(expense.purchaseId, target.id)
          : inArray(
              expense.id,
              checkedIds.map((id) => parseEntityId("expense", id)),
            ),
        notDeleted(expense),
      ),
    );
  const afterTotal = after.some((row) => row.cost === null)
    ? null
    : after.reduce((sum, row) => sum + (row.cost ?? 0n), 0n);
  if (afterTotal !== nullableWholeCentToMinor(current.spend.after))
    throw new Error(
      "The reviewed source correction did not preserve its exact spending result",
    );
  if (automaticItemisation) {
    const [header] = await tx
      .select({ total: purchase.statedTotal })
      .from(purchase)
      .where(eq(purchase.id, target.id));
    if (
      header?.total !== plan.header.statedTotal?.value ||
      after.length !== plan.lines.length ||
      after.some((row) => row.lineBasis !== "item_line")
    )
      throw new Error(
        "Automatic itemisation must publish the reviewed item lines and stated total",
      );
  }
  await assertBoundPurchaseIdentity(
    repositoryQueries(database),
    head.id,
    target.id,
    "The reviewed source correction did not retain its Purchase identity",
  );
  if (plan.resolution.kind === "replace_lines") {
    const actual = await loadExpenseAllocations(tx, {
      expenseIds: [...lineExpenses.values()].map((id) =>
        parseEntityId("expense", id),
      ),
      includeFuture: true,
    });
    const expectedCents = new Map<string, bigint>();
    for (const share of current.attributions) {
      const expenseId = lineExpenses.get(share.lineIndex);
      if (!expenseId)
        throw new Error("The reviewed attribution line is missing");
      const partyId = share.partyId
        ? state.parties.find((row) => row.shortcode === share.partyId)?.id
        : null;
      if (share.partyId && !partyId)
        throw new Error("The reviewed attribution party is missing");
      const shareKey = `${expenseId}:${share.role}:${partyId ?? "unattributed"}`;
      expectedCents.set(
        shareKey,
        (expectedCents.get(shareKey) ?? 0n) + moneyToMinor(share.amount),
      );
    }
    const actualCents = new Map(
      actual.map((row) => [
        `${row.expenseId}:${row.role}:${row.ledgerPartyId ?? "unattributed"}`,
        row.cents,
      ]),
    );
    if (
      [...new Set([...expectedCents.keys(), ...actualCents.keys()])].some(
        (shareKey) =>
          (expectedCents.get(shareKey) ?? 0n) !==
          (actualCents.get(shareKey) ?? 0n),
      )
    )
      throw new Error(
        "The source correction did not preserve its reviewed beneficiary and funder cents",
      );
  }
  const afterAllocations = await tx
    .select()
    .from(financialTransactionAllocation)
    .where(
      and(
        eq(financialTransactionAllocation.purchaseId, target.id),
        notDeleted(financialTransactionAllocation),
      ),
    )
    .orderBy(financialTransactionAllocation.id);
  if (
    (await reconciliationFingerprint(
      afterAllocations.map(allocationDollars),
    )) !== (await reconciliationFingerprint(state.allocations))
  )
    throw new Error(
      "The reviewed source correction changed an accepted bank allocation",
    );
  await recordReviewedSourceMetadata(
    tx,
    state,
    fix,
    plan,
    head,
    lineExpenses,
    actor,
    current,
  );
  if (!target.vendorId)
    throw new Error("The accepted source Vendor is missing");
  await recordRetainedImportAcceptance(tx, {
    ledgerPartyId: state.family.root.ledgerPartyId,
    kind: fix.source.kind,
    externalKey: fix.source.externalKey,
    checksum: head.checksum,
    orderKey: fix.orderKey,
    vendorId: target.vendorId,
    purchaseId: target.id,
    observationId: head.id,
    runId: prior.runId,
  });
  await convergePhysicalCopyLinksForPurchases(tx, [state.target.id], actor);
}

async function readHistoricalFinding(
  tx: DrizzleTransaction,
  id: string,
  actor: ActorContext,
  resolution?: SourceOrderReconciliationResolution,
  includeHeld = false,
) {
  const [finding] = await tx
    .select(importReviewColumns)
    .from(runFinding)
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, runFinding.ledgerPartyId),
        eq(ledgerParty.userId, actor.userId),
        notDeleted(ledgerParty),
      ),
    )
    .where(eq(runFinding.id, id));
  if (!finding) return null;
  const fix = storedImportFix.parse(finding.proposedFix);
  if (
    !fix ||
    fix.kind !== "reconcile_source_order" ||
    (!fix.retainedPreparation && !includeHeld)
  )
    return null;
  if (
    finding.status !== "open" ||
    finding.entityKind !== "purchase" ||
    finding.entityId !== fix.purchaseId
  )
    throw createAppError(
      "PURCHASE_IMPORT_REVIEW_STALE",
      "This retained order review is unavailable.",
    );
  const state = await loadSourceReconciliationState(
    tx,
    fix,
    parseEntityId("ledgerParty", finding.ledgerPartyId),
    resolution,
    false,
    actor,
    false,
  );
  const basis = fix.retainedPreparation
    ? await historicalDiscrepancyFingerprint(state)
    : await sourceReconciliationStateFingerprint(state, fix);
  if (
    fix.retainedPreparation &&
    basis !== fix.retainedPreparation.evidenceFingerprint
  )
    throw createAppError(
      "PURCHASE_IMPORT_REVIEW_STALE",
      "Recorded evidence changed. Refresh the retained order review.",
    );
  return { fix, state, basis };
}

export async function readHistoricalReconciliation(
  db: Database,
  id: string,
  actor: ActorContext,
) {
  return withTransaction(
    db,
    async (tx) => {
      const loaded = await readHistoricalFinding(
        tx,
        id,
        actor,
        undefined,
        true,
      );
      if (!loaded)
        throw createAppError(
          "PURCHASE_IMPORT_REVIEW_STALE",
          "This retained order review is unavailable.",
        );
      const { state, basis } = loaded;
      return historicalReconciliationDetails.parse({
        fingerprint: basis,
        lines: state.observation.extraction.candidate?.lines,
        expenses: state.expenses.map((row) => ({
          id: row.shortcode,
          title: row.name,
          amount: row.cost,
          productId:
            state.products.find((p) => p.id === row.productId)?.shortcode ??
            null,
        })),
      });
    },
    { accessMode: "read only", isolationLevel: "repeatable read" },
  );
}

// ---------------------------------------------------------------------------
// Accepted source order Product reconciliation (money-preserving)
// ---------------------------------------------------------------------------

/** Resolve current facts and retained aliases under their actual member and canonical family. */
async function acceptedObservation(
  db: Database,
  id: string,
  actor: ActorContext,
  resolution: AcceptedResolution,
  preparation?: CommitAcceptedSourceOrderReconciliationInput["reviewedPreparation"],
) {
  const q = repositoryQueries(db);
  let promotedObservationId: string | null = null;
  let originalReview: OriginalReview | null = null;
  let canonicalSource: Pick<
    typeof importSourceClaim.$inferSelect,
    "kind" | "externalKey"
  > | null = null;
  const alias = await readOwnedSourceOrder(q, id, actor.userId);
  if (alias) {
    if (!isLiveSourceOrder(alias.association))
      throw new Error(
        "The accepted source's Purchase was deleted; review its evidence",
      );
    const family = await readImportSourceClaimFamily(q, alias.claim);
    if (!family)
      throw new Error("The accepted source canonical family is unavailable");
    canonicalSource = {
      kind: family.root.kind,
      externalKey: family.root.externalKey,
    };
    await readSourceFamilyOrder(q, family, alias.association.orderKey);
    if (preparation) {
      const association = alias.association;
      const review = await withTransaction(db, async (tx) => {
        const owned = await readSourceFamilyOrder(
          tx,
          family,
          association.orderKey,
          "update",
        );
        if (
          !owned ||
          owned.association.id !== association.id ||
          owned.association.purchaseId !== association.purchaseId
        )
          throw new Error(
            "Reviewed source family must still name the same Purchase",
          );
        const observation = await recordReviewedOriginal(
          tx,
          owned.association,
          family,
          preparation,
          actor,
        );
        if (association.acceptedObservationId) {
          const [accepted] = await tx
            .select()
            .from(sourceOrderObservation)
            .where(
              eq(sourceOrderObservation.id, association.acceptedObservationId),
            );
          const receipts = await tx
            .select({ changes: auditLog.changes })
            .from(auditLog)
            .where(
              and(
                eq(auditLog.entityKind, "purchase"),
                eq(auditLog.entityId, association.purchaseId),
              ),
            );
          const sameReview = receipts.some(({ changes }) => {
            const receipt = originalReviewReceipt.safeParse(changes);
            return (
              receipt.success &&
              receipt.data.reviewedOriginalPreparation.to.sourceOrderId ===
                id &&
              receipt.data.reviewedOriginalPreparation.to.run ===
                preparation.run &&
              receipt.data.reviewedOriginalPreparation.to.stableOrderId ===
                preparation.stableOrderId
            );
          });
          if (
            !accepted ||
            !sameReview ||
            (await sha256CanonicalJson(
              jsonSnapshot.parse(accepted.extraction),
            )) !==
              (await sha256CanonicalJson(
                jsonSnapshot.parse(observation.extraction),
              ))
          )
            throw new Error(
              "A known accepted original uses its existing immutable observation",
            );
        }
        return observation;
      });
      promotedObservationId = review.id;
      originalReview = {
        associationId: association.id,
        preparation,
        observationId: review.id,
        previousObservationId: association.acceptedObservationId,
        previousChecksum: association.checksum,
      };
    }
    if (!alias.association.acceptedObservationId && !promotedObservationId) {
      if (!resolution.lines.some((binding) => binding.newProduct)) {
        promotedObservationId = await withTransaction(db, (tx) =>
          promoteHistoricalAcceptedObservation(tx, alias.association.id),
        );
      }
      if (!promotedObservationId)
        throw new Error(
          "The accepted original immutable evidence is unknown; review its original",
        );
    }
  }
  if (preparation && !alias)
    throw new Error(
      "A known accepted original uses its existing immutable observation",
    );
  const observationId =
    promotedObservationId ?? alias?.association.acceptedObservationId ?? id;
  const [owned] = await q
    .select({ observation: sourceOrderObservation })
    .from(sourceOrderObservation)
    .innerJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, sourceOrderObservation.ledgerPartyId),
        eq(ledgerParty.userId, actor.userId),
        notDeleted(ledgerParty),
      ),
    )
    .where(eq(sourceOrderObservation.id, observationId));
  if (!owned) throw new Error("Accepted order not found for this member");
  const fact = owned.observation;
  return {
    fact,
    originalReview,
    canonicalSource: canonicalSource ?? {
      kind: fact.sourceKind,
      externalKey: fact.sourceExternalKey,
    },
  };
}

/** A partial Product choice still validates the complete accepted item roster. */
async function acceptedItemCorrespondence(
  db: Database,
  fact: typeof sourceOrderObservation.$inferSelect,
  target: typeof purchase.$inferSelect,
  expenses: readonly (typeof expense.$inferSelect)[],
  resolution: AcceptedResolution,
) {
  const q = repositoryQueries(db);
  const candidate = fact.extraction.candidate;
  if (!candidate)
    throw new Error("The accepted source has no readable item evidence");
  const foreign =
    candidate.currency !== null &&
    /^[A-Z]{3}$/.test(candidate.currency) &&
    candidate.currency !== "USD";
  if (candidate.currency !== "USD" && !foreign)
    throw new Error("Product association requires explicit source currency");
  const correspondence = await q.execute<{
    lineIndex: number;
    expenseId: string | null;
  }>(sql`
    SELECT "lineIndex","expenseId" FROM ${acceptedOrderLinesSql}
    WHERE "sourceOrderId"=${fact.id}::uuid`);
  const explicitRoster =
    resolution.lines.length === candidate.lines.length &&
    new Set(resolution.lines.map((row) => row.lineIndex)).size ===
      candidate.lines.length &&
    resolution.lines.every((row) => row.expenseId !== null) &&
    new Set(resolution.lines.map((row) => row.expenseId)).size ===
      candidate.lines.length;
  const usedExpenses = new Set<string>();
  for (const row of correspondence.rows) {
    const line = candidate.lines[row.lineIndex];
    const currencyMode = foreign || line?.amount === null ? "unknown" : "USD";
    const matching = line
      ? expenses.filter((item) =>
          expenseMatchesImportedLine(item, line, currencyMode, false),
        )
      : [];
    const requestedBinding = resolution.lines.find(
      (binding) => binding.lineIndex === row.lineIndex,
    );
    const selected = row.expenseId
      ? expenses.find((item) => item.id === row.expenseId)
      : requestedBinding?.expenseId
        ? expenses.find((item) => item.shortcode === requestedBinding.expenseId)
        : matching.length === 1
          ? matching[0]
          : undefined;
    if (
      !line ||
      !selected ||
      usedExpenses.has(selected.id) ||
      !expenseMatchesImportedLine(selected, line, currencyMode)
    )
      throw new ItemCorrespondenceMismatch(
        `Accepted Product review requires an exact current item Expense binding and must preserve its money; title matches: ${line && selected ? sameLineTitle(line.title, selected.name) : false}`,
      );
    // Identical printed lines keep multiplicity. A complete explicit roster
    // identifies each acquisition; partial title matching cannot choose one.
    if (
      matching.length !== 1 &&
      !(explicitRoster && requestedBinding?.expenseId === selected.shortcode)
    )
      throw new Error(
        "The accepted item binding is ambiguous; review the complete item roster",
      );
    row.expenseId = selected.id;
    usedExpenses.add(selected.id);
  }
  if (correspondence.rows.length !== candidate.lines.length)
    throw new Error("The accepted item mapping is missing or ambiguous");
  const [ledgerClaim] = await q
    .select({ id: ledgerSourceClaim.id })
    .from(ledgerSourceClaim)
    .innerJoin(expense, eq(expense.id, ledgerSourceClaim.expenseId))
    .where(eq(expense.purchaseId, target.id))
    .limit(1);
  if (ledgerClaim)
    throw new Error(
      "Accepted Product review cannot replace ledger source claims or ownership",
    );
  if (
    foreign &&
    (candidate.sourceEvent === "refunded" ||
      candidate.sourceEvent === "cancelled" ||
      candidate.lines.some(
        (line) =>
          line.lineKind === "principal" &&
          line.amount !== null &&
          line.amount < 0,
      ))
  )
    throw new Error(
      "Foreign reversals require reviewed accounting reconciliation",
    );
  if (
    new Set(resolution.lines.map((row) => row.lineIndex)).size !==
      resolution.lines.length ||
    new Set(resolution.lines.map((row) => row.expenseId)).size !==
      resolution.lines.length
  )
    throw new Error(
      "Each accepted item must name a distinct source line and Expense",
    );
  return { foreign, correspondence };
}

async function acceptedState(
  db: Database,
  id: string,
  actor: ActorContext,
  resolution: AcceptedResolution,
  preparation?: CommitAcceptedSourceOrderReconciliationInput["reviewedPreparation"],
) {
  const q = repositoryQueries(db);
  const { fact, originalReview, canonicalSource } = await acceptedObservation(
    db,
    id,
    actor,
    resolution,
    preparation,
  );
  const purchaseId = fact.purchaseId;
  if (!purchaseId)
    throw new Error("The order is waiting for its purchase identity");
  const [target] = await q
    .select()
    .from(purchase)
    .where(
      and(
        sourceObservationIdentitySql(
          "purchase",
          sql`${parseEntityId("purchase", purchaseId)}::uuid`,
          purchase.id,
        ),
        notDeleted(purchase),
      ),
    );
  if (!target) throw new Error("The accepted Purchase is not live");
  const scope = policyOrderEventKey(fact);
  const baseline = false;
  const [latestSource] =
    baseline && fact.ledgerPartyId
      ? await q
          .select({ id: sourceOrderObservation.id })
          .from(sourceOrderObservation)
          .where(
            and(
              eq(sourceOrderObservation.sourceKind, fact.sourceKind),
              eq(
                sourceOrderObservation.sourceExternalKey,
                fact.sourceExternalKey,
              ),
              eq(sourceOrderObservation.orderKey, fact.orderKey),
              eq(sourceOrderObservation.ledgerPartyId, fact.ledgerPartyId),
            ),
          )
          .orderBy(
            desc(sourceOrderObservation.createdAt),
            desc(sourceOrderObservation.id),
          )
          .limit(1)
      : [];
  const expenses = await q
    .select()
    .from(expense)
    .where(and(eq(expense.purchaseId, target.id), notDeleted(expense)));
  const { foreign, correspondence } = await acceptedItemCorrespondence(
    db,
    fact,
    target,
    expenses,
    resolution,
  );
  const appliedNewProducts = new Set<number>();
  if (
    !target.vendorId ||
    !(await sourceObservationIdentityMatches(
      q,
      "vendor",
      fact.vendorId,
      target.vendorId,
    ))
  )
    throw new Error(
      "The accepted source and Purchase have different Vendor identities",
    );
  for (const lineBinding of resolution.lines) {
    const line = fact.extraction.candidate?.lines[lineBinding.lineIndex];
    const selected = expenses.find(
      (row) => row.shortcode === lineBinding.expenseId,
    );
    if (
      !line ||
      !selected ||
      !expenseMatchesImportedLine(
        selected,
        line,
        foreign || line.amount === null ? "unknown" : "USD",
      )
    )
      throw new Error(
        "Review the exact accepted item amount, quantity and Expense before linking a Product",
      );
    if (
      (lineBinding.productId || lineBinding.newProduct) &&
      line.lineKind !== "principal"
    )
      throw new Error("Only principal item lines can carry a Product");
    if (lineBinding.productId && lineBinding.newProduct)
      throw new Error("Choose one Product identity");
    if (selected.productId) {
      let requestedId = lineBinding.productId
        ? await resolveOrThrow(db, "product", lineBinding.productId)
        : null;
      if (lineBinding.newProduct) {
        const receipts = await q
          .select({ changes: auditLog.changes })
          .from(auditLog)
          .where(
            and(
              eq(auditLog.entityKind, "expense"),
              eq(auditLog.entityId, selected.id),
            ),
          );
        for (const receipt of receipts) {
          const parsed = acceptedProductReceipt.safeParse(receipt.changes);
          if (!parsed.success) continue;
          const recorded = parsed.data.acceptedSourceProduct.to;
          if (
            recorded.sourceOrderId === id &&
            recorded.lineIndex === lineBinding.lineIndex &&
            (await sourceObservationIdentityMatches(
              q,
              "product",
              recorded.productId,
              selected.productId,
            ))
          ) {
            requestedId = selected.productId;
            appliedNewProducts.add(lineBinding.lineIndex);
            break;
          }
        }
      }
      if (
        !requestedId ||
        !(await sourceObservationIdentityMatches(
          q,
          "product",
          selected.productId,
          requestedId,
        ))
      )
        throw new Error(
          "Accepted Product association must preserve the selected Product bound to this item",
        );
    }
  }
  return {
    fact,
    scope,
    retainedBaseline: baseline && latestSource?.id === fact.id,
    target,
    expenses,
    appliedNewProducts: [...appliedNewProducts],
    correspondence: correspondence.rows,
    originalReview,
    canonicalSource,
    vendorId: target.vendorId,
  };
}

/** Preview and commit carry the same complete, exact item roster without replacing omitted member choices. */
async function completeAcceptedResolution(
  db: Database,
  state: Awaited<ReturnType<typeof acceptedState>>,
  input: AcceptedResolution,
) {
  const q = repositoryQueries(db);
  const ids = [
    ...new Set(
      state.expenses.flatMap((row) => (row.productId ? [row.productId] : [])),
    ),
  ];
  const products = ids.length
    ? await q
        .select({ id: product.id, shortcode: product.shortcode })
        .from(product)
        .where(
          and(
            notDeleted(product),
            requested(
              ids.map((id) => ({ entity: "product" as const, id })),
            ).match({ entity: "product", id: sql`${product.id}` }),
          ),
        )
    : [];
  const codes = new Map(
    products.map((row) => [
      row.id,
      parseShortcodeFor("product", row.shortcode),
    ]),
  );
  const lines = [...input.lines];
  for (const binding of state.correspondence) {
    if (lines.some((line) => line.lineIndex === binding.lineIndex)) continue;
    const selected = state.expenses.find((row) => row.id === binding.expenseId);
    if (!selected)
      throw new Error("Untouched accepted item binding is missing");
    const originalProduct = state.fact.productBindings.find(
      (line) => line.lineIndex === binding.lineIndex,
    )?.productId;
    if (
      (selected.productId && !codes.has(selected.productId)) ||
      (originalProduct &&
        (!selected.productId ||
          !(await sourceObservationIdentityMatches(
            q,
            "product",
            originalProduct,
            selected.productId,
          ))))
    )
      throw new Error(
        "Untouched accepted Product binding changed; review an explicit complete roster",
      );
    lines.push({
      lineIndex: binding.lineIndex,
      expenseId: parseShortcodeFor("expense", selected.shortcode),
      productId: selected.productId
        ? (codes.get(selected.productId) ?? null)
        : null,
    });
  }
  return { resolution: { ...input, lines }, codes };
}

/** Product creation must retain the original preparation and cannot claim an item owned by ledger evidence. */
async function validateAcceptedPreparation(
  db: Database,
  state: Awaited<ReturnType<typeof acceptedState>>,
  resolution: AcceptedResolution,
  selection?: CommitAcceptedSourceOrderReconciliationInput["reviewedPreparation"],
) {
  const prepared = new Map<number, string>();
  const requests = resolution.lines.filter(
    (binding) =>
      binding.newProduct &&
      !state.appliedNewProducts.includes(binding.lineIndex),
  );
  if (!requests.length) return prepared;
  if (!state.fact.ledgerPartyId)
    throw new Error("Accepted preparation ownership is unknown");
  const ownerId = state.fact.ledgerPartyId;
  return withTransaction(db, async (tx) => {
    const retainedSources = await tx
      .select()
      .from(importSourceOrder)
      .where(eq(importSourceOrder.purchaseId, state.target.id));
    const retainedBindings = await tx
      .select({ binding: importSourceProduct })
      .from(importSourceProduct)
      .innerJoin(
        importSourceOrder,
        eq(importSourceOrder.id, importSourceProduct.sourceOrderId),
      )
      .where(eq(importSourceOrder.purchaseId, state.target.id));
    const targetOrders = acceptedOrdersBoundTo((id) => eq(id, state.target.id));
    const sources = await tx
      .select()
      .from(targetOrders)
      .orderBy(desc(targetOrders.createdAt), desc(targetOrders.id));
    const heads = new Map<string, (typeof sources)[number]>();
    const retainedObservationIds = new Set(
      retainedSources.map((source) => source.acceptedObservationId),
    );
    for (const source of sources) {
      if (retainedObservationIds.has(source.id)) continue;
      const key = JSON.stringify([
        source.sourceKind,
        source.sourceExternalKey,
        source.orderKey,
      ]);
      if (!heads.has(key)) heads.set(key, source);
    }
    const siblings = [...heads.values()].filter(
      (source) =>
        source.sourceKind !== state.fact.sourceKind ||
        source.sourceExternalKey !== state.fact.sourceExternalKey ||
        source.orderKey !== state.fact.orderKey,
    );
    const preparations = await readAcceptedPreparation(
      tx,
      state.fact,
      {
        kind: state.fact.sourceKind,
        externalKey: state.fact.sourceExternalKey,
      },
      ownerId,
      state.vendorId,
      selection,
    );
    for (const binding of requests) {
      const line = state.fact.extraction.candidate?.lines[binding.lineIndex];
      const selected = state.expenses.find(
        (row) => row.shortcode === binding.expenseId,
      );
      if (!line || !selected) throw new Error("The accepted item is missing");
      const retainedConflicts = await acceptedSiblingConflicts(
        tx,
        {
          observation: state.fact,
          sourceOrders: retainedSources.filter(isLiveSourceOrder),
          productBindings: retainedBindings.map(({ binding: row }) => row),
        },
        line,
      );
      const conflicts = sourceItemConflicts(
        state.fact.extraction.candidate,
        line,
        siblings.map((source) => ({
          candidate: source.extraction.candidate,
          bindings: source.productBindings.filter(
            (row) => row.productId !== null,
          ),
        })),
      );
      if (
        conflicts.competingBindings ||
        conflicts.contradicting ||
        retainedConflicts.competingBindings ||
        retainedConflicts.contradicting
      )
        throw new Error(
          `New Product review has competing accepted source bindings: ${conflicts.competingBindings + retainedConflicts.competingBindings}; contradicting accepted sources: ${conflicts.contradicting + retainedConflicts.contradicting}`,
        );
      const exact = state.expenses.filter((row) =>
        expenseMatchesImportedLine(
          row,
          line,
          state.fact.extraction.candidate?.currency === "USD" &&
            line.amount !== null
            ? "USD"
            : "unknown",
        ),
      );
      const [claim] = await tx
        .select({ id: ledgerSourceClaim.id })
        .from(ledgerSourceClaim)
        .where(eq(ledgerSourceClaim.expenseId, selected.id))
        .limit(1);
      if (exact.length !== 1 || exact[0]?.id !== selected.id || claim)
        throw new Error(
          "New Product review requires one exact item without competing ledger ownership",
        );
      prepared.set(
        binding.lineIndex,
        await freezePreparedNewProductLine(
          tx,
          line,
          state.vendorId,
          binding,
          preparations,
        ),
      );
    }
    return prepared;
  });
}

/** Preserve the reviewed item identity before a field write can reconcile a merged money scope. */
async function retainAcceptedCorrespondence(
  db: Database,
  state: Awaited<ReturnType<typeof acceptedState>>,
  actor: ActorContext,
) {
  const event = policyOrderEventKey(state.fact);
  const decisions: ReconciliationDecisionInput[] = [
    purchaseIdentityDecision(event, state.target.id),
  ];
  const fields = new Map<string, string>();
  for (const binding of state.correspondence) {
    if (!binding.expenseId)
      throw new Error("The reviewed accepted item identity is missing");
    const line = state.fact.productBindings.find(
      (row) => row.lineIndex === binding.lineIndex,
    );
    const field = `line-record:${line?.stableLineId ?? binding.lineIndex}`;
    fields.set(field, binding.expenseId);
    decisions.push({
      channel: "assignment",
      kind: "set",
      subject: `purchaseEvent:${event}`,
      field,
      value: binding.expenseId,
    });
  }
  const ids = await insertReconciliationDecisions(db, actor, decisions);
  return { event, ids, fields };
}

/** A member review appends binding evidence; it never edits the original source observation. */
async function recordAcceptedProductReview(
  db: Database,
  state: Awaited<ReturnType<typeof acceptedState>>,
  actor: ActorContext,
  retained: Awaited<ReturnType<typeof retainAcceptedCorrespondence>>,
  resolution: AcceptedResolution,
) {
  if (!state.fact.ledgerPartyId)
    throw new Error("The accepted source owner is unknown");
  const q = repositoryQueries(db);
  const [claim] = state.fact.sourceClaimId
    ? await q
        .select({ runId: importSourceClaim.firstRunId })
        .from(importSourceClaim)
        .where(
          and(
            eq(importSourceClaim.id, state.fact.sourceClaimId),
            eq(importSourceClaim.ledgerPartyId, state.fact.ledgerPartyId),
            eq(importSourceClaim.kind, state.fact.sourceKind),
            eq(importSourceClaim.externalKey, state.fact.sourceExternalKey),
          ),
        )
    : [];
  const runId = state.fact.runId ?? claim?.runId;
  if (!runId)
    throw new Error("The accepted source has no retained Run provenance");
  const current = await q
    .select()
    .from(expense)
    .where(and(eq(expense.purchaseId, state.target.id), notDeleted(expense)));
  // A new head cannot acquire payment proof while an independent baseline is held.
  const [head] = state.retainedBaseline
    ? [state.fact]
    : await appendOrderEvidence(db, [
        {
          orderKey: state.fact.orderKey,
          emailId: state.fact.emailId,
          input: retainedImportWriterInput.parse({
            ledgerPartyId: state.fact.ledgerPartyId,
            vendorId: state.fact.vendorId,
            vendorAccountId: state.target.vendorAccountId,
            runId,
            source: {
              kind: state.fact.sourceKind,
              externalKey: state.fact.sourceExternalKey,
              checksum: state.fact.checksum,
            },
            extraction: state.fact.extraction,
            primaryDocumentImageId: state.fact.primaryDocumentImageId,
            screenshotImageId: state.fact.screenshotImageId,
            productResolutions: state.correspondence.flatMap((binding) => {
              const selected = current.find(
                (row) => row.id === binding.expenseId,
              );
              if (!selected)
                throw new Error("The accepted item correspondence changed");
              return selected.productId
                ? [
                    {
                      kind: "existing",
                      lineIndex: binding.lineIndex,
                      productId: selected.productId,
                    },
                  ]
                : [];
            }),
          }),
        },
      ]);
  if (!head) throw new Error("The reviewed accepted source is missing");
  const key = orderEventKey(head);
  const decisions: ReconciliationDecisionInput[] = [
    purchaseIdentityDecision(key, state.target.id),
  ];
  for (const binding of state.correspondence) {
    const line = head.productBindings.find(
      (row) => row.lineIndex === binding.lineIndex,
    );
    const selected = current.find((row) => row.id === binding.expenseId);
    if (!line || !selected)
      throw new Error("The reviewed item correspondence is missing");
    const stableLine = line.stableLineId ?? String(binding.lineIndex);
    const requestedBinding = resolution.lines.find(
      (row) => row.lineIndex === binding.lineIndex,
    );
    if (requestedBinding?.newProduct && !selected.productId)
      throw new Error("The reviewed new Product was not bound");
    // The retained binding already owns this slot unless the new head
    // changes the order scope or stable line key.
    const field = `line-record:${stableLine}`;
    const retainedExpense =
      key === retained.event ? retained.fields.get(field) : undefined;
    if (retainedExpense !== undefined && retainedExpense !== selected.id)
      throw new Error("The reviewed item correspondence changed");
    if (retainedExpense === undefined)
      decisions.push({
        channel: "assignment",
        kind: "set",
        subject: `purchaseEvent:${key}`,
        field,
        value: selected.id,
      });
    decisions.push({
      channel: "assignment",
      kind: "set",
      subject: `purchaseEvent:${key}`,
      field: `line:${stableLine}`,
      value: selected.productId
        ? { kind: "existing", productId: selected.productId }
        : { kind: "expense_only" },
    });
  }
  const added = await insertReconciliationDecisions(db, actor, decisions);
  await settleOrderEvidence(db, [head]);
  await assertCurrentOrderReferences(db, [...retained.ids, ...added]);
  await assertBoundPurchaseIdentity(
    q,
    head.id,
    state.target.id,
    "The accepted Product binding did not retain its Purchase identity",
  );
}

/** Product-only review may change Product fields, but no accepted money or settlement. */
async function acceptedMoneyFingerprint(db: Database, purchaseId: PurchaseId) {
  const q = repositoryQueries(db);
  const [
    purchases,
    expenses,
    attributions,
    allocations,
    transactions,
    transfers,
  ] = await Promise.all([
    q
      .select()
      .from(purchase)
      .where(eq(purchase.id, purchaseId))
      .orderBy(purchase.id),
    q
      .select()
      .from(expense)
      .where(eq(expense.purchaseId, purchaseId))
      .orderBy(expense.id),
    q
      .select({ row: expenseAttribution })
      .from(expenseAttribution)
      .innerJoin(expense, eq(expense.id, expenseAttribution.expenseId))
      .where(eq(expense.purchaseId, purchaseId))
      .orderBy(expenseAttribution.id),
    q
      .select()
      .from(financialTransactionAllocation)
      .where(eq(financialTransactionAllocation.purchaseId, purchaseId))
      .orderBy(financialTransactionAllocation.id),
    q
      .select({ row: financialTransaction })
      .from(financialTransaction)
      .innerJoin(
        financialTransactionAllocation,
        eq(
          financialTransactionAllocation.transactionId,
          financialTransaction.id,
        ),
      )
      .where(eq(financialTransactionAllocation.purchaseId, purchaseId))
      .orderBy(financialTransaction.id),
    q
      .select({ row: ledgerTransfer })
      .from(ledgerTransfer)
      .innerJoin(
        financialTransaction,
        eq(financialTransaction.ledgerTransferId, ledgerTransfer.id),
      )
      .innerJoin(
        financialTransactionAllocation,
        eq(
          financialTransactionAllocation.transactionId,
          financialTransaction.id,
        ),
      )
      .where(eq(financialTransactionAllocation.purchaseId, purchaseId))
      .orderBy(ledgerTransfer.id),
  ]);
  return sha256CanonicalJson(
    jsonSnapshot.parse({
      purchases: purchases.map((row) => ({
        ...row,
        updatedAt: null,
        statedTotal: row.statedTotal?.toString() ?? null,
      })),
      expenses: expenses.map((row) => ({
        ...row,
        updatedAt: null,
        productId: null,
        productQuantity: null,
        cost: row.cost?.toString() ?? null,
      })),
      attributions,
      allocations: allocations.map((row) => ({
        ...row,
        amountMinor: row.amountMinor.toString(),
      })),
      transactions: transactions.map(({ row }) => ({
        ...row,
        amount: row.amount.toString(),
      })),
      transfers: transfers.map(({ row }) => ({
        ...row,
        amount: row.amount.toString(),
      })),
    }),
  );
}

/** Persisted minor units are hashed as exact decimal strings, never JSON BigInts. */
function acceptedFingerprint(state: Awaited<ReturnType<typeof acceptedState>>) {
  return sha256CanonicalJson(
    jsonSnapshot.parse({
      ...state,
      target: {
        ...state.target,
        statedTotal: state.target.statedTotal?.toString() ?? null,
      },
      expenses: state.expenses.map((row) => ({
        ...row,
        cost: row.cost?.toString() ?? null,
      })),
    }),
  );
}

/** A Product review exposes the existing settlement and rounded attribution it preserves. */
async function acceptedSettlementPreview(
  db: Database,
  state: Awaited<ReturnType<typeof acceptedState>>,
) {
  const q = repositoryQueries(db);
  const original = await loadExpenseAllocations(db, {
    expenseIds: state.expenses.map((row) => row.id),
    includeFuture: true,
  });
  const partyIds = [
    ...new Set(
      original.flatMap((row) => (row.ledgerPartyId ? [row.ledgerPartyId] : [])),
    ),
  ];
  const parties = partyIds.length
    ? await q
        .select({ id: ledgerParty.id, shortcode: ledgerParty.shortcode })
        .from(ledgerParty)
        .where(
          and(
            notDeleted(ledgerParty),
            requested(
              partyIds.map((id) => ({ entity: "ledgerParty" as const, id })),
            ).match({ entity: "ledgerParty", id: sql`${ledgerParty.id}` }),
          ),
        )
    : [];
  const allocations = await q
    .select({
      amount: financialTransactionAllocation.amountMinor,
      transactionId: financialTransaction.shortcode,
      postedDate: financialTransaction.postedDate,
    })
    .from(financialTransactionAllocation)
    .innerJoin(
      financialTransaction,
      eq(financialTransaction.id, financialTransactionAllocation.transactionId),
    )
    .where(
      and(
        eq(financialTransactionAllocation.purchaseId, state.target.id),
        notDeleted(financialTransactionAllocation),
        notDeleted(financialTransaction),
      ),
    );
  return {
    allocationTotal: minorToMoney(
      allocations.reduce((sum, row) => sum + row.amount, 0n),
    ),
    allocations: allocations.map((row) => ({
      transactionId: parseShortcodeFor(
        "financialTransaction",
        row.transactionId,
      ),
      amount: minorToMoney(row.amount),
      postedDate: row.postedDate,
    })),
    originalAttributions: original.map((row) => {
      const party = row.ledgerPartyId
        ? parties.find((item) => item.id === row.ledgerPartyId)
        : null;
      if (row.ledgerPartyId && !party)
        throw new Error("Accepted attribution party is missing");
      return {
        expenseId: row.expenseShortcode,
        role: row.role,
        partyId: party
          ? parseShortcodeFor("ledgerParty", party.shortcode)
          : null,
        amount: minorToMoney(row.cents),
      };
    }),
  };
}

/** Product review reads the accepted extraction and current records, never a second prepared ledger. */
async function prepareAcceptedSourceOrderReconciliation(
  db: Database,
  input: Extract<
    PrepareSourceOrderReconciliationInput,
    { sourceOrderId: string }
  >,
  actor: ActorContext,
) {
  return withMoneyLock(db, async (database) => {
    const state = await acceptedState(
      database,
      input.sourceOrderId,
      actor,
      input.resolution,
    );
    const completed = await completeAcceptedResolution(
      database,
      state,
      input.resolution,
    );
    const preparations = await validateAcceptedPreparation(
      database,
      state,
      completed.resolution,
    );
    const carried = state.expenses.some((row) => row.cost === null)
      ? await repositoryQueries(database)
          .select({ id: expense.id })
          .from(expense)
          .where(
            and(
              eq(expense.purchaseId, state.target.id),
              notDeleted(expense),
              unpricedForeignExpenseSql({
                id: outer(expense.id),
                purchaseId: outer(expense.purchaseId),
                lineKind: outer(expense.lineKind),
                cost: outer(expense.cost),
              }),
            ),
          )
      : [];
    const carriedIds = new Set(carried.map((row) => row.id));
    const total = state.expenses.some(
      (row) => row.cost === null && !carriedIds.has(row.id),
    )
      ? null
      : state.expenses.reduce((sum, row) => sum + (row.cost ?? 0n), 0n);
    return prepareSourceOrderReconciliationOut.options[1].parse({
      sourceOrderId: input.sourceOrderId,
      reviewedFingerprint: await acceptedFingerprint(state),
      resolution: {
        ...completed.resolution,
        lines: completed.resolution.lines.map((binding) => ({
          ...binding,
          ...(binding.newProduct && preparations.has(binding.lineIndex)
            ? {
                newProduct: {
                  ...binding.newProduct,
                  preparedFingerprint: preparations.get(binding.lineIndex),
                },
              }
            : {}),
        })),
      },
      source: {
        kind: state.canonicalSource.kind,
        externalKey: state.canonicalSource.externalKey,
        checksum: state.fact.checksum,
      },
      orderKey: state.fact.orderKey,
      accepted: {
        checksum: state.fact.checksum,
        extraction: state.fact.extraction,
      },
      proposed: {
        checksum: state.fact.checksum,
        extraction: state.fact.extraction,
      },
      spend: {
        before: total === null ? null : minorToMoney(total),
        after: total === null ? null : minorToMoney(total),
        delta: 0,
      },
      expenses: state.expenses.map((row) => ({
        id: row.shortcode,
        title: row.name,
        amount: row.cost === null ? null : minorToMoney(row.cost),
        productId: row.productId
          ? (completed.codes.get(row.productId) ?? null)
          : null,
      })),
      payments: state.fact.extraction.candidate?.payments ?? [],
      proposedPayments: [],
      ...(await acceptedSettlementPreview(database, state)),
      attributions: [],
    });
  });
}

function resolvedProductQuantity(
  selected: typeof expense.$inferSelect,
  fact: typeof sourceOrderObservation.$inferSelect,
  lineIndex: number,
) {
  return (
    selected.productQuantity ??
    fact.extraction.candidate?.lines[lineIndex]?.quantity ??
    (importLineWritePolicy(fact.extraction).unpriced ? null : 1)
  );
}

export async function commitAcceptedSourceOrderReconciliation(
  db: Database,
  raw: CommitAcceptedSourceOrderReconciliationInput,
  actor: ActorContext,
) {
  const input = commitAcceptedSourceOrderReconciliationInput.parse(raw);
  return withMoneyLock(db, async (database) => {
    const authority = input.reviewedPreparation
      ? await withTransaction(database, (tx) =>
          lockHistoricalSettlement(tx, input.sourceOrderId, actor),
        )
      : null;
    const state = await acceptedState(
      database,
      input.sourceOrderId,
      actor,
      input.resolution,
      input.reviewedPreparation,
    );
    const { resolution } = await completeAcceptedResolution(
      database,
      state,
      input.resolution,
    );
    await validateAcceptedPreparation(
      database,
      state,
      resolution,
      input.reviewedPreparation,
    );
    const moneyBefore = await acceptedMoneyFingerprint(
      database,
      state.target.id,
    );
    const newProductEntries = resolution.lines.flatMap((binding) => {
      if (
        !binding.newProduct ||
        state.appliedNewProducts.includes(binding.lineIndex)
      )
        return [];
      const line = state.fact.extraction.candidate?.lines[binding.lineIndex];
      if (!line) throw new Error("The reviewed Product item is missing");
      return [
        {
          lineIndex: binding.lineIndex,
          line,
          productId: null,
          newProduct: binding.newProduct,
        },
      ];
    });
    const newProducts = newProductEntries.length
      ? await withTransaction(database, (tx) =>
          resolveReviewedLineProducts(
            tx,
            state.vendorId,
            newProductEntries,
            actor,
            { requireCreated: true },
          ),
        )
      : new Map<number, ProductId | null>();
    let changed =
      !!state.originalReview && !state.originalReview.previousObservationId;
    let retained: ReturnType<typeof retainAcceptedCorrespondence> | undefined;
    const retain = () =>
      (retained ??= retainAcceptedCorrespondence(database, state, actor));
    for (const binding of input.resolution.lines) {
      const selected = state.expenses.find(
        (row) => row.shortcode === binding.expenseId,
      )!;
      if (binding.newProduct) {
        if (state.appliedNewProducts.includes(binding.lineIndex)) continue;
        const productId = newProducts.get(binding.lineIndex);
        if (!productId) throw new Error("The reviewed new Product is missing");
        await retain();
        await updatePurchaseEventWhere(
          database,
          "expense",
          {
            productId,
            productQuantity: resolvedProductQuantity(
              selected,
              state.fact,
              binding.lineIndex,
            ),
          },
          eq(expense.id, selected.id),
          actor,
        );
        await withTransaction(database, (tx) =>
          logAuditEntry(tx, actor, {
            entityKind: "expense",
            entityId: selected.id,
            action: "update",
            changes: {
              acceptedSourceProduct: {
                from: null,
                to: {
                  sourceOrderId: input.sourceOrderId,
                  lineIndex: binding.lineIndex,
                  productId,
                },
              },
            },
          }),
        );
        changed = true;
      } else {
        const productId = binding.productId
          ? await resolveOrThrow(database, "product", binding.productId)
          : null;
        if (productId === selected.productId) continue;
        await retain();
        await updatePurchaseEventWhere(
          database,
          "expense",
          {
            productId,
            productQuantity: productId
              ? resolvedProductQuantity(selected, state.fact, binding.lineIndex)
              : null,
          },
          eq(expense.id, selected.id),
          actor,
        );
        changed = true;
      }
    }
    if (changed) {
      const correspondence = await retain();
      await reconcilePurchaseOrder(
        database,
        { kind: "order", observationId: state.fact.id },
        { actor },
      );
      await recordAcceptedProductReview(
        database,
        state,
        actor,
        correspondence,
        resolution,
      );
    }
    if (state.originalReview && !state.originalReview.previousObservationId) {
      const review = state.originalReview;
      await repositoryQueries(database)
        .update(importSourceOrder)
        .set({
          acceptedObservationId: review.observationId,
          checksum: state.fact.checksum,
        })
        .where(eq(importSourceOrder.id, review.associationId));
      await withTransaction(database, (tx) =>
        logAuditEntry(tx, actor, {
          entityKind: "purchase",
          entityId: state.target.id,
          action: "update",
          changes: {
            reviewedOriginalPreparation: {
              from: {
                acceptedObservationId: review.previousObservationId,
                checksum: review.previousChecksum,
              },
              to: {
                sourceOrderId: input.sourceOrderId,
                ...review.preparation,
                acceptedObservationId: review.observationId,
              },
            },
          },
        }),
      );
    }
    if (
      (await acceptedMoneyFingerprint(database, state.target.id)) !==
      moneyBefore
    )
      throw new Error(
        "Accepted Product association must preserve money, item ownership and settlement",
      );
    await requestOrderLineEnrichment(database, {
      observationIds: [state.fact.id],
    });
    await convergePhysicalCopyLinksForPurchases(
      database,
      [state.target.id],
      actor,
    );
    if (authority)
      await withTransaction(database, (tx) =>
        refreshPurchaseReviews(tx, authority.id, authority.purchaseId, actor),
      );
    return commitAcceptedSourceOrderReconciliationOut.parse({
      purchaseId: parseShortcodeFor("purchase", state.target.shortcode),
      alreadyApplied: !changed,
    });
  }).catch(async (error: unknown) => {
    if (
      error instanceof ItemCorrespondenceMismatch &&
      input.reviewedPreparation
    ) {
      const finding = await publishHistoricalDiscrepancy(
        db,
        input.sourceOrderId,
        input.reviewedPreparation,
        actor,
      ).catch((cause: unknown) => {
        throw new ItemCorrespondenceMismatch(error.message, { cause });
      });
      if (finding) return finding;
    }
    throw error;
  });
}
