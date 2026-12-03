import { buildActorContext } from "@cubby/schemas/context";
import type { ActorContext } from "@cubby/schemas/context";
import { cardLastFoursOn } from "@cubby/schemas/financial-account";
import {
  parseShortcodeFor,
  userId as userIdSchema,
} from "@cubby/schemas/identifiers";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { decisionChannel } from "@cubby/schemas/kernel/stage";
import type { ReviewImportEvidenceInput } from "@cubby/schemas/purchase-import";
import {
  historicalReconciliationDetails,
  prepareSourceOrderReconciliationInput,
  prepareSourceOrderReconciliationOut,
  proposedImportFix,
  sourceOrderReconciliationReview,
  storedImportFix,
  type PrepareSourceOrderReconciliationInput,
  type PrepareSourceOrderReconciliationOut,
  type SourceOrderReconciliationResolution,
} from "@cubby/schemas/purchase-import";
import { cents } from "@cubby/shared";
import { and, eq, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { databaseForTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  checkPiWriteScope,
  hasPiWriteScope,
} from "~/server/db/pi-write-context";
import { importSourceOrder, ledgerParty } from "~/server/db/schema";
import {
  loadExpenseAllocations,
  type ExpenseAllocationRow,
} from "~/server/domains/household-contribution/repo/allocation";
import {
  matchCompletePaymentSet,
  sameLineTitle,
  sourceFinancialFacts,
} from "~/server/domains/purchase-import/policy/import-lines";
import {
  reviewedOrderHead,
  orderSourceHeadField,
} from "~/server/domains/purchase-import/policy/payment-keys";
import { hasExclusivePurchaseReviewAuthority } from "~/server/domains/purchase/repo/work-owners";
import { findingHasExpired } from "~/server/domains/run/repo/finding-expiry";
import {
  answerImportReview,
  reviseImportReview,
} from "~/server/domains/run/repo/import-review-gaps";
import { importReviewHistory as runFinding } from "~/server/domains/run/repo/import-review-read";
import {
  importReviewColumns,
  importReviewRows,
  importReviewStatus,
} from "~/server/domains/run/repo/import-review-read";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  enterWriteTransaction,
  HouseholdWriteBusyError,
} from "~/server/kernel/gate";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

import { redistributeBoundReplacementAttributions } from "./aggregate-replacement";
import { findVendorOrderOwner, vendorOrderOwners } from "./order-identity";
import { prepareAcceptedSourceOrderReconciliation } from "./reconciliation-accepted";
import { reviewPreparedNewProducts } from "./reconciliation-new-product";
import { reconciliationFingerprint } from "./reconciliation-observations";
import { originalExpenseQuantity } from "./reconciliation-plan";
import {
  historicalDiscrepancyFingerprint,
  loadSourceReconciliationState,
  lockFindingSettlement,
  sourceReconciliationStateFingerprint,
  type ReconciliationFix,
  type ReconciliationState,
} from "./reconciliation-state";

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
  if (paymentsChanged && state.allocations.length) {
    const proposed = candidate.payments.map((row) => cents(row.amount)).sort();
    const allocated = state.allocations.map((row) => cents(row.amount)).sort();
    if (JSON.stringify(proposed) !== JSON.stringify(allocated))
      throw new Error(
        "Proposed payments disagree with existing statement allocations; explicitly resolve allocations before preparing this correction.",
      );
    const matched = matchCompletePaymentSet(
      candidate.payments,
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
    if (!matched || matched.length !== state.allocations.length)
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
  const beforeCents = state.expenses.every(
    (row) =>
      row.cost !== null ||
      (unpricedIds.has(row.id) &&
        state.expenses.some(
          (item) => item.lineBasis === "allocation" && item.cost !== null,
        )),
  )
    ? state.expenses.reduce((sum, row) => sum + cents(row.cost ?? 0), 0)
    : null;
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
    // A ready extraction prices every line (importExtractionOutcome).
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
    // USD pricing must reuse each original acquisition, never split or silently remove it.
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
            const binding = bindings.find(
              (entry) => entry.expenseId === row.shortcode,
            );
            const adjustment =
              binding &&
              candidate.lines[binding.lineIndex]?.lineKind !== "principal";
            const clearsClassification =
              !binding || (adjustment && row.lineKind === "principal");
            const lost = [
              clearsClassification && row.projectId && "Project",
              clearsClassification &&
                row.spendingCategoryId &&
                "spending category",
              !binding && row.trade && "trade",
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
  if (actor.agentId?.startsWith("pi:") && !hasPiWriteScope())
    throw createAppError(
      "RUN_CONTROL_REFUSED",
      "Order preview requires the live cohort scope.",
    );
  await checkPiWriteScope(db);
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
  const delegated = hasPiWriteScope();
  await withTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, {
      lane: "money",
      mode: delegated ? "queued" : "member",
    });
    const transactionDb = databaseForTransaction(tx);
    await checkPiWriteScope(transactionDb);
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
    await reviseImportReview(tx, input.id, {
      proposedFix: proposedImportFix.parse({
        ...publication.fix,
        reviewedFingerprint: publication.review.reviewedFingerprint,
        review: publication.review,
      }),
    });
  }).catch((error: unknown) => {
    if (delegated && error instanceof HouseholdWriteBusyError)
      throw createAppError("DATABASE_WRITE_BUSY", error.message, error);
    throw error;
  });
  return prepared.out;
}

/** Approving a source repair accepts a new immutable extraction, then dirties its existing event. */
// oxlint-disable-next-line complexity -- review fences, exact Decisions and money read-back share one atomic approval.
export async function commitSourceOrderReconciliation(
  tx: import("~/server/db").DrizzleTransaction,
  fix: Extract<
    import("@cubby/schemas/purchase-import").ProposedImportFix,
    { kind: "reconcile_source_order" }
  >,
  actor: ActorContext,
  ownerId: import("@cubby/schemas/identifiers").LedgerPartyId,
  approval: Pick<
    ReviewImportEvidenceInput,
    "id" | "reviewedFingerprint" | "reviewedReplacement"
  >,
) {
  const { appendOrderPayments, orderEventKey, orderPaymentKeys } =
    await import("~/server/domains/purchase-import/repo/order-evidence");
  const { settleOrderEvidence } =
    await import("~/server/domains/purchase-import/repo/settle-order-evidence");
  const { decide } = await import("~/server/kernel/api");
  const retained = fix.retainedPreparation;
  if (retained && !approval.reviewedReplacement)
    throw createAppError(
      "PURCHASE_IMPORT_REVIEW_STALE",
      "Submit the replacement lines shown in the preview.",
    );
  const resolution = retained
    ? approval.reviewedReplacement
    : fix.review?.resolution;
  if (
    !resolution ||
    (!retained && approval.reviewedFingerprint !== fix.reviewedFingerprint)
  )
    throw createAppError(
      "PURCHASE_IMPORT_REVIEW_STALE",
      "Review the source-order reconciliation before applying it.",
    );
  const state = await loadSourceReconciliationState(
    tx,
    fix,
    ownerId,
    resolution,
    undefined,
    actor,
  );
  if (
    retained
      ? (await historicalDiscrepancyFingerprint(state)) !==
        retained.evidenceFingerprint
      : (await sourceReconciliationStateFingerprint(state, fix, resolution)) !==
        fix.reviewedFingerprint
  )
    throw createAppError(
      "PURCHASE_IMPORT_REVIEW_STALE",
      "Reconciliation state changed after review; prepare it again.",
    );
  const current = await reviewResolution(tx, state, fix, resolution);
  if (
    retained
      ? current.reviewedFingerprint !== approval.reviewedFingerprint
      : (await reconciliationFingerprint(current)) !==
        (await reconciliationFingerprint(fix.review))
  )
    throw createAppError(
      "PURCHASE_IMPORT_REVIEW_STALE",
      "Reconciliation state changed after review; prepare it again.",
    );
  const approved = {
    ...fix,
    review: current,
    reviewedFingerprint: current.reviewedFingerprint,
  };
  // Retained previews are read-only. Save the exact approval for command replay.
  if (retained)
    await reviseImportReview(tx, approval.id, { proposedFix: approved });
  const {
    planSourceOrderReconciliation,
    planReconciliationLine,
    planReconciliationRemovals,
  } = await import("~/server/domains/purchase-import/repo/reconciliation-plan");
  const { lineProductResolver } =
    await import("~/server/domains/purchase-import/repo/writer");
  const { nullableWholeCentToMinor, moneyToMinor } =
    await import("@cubby/shared");
  const { recordKey, decision } = await import("~/server/db/kernel-schema");
  const { expense } = await import("~/server/db/schema");
  const { isNull, inArray, desc } = await import("drizzle-orm");
  const { recordIdentity, recordSubject } = await import("~/server/kernel/api");
  const { jsonSnapshot } = await import("~/server/lib/canonical-json");
  if (fix.retainedPreparation) {
    if (!state.association || current.resolution.kind !== "replace_lines")
      throw new Error(
        "Review the retained original and its replacement lines before approval.",
      );
    const { canonicalizeReviewedLegacyOriginal, recordReviewedOriginal } =
      await import("./reconciliation-original-review");
    const canonical = await canonicalizeReviewedLegacyOriginal(
      tx,
      state.association,
      state.family,
      fix.retainedPreparation,
      actor,
    );
    state.family = canonical.family;
    state.observation = await recordReviewedOriginal(
      tx,
      state.association,
      canonical.family,
      fix.retainedPreparation,
      actor,
      canonical.reviewedLegacyChecksum,
    );
  }
  const prior = state.observation;
  const target = state.target;
  const database = databaseForTransaction(tx);
  const [owner] = await tx
    .select()
    .from(recordKey)
    .where(
      and(
        eq(recordKey.entity, "purchase"),
        eq(recordKey.entityId, target.id),
        eq(recordKey.scopeKind, "purchaseEvent"),
        isNull(recordKey.mergedAt),
        isNull(recordKey.rejectedAt),
      ),
    )
    .for("update");
  if (!owner)
    throw new Error("The accepted Purchase has no live reconciliation owner");
  const scope = { kind: "purchaseEvent", key: owner.scopeKey };
  const plan = planSourceOrderReconciliation(state, fix, current.resolution);
  const newIdentity = (
    distinctFrom: import("./writer-decisions").LineIdentityDecision["distinctFrom"],
  ): import("./writer-decisions").LineIdentityDecision => ({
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
  const products = lineProductResolver(
    tx,
    target.vendorId,
    plan.lines.flatMap(({ binding, line }) =>
      binding.newProduct ? [{ line, decision: newIdentity([]) }] : [],
    ),
    { actor },
  );
  const resolvedProducts = new Map<
    number,
    import("@cubby/schemas/identifiers").ProductId | null
  >();
  for (const { binding, line } of plan.lines) {
    const distinctFrom = [];
    for (const distinct of binding.newProduct?.distinctFrom ?? [])
      distinctFrom.push({
        ...distinct,
        productId: await resolveOrThrow(tx, "product", distinct.productId),
      });
    const id = binding.newProduct
      ? await products.resolve(line, newIdentity(distinctFrom))
      : binding.productId
        ? await resolveOrThrow(tx, "product", binding.productId)
        : null;
    resolvedProducts.set(binding.lineIndex, id);
  }
  await products.flush();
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
        eq(decision.channel, decisionChannel.enum.assignment),
        inArray(decision.subject, [
          `purchaseEvent:${key}`,
          `purchaseEvent:${orderEventKey(prior)}`,
          `purchaseEvent:${scope.key}`,
        ]),
      ),
    )
    .orderBy(decision.field, desc(decision.at), desc(decision.id));
  const decisions: import("~/server/kernel/api").DecisionInput[] = [
    {
      channel: "assignment",
      kind: "set",
      subject: key,
      field: "purchaseId",
      value: target.id,
      scopes: [scope],
    },
  ];
  if (
    state.association?.acceptedObservationId &&
    state.association.acceptedObservationId !== head.id
  ) {
    const field = orderSourceHeadField(head);
    const previous = priorChoices.find((row) => row.field === field);
    const retained = reviewedOrderHead.safeParse(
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
            ...(retained.success ? retained.data.supersedes : []),
            state.association.acceptedObservationId,
          ]),
        ],
      },
      scopes: [
        scope,
        ...orderPaymentKeys(head).map((key) => ({
          kind: "purchaseEvent",
          key,
        })),
      ],
    });
  }
  // The review independently checked these unchanged bank allocations and
  // their payment facts. Preserve that settlement even when the cost changes.
  for (const allocation of state.allocations)
    decisions.push({
      channel: "identity",
      kind: "same",
      subject: key,
      field: recordSubject("financialTransaction", allocation.transactionId),
      scopes: [scope],
    });
  const assign = (subject: string, field: string, value: unknown) =>
    decisions.push({
      channel: "assignment",
      kind: value === null ? "none" : "set",
      subject,
      field,
      value: jsonSnapshot.parse(value),
      scopes: [scope],
    });
  const reject = (entity: string, id: string) =>
    decisions.push({
      channel: "rejection",
      kind: "reject",
      subject: recordSubject(entity, id),
      scopes: [scope],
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
  for (const entry of plan.lines) {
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
    if (existing) reused.add(existing.id);
    const naturalKey = `line:${stableLine}`;
    const expenseId =
      existing?.id ?? recordIdentity(scope, "Expense", naturalKey);
    lineExpenses.set(entry.binding.lineIndex, expenseId);
    assign(
      `purchaseEvent:${key}`,
      `line-record:${stableLine}`,
      existing?.id ?? null,
    );
    const productId = resolvedProducts.get(entry.binding.lineIndex) ?? null;
    assign(
      `purchaseEvent:${key}`,
      `line:${stableLine}`,
      productId ? { kind: "existing", productId } : { kind: "expense_only" },
    );
    if (action.fields) {
      const fields = valuesFor(action.fields);
      if (existing)
        for (const [field, value] of Object.entries(fields))
          assign(recordSubject("expense", existing.id), field, value);
      else
        assign(`purchaseEvent:${scope.key}`, `record:Expense:${naturalKey}`, {
          table: "Expense",
          naturalKey,
          values: fields,
        });
    }
    if (action.kind === "replace") {
      for (const priorShare of state.attributions.filter(
        (row) => row.expenseId === existing?.id,
      ))
        reject("ExpenseAttribution", priorShare.id);
      for (const allocation of action.allocations) {
        const shareKey = `review:${head.id}:${entry.binding.lineIndex}:${allocation.role}:${allocation.ledgerPartyId ?? "unattributed"}`;
        assign(
          `purchaseEvent:${scope.key}`,
          `record:ExpenseAttribution:${shareKey}`,
          {
            table: "ExpenseAttribution",
            naturalKey: shareKey,
            values: { expenseId, ...allocation },
          },
        );
      }
    }
  }
  for (const id of planReconciliationRemovals(plan, reused))
    reject("expense", id);
  if (plan.header.statedTotal)
    assign(
      recordSubject("purchase", target.id),
      "statedTotal",
      plan.header.statedTotal.value?.toString() ?? null,
    );
  if (plan.header.orderId !== null)
    assign(
      recordSubject("purchase", target.id),
      "orderId",
      plan.header.orderId,
    );
  await decide(database, actor, decisions);
  const independentOwners = reused.size
    ? await tx
        .select({ kind: recordKey.scopeKind, key: recordKey.scopeKey })
        .from(recordKey)
        .where(
          and(
            eq(recordKey.entity, "expense"),
            inArray(recordKey.entityId, [...reused]),
            isNull(recordKey.mergedAt),
            isNull(recordKey.rejectedAt),
          ),
        )
    : [];
  const originalScopes = [
    ...new Map(
      independentOwners
        .filter((owner) => owner.kind !== scope.kind || owner.key !== scope.key)
        .map((owner) => [`${owner.kind}:${owner.key}`, owner] as const),
    ).values(),
  ];
  if (originalScopes.length) {
    const { reconcileNow } = await import("~/server/kernel/api");
    const originalOutcomes = await reconcileNow(database, originalScopes);
    const originalFailure = originalOutcomes.find(
      (outcome) => outcome.status === "failed" || outcome.status === "conflict",
    );
    if (originalFailure)
      throw new Error(
        originalFailure.error ??
          "The reviewed item's owning event did not reconcile",
      );
  }
  const outcomes = await settleOrderEvidence(database, [head]);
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
    .select({ cost: expense.cost })
    .from(expense)
    .where(
      and(
        inArray(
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
  const { acceptedOrders } =
    await import("~/server/domains/purchase-import/repo/accepted-order-read");
  const [bound] = await tx
    .select({ purchaseId: acceptedOrders.purchaseId })
    .from(acceptedOrders)
    .where(eq(acceptedOrders.id, head.id));
  if (bound?.purchaseId !== target.id)
    throw new Error(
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
      const key = `${expenseId}:${share.role}:${partyId ?? "unattributed"}`;
      expectedCents.set(
        key,
        (expectedCents.get(key) ?? 0n) + moneyToMinor(share.amount),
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
        (key) =>
          (expectedCents.get(key) ?? 0n) !== (actualCents.get(key) ?? 0n),
      )
    )
      throw new Error(
        "The source correction did not preserve its reviewed beneficiary and funder cents",
      );
  }
  const { financialTransactionAllocation } = await import("~/server/db/schema");
  const { allocationDollars } =
    await import("~/server/domains/financial-transaction/repo/allocation-money");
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
  await (
    await import("~/server/domains/purchase-import/repo/reconciliation-observations")
  ).recordReviewedSourceMetadata(
    tx,
    state,
    approved,
    plan,
    head,
    lineExpenses,
    actor,
    current,
  );
  if (!target.vendorId)
    throw new Error("The accepted source Vendor is missing");
  const { recordRetainedImportAcceptance } =
    await import("~/server/domains/purchase-import/repo/source-claim-family");
  await recordRetainedImportAcceptance(tx, {
    ledgerPartyId: ownerId,
    kind: fix.source.kind,
    externalKey: fix.source.externalKey,
    checksum: head.checksum,
    orderKey: fix.orderKey,
    vendorId: target.vendorId,
    purchaseId: target.id,
    observationId: head.id,
    runId: prior.runId,
  });
  // The reviewed writes can satisfy a hold whose first computation read
  // the preceding Expense rows. Refresh the canonical owner after the
  // replacement and its source association have both been recorded.
  if (
    plan.resolution.kind === "replace_lines" &&
    fix.proposedExtraction.candidate?.currency === "USD" &&
    current.spend.delta === 0 &&
    outcomes.some(
      (outcome) =>
        outcome.scope.kind === scope.kind &&
        outcome.scope.key === scope.key &&
        outcome.status === "waiting" &&
        outcome.gaps.some(
          (gap) =>
            gap.input ===
            "how the new source corresponds to recorded item spending",
        ),
    )
  ) {
    const { emitWrites } = await import("~/server/kernel/api");
    await emitWrites(database, {
      table: importSourceOrder,
      ids: [],
      columns: [],
      discovers: [scope],
    });
  }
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

/**
 * A retained source can attest to the existing ledger with no chosen line or
 * money change. The roster is only a candidate until the settlement lock
 * proves its current original, each binding, and the normal read-back.
 */
export async function applyProvenSourceOrderReviews(db: Database) {
  const gap = importReviewRows("review");
  const candidates = await getDb(db).execute<{
    id: string;
    userId: string;
  }>(sql`
    SELECT review.id, member."userId" FROM ${gap}
    JOIN "LedgerParty" member ON member.id=review."ledgerPartyId" AND ${notDeleted("member")}
    JOIN "SourceOrderObservation" proposed ON proposed.id=CASE
      WHEN pg_input_is_valid(review."proposedFix"->>'observationId', ${"uuid"})
      THEN (review."proposedFix"->>'observationId')::uuid END
    JOIN "ImportSourceOrder" accepted ON accepted."purchaseId"=review."entityId"
      AND accepted.checksum=review."proposedFix"->>'acceptedChecksum' AND accepted."orderKey"=proposed."orderKey"
    JOIN "SourceOrderObservation" original ON original.id=accepted."acceptedObservationId"
    WHERE review.active AND (review."expiresAt" IS NULL OR review."expiresAt" > now() AT TIME ZONE 'UTC')
      AND review."entityKind"=${"purchase"} AND review."proposedFix"->>'kind'=${"reconcile_source_order"}
      AND member."userId" IS NOT NULL AND proposed.extraction->>'status'=${"ready"}
      AND proposed.extraction#>>'{candidate,currency}'=${"USD"}
      AND original.extraction#>>'{candidate,currency}'=${"USD"}
      AND proposed.extraction#>'{candidate,printedGrandTotal}'=original.extraction#>'{candidate,printedGrandTotal}'
      AND proposed.extraction#>'{candidate,payments}'=original.extraction#>'{candidate,payments}'
      AND proposed.extraction#>'{candidate,lines}'=original.extraction#>'{candidate,lines}'
      AND jsonb_array_length(proposed.extraction#>'{candidate,lines}')>0
      AND jsonb_array_length(proposed.extraction#>'{candidate,lines}')=(
        SELECT count(*) FROM "Expense" e WHERE e."purchaseId"=review."entityId"
          AND e."economicRole"=${"vendor"} AND ${notDeleted("e")}
      )
      AND NOT EXISTS (
        SELECT FROM jsonb_array_elements(proposed.extraction#>'{candidate,lines}') line
        WHERE (SELECT count(*) FROM "Expense" e WHERE e."purchaseId"=review."entityId"
          AND e."economicRole"=${"vendor"} AND e."lineBasis"=${"item_line"}
          AND ${notDeleted("e")} AND e.name=line->>'title' AND e."lineKind"=line->>'lineKind'
          AND e."costMinor"=round((line->>'amount')::numeric*100))<>1
      )
    ORDER BY review."createdAt",review.id LIMIT 5
  `);
  let applied = 0;
  for (const row of candidates.rows)
    if (await applyProvenSourceOrderReview(db, row.id, row.userId))
      applied += 1;
  return applied;
}

async function applyProvenSourceOrderReview(
  db: Database,
  id: string,
  userId: string,
) {
  const actor = buildActorContext(userIdSchema.parse(userId), "system");
  return withTransaction(db, async (tx) => {
    await enterWriteTransaction(tx, { lane: "money", mode: "background" });
    await lockFindingSettlement(tx, id, actor);
    const [finding] = await tx
      .select(importReviewColumns)
      .from(runFinding)
      .where(eq(runFinding.id, id));
    if (
      !finding ||
      finding.status !== "open" ||
      findingHasExpired(finding.expiresAt) ||
      !(await hasExclusivePurchaseReviewAuthority(
        tx,
        finding.entityId,
        finding.ledgerPartyId,
      ))
    )
      return false;
    const fix = storedImportFix.parse(finding.proposedFix);
    if (
      fix?.kind !== "reconcile_source_order" ||
      !fix.observationId ||
      !fix.acceptedChecksum
    )
      return false;
    const state = await loadSourceReconciliationState(
      tx,
      fix,
      finding.ledgerPartyId,
      undefined,
      undefined,
      actor,
    );
    const prior = state.accepted?.extraction.candidate;
    const candidate = fix.proposedExtraction.candidate;
    if (
      !prior ||
      !candidate ||
      prior.currency !== "USD" ||
      candidate.currency !== "USD" ||
      !candidate.orderId ||
      candidate.orderId !== state.target.orderId ||
      fix.proposedExtraction.status !== "ready" ||
      canonicalJson(jsonSnapshot.parse(sourceFinancialFacts(prior))) !==
        canonicalJson(jsonSnapshot.parse(sourceFinancialFacts(candidate)))
    )
      return false;
    const roster = state.expenses.filter(
      (expense) => expense.economicRole === "vendor",
    );
    const lines: SourceOrderReconciliationResolution["lines"] = [];
    for (const [lineIndex, line] of candidate.lines.entries()) {
      const matches = roster.filter(
        (expense) =>
          expense.lineBasis === "item_line" &&
          expense.name === line.title &&
          expense.lineKind === line.lineKind &&
          expense.cost === line.amount,
      );
      const original = prior.lines.filter(
        (item) =>
          canonicalJson(jsonSnapshot.parse(item)) ===
          canonicalJson(jsonSnapshot.parse(line)),
      );
      const [expense] = matches;
      if (
        matches.length !== 1 ||
        !expense ||
        original.length !== 1 ||
        lines.some((binding) => binding.expenseId === expense.shortcode)
      )
        return false;
      const product = state.products.find(
        (product) => product.id === expense.productId && !product.deletedAt,
      );
      if (expense.productId && !product) return false;
      lines.push({
        lineIndex,
        expenseId: parseShortcodeFor("expense", expense.shortcode),
        productId: product
          ? parseShortcodeFor("product", product.shortcode)
          : null,
      });
    }
    if (!lines.length || lines.length !== roster.length) return false;
    const review = await reviewResolution(tx, state, fix, {
      kind: "attach_only",
      lines,
    });
    if (review.spend.delta !== 0) return false;
    await commitSourceOrderReconciliation(
      tx,
      { ...fix, review, reviewedFingerprint: review.reviewedFingerprint },
      actor,
      finding.ledgerPartyId,
      { id, reviewedFingerprint: review.reviewedFingerprint },
    );
    await answerImportReview(tx, id, {
      verdict: "correct",
      intent: "apply",
      actorUserId: actor.userId,
      authority: "automatic",
      status: "applied",
    });
    return true;
  });
}
