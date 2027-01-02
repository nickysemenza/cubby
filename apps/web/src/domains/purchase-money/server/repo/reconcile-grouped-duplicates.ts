import { randomUUID } from "node:crypto";

import { systemActor, type ActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  type ExpenseId,
  type LedgerPartyId,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  like,
  notInArray,
  or,
} from "drizzle-orm";
import { countBy } from "es-toolkit";
import type { z } from "zod";

import { effectiveExpenseOutingSql } from "~/domains/expense/server/repo/expense-inheritance";
import { validateProductPolicy } from "~/domains/expense/server/repo/inheritance-validation";
import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { computeAuthoritativeOrderCapacity } from "~/domains/financial-transaction/server/policy/recorded-spending";
import { countsAsPosted } from "~/domains/financial-transaction/server/policy/settlement-window";
import { restoreSettlementAllocations } from "~/domains/financial-transaction/server/repo/financial-transaction-allocations";
import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  collectForeignPurchaseFxSnaps,
  snapForeignPurchasesFxInTransaction,
} from "~/domains/fx/server/repo/fx-snap";
import {
  dismissNeedsYouForRecord,
  dismissOpenNeedsYouByIds,
  upsertNeedsYouQuestion,
} from "~/domains/needs-you/server/repo/needs-you";
import { isReplaceableBankLumpPurchase } from "~/domains/purchase-money/server/policy/order-enrichment";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { sumMinor } from "~/domains/purchase-money/server/policy/order-match";
import { loadCreditClaimDates } from "~/domains/purchase-money/server/repo/expense-claim-dates";
import { assertMemberShipmentAssociation } from "~/domains/purchase-money/server/repo/fulfillment-graph";
import {
  decisionActor,
  DUPLICATE_FOLD_FIELD,
} from "~/domains/purchase-money/server/repo/itemization-undo";
import {
  loadMerchantConfirmationContext,
  resolveAllocationConfirmsMerchant,
} from "~/domains/purchase-money/server/repo/merchant-confirmation-policy";
import { internalStep } from "~/domains/purchase-money/server/repo/purchase-event-helpers";
import { foldChargeInto } from "~/domains/purchase/server/repo/purchase-fold";
import { refreshPurchaseReadSnapshots } from "~/domains/purchase/server/repo/purchase-read-snapshot";
import { loadVendorAccountOwners } from "~/domains/vendor-account/server/repo/vendor-account-owners";
import { formatCurrency } from "~/lib/number-format";
import type { DrizzleTransaction } from "~/server/db";
import type { Database } from "~/server/db/database";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import { piPublicationCheck } from "~/server/db/pi-write-context";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  entityExternalId,
  entityIdentity,
  utilityBill,
} from "~/server/db/retained-tables";
import {
  emailPurchaseLink,
  entityAttachment,
  entityLink,
  expense,
  financialTransaction,
  financialTransactionAllocation,
  importSourceOrder,
  inventoryEntry,
  needsYouQuestion,
  purchase,
  purchasePaymentEvidence,
  shipment,
  shipmentItem,
  shopOrder,
} from "~/server/db/schema";
import {
  decision,
  decisionCurrentState,
} from "~/server/db/tables/field-provenance";
import {
  needsYouQuestionStatus,
  openListedPurchaseDuplicateForOrder,
} from "~/server/db/tables/needs-you";
import { withWriteReceipt } from "~/server/db/write-recorder";
import { loadDuplicateTypeRegistry } from "~/server/entity-kernel/plugins";
import { AppError, createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { parseLikelyDuplicateMetadata } from "~/server/generic/duplicates/storage";
import { toCapacityLineInputs } from "~/server/generic/problems/repo/order-settlement-evidence";
import {
  findUnsettledOrdersWithBankDuplicatesDetailed,
  purchasePairKey,
  summarizeAmbiguity,
  txPurchasePairKey,
  type GroupedDuplicateSettlementConfig,
  type GroupedDuplicateSettlementResult,
} from "~/server/generic/problems/repo/unsettled-order-duplicates";

import {
  assertMovedShipmentItemsValid,
  captureFxAffectedSurvivorExpenses,
  computeGroupedReconcileUndoDigest,
  dismissOpenGroupedDuplicateReviewsForOrder,
  GROUPED_DUPLICATE_DEDUPE_PREFIX,
  GROUPED_DUPLICATE_RECONCILE_SLOT_PREFIX,
  GROUPED_DUPLICATE_SECTION,
  groupedReconcileUndoReceiptSchema,
  openGroupedReviewForOrder,
} from "./grouped-separation";
import {
  groupRows,
  readAllocationsOf,
  readExpensesOf,
  readLiveExpenseAttributionIds,
  readPurchases,
} from "./reconcile-core";
import {
  loadDistinctPurchaseIds,
  loadProtectedExpenseIds,
  purchaseCapacitySettlementReads,
} from "./reconcile-decisions";
import { retireMatchingBankLumpBeforeFold } from "./reconcile-lump-retirement";

export const groupedDuplicateDedupeKey = (
  orderPurchaseId: string,
  reviewDigest: string,
): string =>
  `${GROUPED_DUPLICATE_DEDUPE_PREFIX}${orderPurchaseId}:${reviewDigest.slice(0, 16)}`;

type GroupedDuplicateSettlementReviewResult =
  | { kind: "noop"; reason: "no_duplicate_settlement_candidates" }
  | {
      kind: "review_opened";
      orderPurchaseId: string;
      reviewDigest: string;
      dedupeKey: string;
      opened: boolean;
      candidateCount: number;
      offeredCandidateKeys: string[];
      subsetSearchOverflow: boolean;
    };

export function isDelegatedSettlement(actor: ActorContext) {
  return actor.agentId?.startsWith("pi:") === true && !!piPublicationCheck();
}

async function isStoredGroupedReviewStillActive(
  row: { primaryEntityId: string; metadata: Record<string, unknown> | null },
  distinctIdsFor: (purchaseId: string) => Promise<ReadonlySet<string>>,
): Promise<boolean> {
  const meta = row.metadata;
  if (!meta || typeof meta !== "object") return true;
  const candidatesRaw = meta.candidates;
  if (!Array.isArray(candidatesRaw) || candidatesRaw.length === 0) return true;
  const uuidByShortcode = new Map<string, string>();
  const allCandidateIds: string[] = [];
  for (const entry of candidatesRaw) {
    if (
      entry &&
      typeof entry === "object" &&
      typeof (entry as { id?: unknown }).id === "string"
    ) {
      const id = (entry as { id: string }).id;
      allCandidateIds.push(id);
      if (typeof (entry as { shortcode?: unknown }).shortcode === "string") {
        uuidByShortcode.set((entry as { shortcode: string }).shortcode, id);
      }
    }
  }
  if (allCandidateIds.length === 0) return true;
  const distinctFromOrder = await distinctIdsFor(row.primaryEntityId);
  const isDistinctFromOrder = (donorId: string) =>
    distinctFromOrder.has(donorId);
  if (meta.subsetSearchOverflow === true) {
    return allCandidateIds.some((donorId) => !isDistinctFromOrder(donorId));
  }
  const groupsRaw = meta.candidateGroups;
  if (Array.isArray(groupsRaw) && groupsRaw.length > 0) {
    return groupsRaw.some((group) => {
      if (!group || typeof group !== "object") return true;
      const lumps = (group as { lumps?: unknown }).lumps;
      if (!Array.isArray(lumps) || lumps.length === 0) return true;
      return lumps.every((lump) => {
        if (
          !lump ||
          typeof lump !== "object" ||
          typeof (lump as { purchaseId?: unknown }).purchaseId !== "string"
        ) {
          return true;
        }
        const donorId = uuidByShortcode.get(
          (lump as { purchaseId: string }).purchaseId,
        );
        return donorId ? !isDistinctFromOrder(donorId) : true;
      });
    });
  }
  return allCandidateIds.some((donorId) => !isDistinctFromOrder(donorId));
}

async function isStoredPurchaseDuplicateStillActive(
  row: {
    clusterKey: string;
    primaryEntityId: string;
    metadata: Record<string, unknown> | null;
  },
  distinctIdsFor: (purchaseId: string) => Promise<ReadonlySet<string>>,
): Promise<boolean> {
  if (row.clusterKey !== "likelyDuplicates") {
    return isStoredGroupedReviewStillActive(row, distinctIdsFor);
  }
  const meta = parseLikelyDuplicateMetadata(row.metadata);
  if (!meta) return true;
  if (meta.members.kind === "pair") {
    const [a, b] = meta.members.memberIds;
    return !(await distinctIdsFor(a)).has(b);
  }
  const { targetId, donorIds } = meta.members;
  const distinctFromTarget = await distinctIdsFor(targetId);
  return donorIds.every((donorId) => !distinctFromTarget.has(donorId));
}

/**
 * Holds delegated charge linking when the target order already has a competing
 * `proof` or `likely` Purchase duplicate (in the shared Likely duplicates list,
 * via live detection before async refresh runs, or on an open grouped
 * settlement review card). `possible` pairs and pairs marked `Different` do not
 * hold automatic matching.
 */
export async function assertDelegatedOrderHasNoOpenDuplicate(
  tx: Database,
  orderPurchaseId: string,
  options: { liveCheck: boolean },
): Promise<void> {
  const openRows = await repositoryQueries(tx)
    .select({
      id: needsYouQuestion.id,
      clusterKey: needsYouQuestion.clusterKey,
      primaryEntityId: needsYouQuestion.primaryEntityId,
      metadata: needsYouQuestion.metadata,
    })
    .from(needsYouQuestion)
    .where(
      or(
        openListedPurchaseDuplicateForOrder(orderPurchaseId),
        openGroupedReviewForOrder(orderPurchaseId),
      ),
    );
  if (openRows.length > 0) {
    const distinctCache = new Map<string, Promise<Set<string>>>();
    const distinctIdsFor = (purchaseId: string) => {
      let pending = distinctCache.get(purchaseId);
      if (!pending) {
        pending = loadDistinctPurchaseIds(tx, [`purchase:${purchaseId}`]);
        distinctCache.set(purchaseId, pending);
      }
      return pending;
    };
    for (const row of openRows) {
      if (await isStoredPurchaseDuplicateStillActive(row, distinctIdsFor)) {
        throw createAppError(
          "MACHINERY_DECISION_NOT_OFFERED",
          "Review the competing payments before linking this charge.",
        );
      }
    }
  }
  if (!options.liveCheck) return;
  const purchaseEntry = (await loadDuplicateTypeRegistry()).get("purchase");
  if (!purchaseEntry) return;
  const orderId = parseEntityId("purchase", orderPurchaseId);
  const live = await purchaseEntry.detector.detect(tx, {
    kind: "ids",
    ids: [orderId],
  });
  if (
    live.results.some(
      (candidate) =>
        (candidate.rank === "proof" || candidate.rank === "likely") &&
        candidate.memberIds.includes(orderId),
    )
  ) {
    throw createAppError(
      "MACHINERY_DECISION_NOT_OFFERED",
      "Review the competing payments before linking this charge.",
    );
  }
}

// A bank allocation changes the remaining order balance. Recompute an open
// review under the money lock so partial payments retain valid choices.
export async function refreshAllocatedOrderReview(
  tx: Database,
  orderPurchaseId: string,
  directOnly = false,
) {
  if (directOnly) {
    // A Mail claim cannot decide which competing payments funded the order.
    // Refuse inside the money transaction so the allocation rolls back too.
    await assertDelegatedOrderHasNoOpenDuplicate(tx, orderPurchaseId, {
      liveCheck: false,
    });
    return;
  }
  const [open] = await repositoryQueries(tx)
    .select({ id: needsYouQuestion.id })
    .from(needsYouQuestion)
    .where(openGroupedReviewForOrder(orderPurchaseId))
    .limit(1);
  if (!open) return;
  await openGroupedDuplicateSettlementReview(tx, orderPurchaseId);
}

async function deleteOpenGroupedDuplicateReviewsForOrder(
  tx: Database,
  orderPurchaseId: string,
): Promise<void> {
  await repositoryQueries(tx)
    .delete(needsYouQuestion)
    .where(openGroupedReviewForOrder(orderPurchaseId));
}

/**
 * Dismisses open grouped duplicate-settlement cards whose order no longer has
 * live grouped candidates or whose live digest moved to a newer version.
 */
export async function dismissStaleGroupedDuplicateSettlementReviews(
  db: Database,
): Promise<number> {
  const q = repositoryQueries(db);
  const openRows = await q
    .select({
      id: needsYouQuestion.id,
      dedupeKey: needsYouQuestion.dedupeKey,
      primaryEntityId: needsYouQuestion.primaryEntityId,
    })
    .from(needsYouQuestion)
    .where(
      and(
        eq(needsYouQuestion.status, needsYouQuestionStatus.enum.open),
        like(needsYouQuestion.dedupeKey, `${GROUPED_DUPLICATE_DEDUPE_PREFIX}%`),
      ),
    );
  if (openRows.length === 0) return 0;

  const liveGroups = await findUnsettledOrdersWithBankDuplicatesDetailed(db);
  const expectedKeyByOrder = new Map(
    liveGroups.map((group) => [
      group.orderUuid,
      groupedDuplicateDedupeKey(group.orderUuid, group.item.reviewDigest),
    ]),
  );
  const staleIds = openRows
    .filter(
      (row) => expectedKeyByOrder.get(row.primaryEntityId) !== row.dedupeKey,
    )
    .map((row) => row.id);
  return dismissOpenNeedsYouByIds(db, staleIds);
}

/**
 * Materializes or refreshes grouped duplicate-settlement review cards for any
 * unsettled itemized order that references `lumpPurchaseId` as a candidate.
 */
export async function materializeGroupedDuplicateReviewsForLump(
  tx: Database,
  lumpPurchaseId: string,
): Promise<void> {
  const groups = await findUnsettledOrdersWithBankDuplicatesDetailed(tx);
  for (const group of groups) {
    const referencesLump =
      [...group.lumpUuidsByShortcode.values()].includes(lumpPurchaseId) ||
      group.overflowLumps.some((lump) => lump.id === lumpPurchaseId);
    if (referencesLump) {
      await openGroupedDuplicateSettlementReview(tx, group.orderUuid, {
        group,
      });
    }
  }
}

async function filterEmptyOrderOfferedCandidates(
  tx: Database,
  group: GroupedDuplicateSettlementResult,
  config?: GroupedDuplicateSettlementConfig,
) {
  const { item } = group;
  const corroboratedCandidates = item.candidates.filter((candidate) =>
    candidate.evidenceReasons.includes("order_corroborated"),
  );
  const otherCandidates = item.candidates.filter(
    (candidate) => !candidate.evidenceReasons.includes("order_corroborated"),
  );
  const rehearsalPassed = new Set<string>();
  let corroboratedBlocked = false;
  for (const candidate of corroboratedCandidates) {
    if (await wouldReconcile(tx, group, candidate.candidateKey, { config })) {
      rehearsalPassed.add(candidate.candidateKey);
    } else {
      corroboratedBlocked = true;
    }
  }
  // If a corroborated candidate is blocked from folding, never silently
  // promote weaker uncorroborated charges in its place.
  if (!corroboratedBlocked) {
    for (const candidate of otherCandidates) {
      if (
        await wouldReconcile(tx, group, candidate.candidateKey, {
          corroboratedAlternativesVerified: true,
          config,
        })
      ) {
        rehearsalPassed.add(candidate.candidateKey);
      }
    }
  }
  return {
    offeredCandidates: item.candidates.filter((candidate) =>
      rehearsalPassed.has(candidate.candidateKey),
    ),
    corroboratedBlocked,
  };
}

async function resolveOrderMemberPartyId(
  tx: Database,
  orderUuid: string,
): Promise<LedgerPartyId | null> {
  const [orderHeader] = await repositoryQueries(tx)
    .select({
      purchaserOverrideId: purchase.purchaserOverrideId,
      vendorAccountId: purchase.vendorAccountId,
    })
    .from(purchase)
    .where(
      and(
        eq(purchase.id, parseEntityId("purchase", orderUuid)),
        notDeleted(purchase),
      ),
    )
    .limit(1);
  if (orderHeader?.purchaserOverrideId) return orderHeader.purchaserOverrideId;
  if (!orderHeader?.vendorAccountId) return null;
  const owners = await loadVendorAccountOwners(tx, [
    orderHeader.vendorAccountId,
  ]);
  return owners.get(orderHeader.vendorAccountId) ?? null;
}

/**
 * Opens or refreshes a digest-validated `NeedsYouQuestion` for an unsettled or
 * partially settled order Purchase with grouped duplicate-settlement candidates.
 * Uses a graph-scoped dedupe key so materially new candidate graphs can open a
 * fresh review while answered/dismissed identical graphs stay quiet. Offers
 * final-receipt retrieval, evidence-backed reconciliation (for exact-capacity
 * candidates only — never manufacturing USD adjustments), per-group keep
 * distinct (when multiple candidates exist), and keep all distinct.
 */
export async function openGroupedDuplicateSettlementReview(
  tx: Database,
  orderPurchaseId: string,
  options?: {
    config?: GroupedDuplicateSettlementConfig;
    probe?: boolean;
    /** The order's group, when the caller has just read them all. */
    group?: GroupedDuplicateSettlementResult;
  },
): Promise<GroupedDuplicateSettlementReviewResult> {
  const group =
    options?.group ??
    (
      await findUnsettledOrdersWithBankDuplicatesDetailed(tx, {
        orderPurchaseId,
        config: options?.config,
      })
    )[0];
  if (!group) {
    if (!options?.probe) {
      await dismissOpenGroupedDuplicateReviewsForOrder(tx, orderPurchaseId);
    }
    return { kind: "noop", reason: "no_duplicate_settlement_candidates" };
  }
  const { item } = group;
  const dedupeKey = groupedDuplicateDedupeKey(
    group.orderUuid,
    item.reviewDigest,
  );

  let offeredCandidates = item.candidates;
  let corroboratedBlocked = false;
  if (group.isEmpty) {
    const filtered = await filterEmptyOrderOfferedCandidates(
      tx,
      group,
      options?.config,
    );
    offeredCandidates = filtered.offeredCandidates;
    corroboratedBlocked = filtered.corroboratedBlocked;
    if (!offeredCandidates.length) {
      if (!options?.probe) {
        await deleteOpenGroupedDuplicateReviewsForOrder(tx, orderPurchaseId);
      }
      return { kind: "noop", reason: "no_duplicate_settlement_candidates" };
    }
  }

  const offeredSubsetOverflow = corroboratedBlocked
    ? false
    : item.subsetSearchOverflow;
  const offeredCompetingCount =
    offeredCandidates.length === item.candidates.length && !corroboratedBlocked
      ? item.competingCandidateCount
      : offeredCandidates.length;
  const offeredAmbiguityReasons = summarizeAmbiguity(
    offeredCandidates,
    offeredCompetingCount,
    offeredSubsetOverflow,
  );

  const result = {
    kind: "review_opened" as const,
    orderPurchaseId: group.orderUuid,
    reviewDigest: item.reviewDigest,
    dedupeKey,
    candidateCount: offeredCandidates.length,
    offeredCandidateKeys: offeredCandidates.map(
      (candidate) => candidate.candidateKey,
    ),
    subsetSearchOverflow: offeredSubsetOverflow,
  };
  if (options?.probe) return { ...result, opened: false };

  const singleCorroboratedEmptyMatch =
    group.isEmpty &&
    offeredCandidates.length === 1 &&
    offeredCandidates[0]!.evidenceReasons.includes("order_corroborated");
  const unrankedActions =
    (group.isEmpty && !singleCorroboratedEmptyMatch) ||
    offeredCandidates.length > 1;

  const memberPartyId = await resolveOrderMemberPartyId(tx, group.orderUuid);
  const { candidateRecords, actions } = buildGroupedDuplicateReviewActions(
    group,
    offeredCandidates,
  );

  await dismissOpenGroupedDuplicateReviewsForOrder(
    tx,
    group.orderUuid,
    dedupeKey,
  );
  const upserted = await upsertNeedsYouQuestion(tx, {
    dedupeKey,
    clusterKey: `${GROUPED_DUPLICATE_DEDUPE_PREFIX}${group.orderUuid}`,
    kind: "duplicate_or_conflict",
    primaryEntity: "purchase",
    primaryEntityId: group.orderUuid,
    primaryShortcode: item.orderPurchaseId,
    memberPartyId,
    prompt: item.description,
    actions,
    metadata: {
      duplicateSettlementReviewKey: item.reviewDigest,
      orderTotalMinor: item.orderTotalMinor,
      settledMinor: item.settledMinor,
      remainingCapacityMinor: item.remainingCapacityMinor,
      isPartiallySettled: item.isPartiallySettled,
      subsetSearchOverflow: offeredSubsetOverflow,
      ambiguityReasons: offeredAmbiguityReasons,
      ...(unrankedActions ? { unrankedActions: true } : {}),
      candidates: candidateRecords,
      candidateGroups: offeredCandidates,
    },
  });

  return { ...result, opened: upserted !== null };
}

type ReviewAction = Parameters<
  typeof upsertNeedsYouQuestion
>[1]["actions"][number];

function collectGroupedCandidateRecords(
  group: GroupedDuplicateSettlementResult,
  offeredCandidates: GroupedDuplicateSettlementResult["item"]["candidates"],
) {
  const { lumpUuidsByShortcode, overflowLumps } = group;
  const uniqueLumps = new Map<
    string,
    { entity: "purchase"; id: string; shortcode: string; label: string }
  >();
  const addLump = (
    id: string,
    shortcode: string,
    lump: { vendorName: string; amountMinor: number; date: string },
  ) => {
    if (uniqueLumps.has(id)) return;
    uniqueLumps.set(id, {
      entity: "purchase",
      id,
      shortcode,
      label: `${lump.vendorName} · ${formatCurrency(lump.amountMinor / 100, 2, { fixedCents: true })} · ${lump.date}`,
    });
  };
  for (const candidate of offeredCandidates) {
    for (const lump of candidate.lumps) {
      const uuid = lumpUuidsByShortcode.get(lump.purchaseId);
      if (uuid) addLump(uuid, lump.purchaseId, lump);
    }
  }
  // An empty order's member refuses only what the card shows.
  if (!group.isEmpty) {
    for (const lump of overflowLumps) addLump(lump.id, lump.shortcode, lump);
  }
  return [...uniqueLumps.values()].toSorted((a, b) =>
    a.shortcode.localeCompare(b.shortcode),
  );
}

function formatEmptyOrderPaidByLabel(
  candidate: GroupedDuplicateSettlementResult["item"]["candidates"][number],
  orderTotalMinor: number | null,
) {
  const { bankTotalMinor, lumps, evidenceReasons } = candidate;
  const base = `Paid by ${formatCurrency(bankTotalMinor / 100, 2, { fixedCents: true })} on ${lumps[0]!.date}`;
  if (evidenceReasons.includes("exact_amount")) {
    return `${base}, the total in its mail`;
  }
  if (
    evidenceReasons.includes("order_corroborated") &&
    orderTotalMinor !== null &&
    bankTotalMinor !== orderTotalMinor
  ) {
    return `${base} (mail says ${formatCurrency(orderTotalMinor / 100, 2, { fixedCents: true })})`;
  }
  if (evidenceReasons.includes("order_corroborated")) {
    return `${base}, matching this order`;
  }
  return base;
}

function resolveGroupLumpUuids(
  lumpUuidsByShortcode: ReadonlyMap<string, string>,
  bankPurchaseIds: readonly string[],
) {
  return bankPurchaseIds.flatMap((code) => {
    const uuid = lumpUuidsByShortcode.get(code);
    return uuid ? [uuid] : [];
  });
}

function buildReconcileCandidateActions(
  group: GroupedDuplicateSettlementResult,
  offeredCandidates: GroupedDuplicateSettlementResult["item"]["candidates"],
): ReviewAction[] {
  const { item, lumpUuidsByShortcode } = group;
  const paidBy = (
    candidate: GroupedDuplicateSettlementResult["item"]["candidates"][number],
  ) => formatEmptyOrderPaidByLabel(candidate, item.orderTotalMinor);
  const equals = countBy(offeredCandidates, paidBy);
  const actions: ReviewAction[] = [];

  for (const candidate of offeredCandidates) {
    if (candidate.signedDeltaMinor !== 0) continue;
    const lumpUuids = resolveGroupLumpUuids(
      lumpUuidsByShortcode,
      candidate.bankPurchaseIds,
    );
    if (lumpUuids.length !== candidate.bankPurchaseIds.length) continue;
    const codes = candidate.bankPurchaseIds.join(" + ");
    let label: string;
    if (group.isEmpty) {
      const paidByLabel = paidBy(candidate);
      label = `${paidByLabel}${equals[paidByLabel]! > 1 ? ` (${codes})` : ""}`;
    } else if (candidate.requiresNonConfirmingMerchant) {
      label = `Link cross-vendor ${codes} (keep Vendors separate)`;
    } else if (candidate.isMultiLump) {
      label = `Reconcile ${candidate.bankPurchaseIds.length} lumps (${codes})`;
    } else {
      label = `Reconcile with ${codes}`;
    }
    actions.push({
      id: `reconcile:${candidate.candidateKey}:${item.reviewDigest}`,
      kind: "merge_same",
      label,
      payload: {
        secondaryEntity: "purchase",
        secondaryId: lumpUuids[0]!,
        secondaryShortcode: candidate.bankPurchaseIds[0]!,
        candidateKey: candidate.candidateKey,
        candidatePurchaseIds: lumpUuids,
        candidateShortcodes: candidate.bankPurchaseIds,
        requiresNonConfirmingMerchant: candidate.requiresNonConfirmingMerchant,
        reviewDigest: item.reviewDigest,
      },
    });
  }
  return actions;
}

function buildKeepDistinctActions(
  group: GroupedDuplicateSettlementResult,
  offeredCandidates: GroupedDuplicateSettlementResult["item"]["candidates"],
  allLumpUuids: readonly string[],
): ReviewAction[] {
  const { item, lumpUuidsByShortcode, overflowLumps } = group;
  const actions: ReviewAction[] = [];
  const offerPerGroupDistinct =
    !group.isEmpty &&
    (offeredCandidates.length >= 2 ||
      (offeredCandidates.length === 1 && overflowLumps.length > 0));
  if (offerPerGroupDistinct) {
    for (const candidate of offeredCandidates) {
      const lumpUuids = resolveGroupLumpUuids(
        lumpUuidsByShortcode,
        candidate.bankPurchaseIds,
      );
      if (lumpUuids.length === 0) continue;
      const codes = candidate.bankPurchaseIds.join(" + ");
      actions.push({
        id: `distinct:${candidate.candidateKey}:${item.reviewDigest}`,
        kind: "keep_distinct",
        label: `Keep ${codes} distinct`,
        payload: {
          candidateIds: lumpUuids,
          candidateKey: candidate.candidateKey,
          reviewDigest: item.reviewDigest,
        },
      });
    }
  }

  if (allLumpUuids.length > 0) {
    const offeredTag = digestValue(
      offeredCandidates
        .map((candidate) => candidate.candidateKey)
        .toSorted((a, b) => a.localeCompare(b)),
    ).slice(0, 12);
    const label = group.isEmpty
      ? "None of these"
      : offerPerGroupDistinct || allLumpUuids.length > 1
        ? "Keep all distinct"
        : "Keep distinct";
    actions.push({
      id: `distinct:${group.orderUuid}:${item.reviewDigest}:${offeredTag}`,
      kind: "keep_distinct",
      label,
      payload: {
        candidateIds: [...allLumpUuids],
        reviewDigest: item.reviewDigest,
      },
    });
  }
  return actions;
}

/**
 * Pure builder for grouped duplicate-settlement `NeedsYouQuestion` actions and
 * candidate record metadata. Offers per-group `Keep <codes> distinct` whenever
 * >= 2 enumerated groups compete OR 1 enumerated group coexists with overflow
 * lumps, alongside `"Keep all distinct"` (or `"Keep distinct"` for a single
 * non-overflow lump).
 */
export function buildGroupedDuplicateReviewActions(
  group: GroupedDuplicateSettlementResult,
  offeredCandidates = group.item.candidates,
): {
  candidateRecords: {
    entity: "purchase";
    id: string;
    shortcode: string;
    label: string;
  }[];
  actions: [...Parameters<typeof upsertNeedsYouQuestion>[1]["actions"]];
} {
  const { item } = group;
  const candidateRecords = collectGroupedCandidateRecords(
    group,
    offeredCandidates,
  );
  const allLumpUuids = candidateRecords.map((c) => c.id);

  const actions: ReviewAction[] = group.isEmpty
    ? []
    : [
        {
          id: `receipt:${group.orderUuid}:${item.reviewDigest}`,
          kind: "upload_evidence",
          label: "Retrieve final receipt",
          payload: {
            orderPurchaseId: item.orderPurchaseId,
            reviewDigest: item.reviewDigest,
          },
        },
      ];
  actions.push(
    ...buildReconcileCandidateActions(group, offeredCandidates),
    ...buildKeepDistinctActions(group, offeredCandidates, allLumpUuids),
  );

  return { candidateRecords, actions };
}

/** Keep a line in the outing it is in, before another Purchase takes it over. */
async function pinEffectiveOuting(
  tx: DrizzleTransaction,
  expenseId: ExpenseId,
  order: Pick<typeof purchase.$inferSelect, "defaultOutingId">,
) {
  const isLine = eq(expense.id, expenseId);
  const [line] = await tx
    .select({ outingId: effectiveExpenseOutingSql() })
    .from(expense)
    .where(isLine);
  if (line?.outingId)
    await updatePurchaseEventWhere(tx, "expense", line, isLine);
  else if (order.defaultOutingId)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "This order belongs to an outing and the charge does not. Give the charge the same outing first.",
    );
}

/** Whether records that no undo here could put back name these Purchases. */
export async function hasUnsupportedDonorDependencies(
  tx: Database,
  lumpIds: readonly PurchaseId[],
  lumpExpenseIds: readonly ExpenseId[],
  options?: {
    allowDonorShipments?: boolean;
    retiringCreatedOrder?: { ownedExternalIds: readonly string[] };
  },
): Promise<boolean> {
  const q = repositoryQueries(tx);
  const retiring = options?.retiringCreatedOrder;
  const linkedIds = retiring ? [...lumpIds, ...lumpExpenseIds] : [...lumpIds];
  const [
    donorShipments,
    donorShopOrders,
    donorImportOrders,
    donorInventory,
    donorExpenseOffsets,
    donorEntityLinks,
    donorExternalIds,
    donorPaymentEvidence,
    donorUtilityBills,
    otherLiveExpenses,
  ] = await Promise.all([
    options?.allowDonorShipments
      ? []
      : q
          .select({ purchaseId: shipment.purchaseId })
          .from(shipment)
          .where(
            and(
              inArray(shipment.purchaseId, [...lumpIds]),
              notDeleted(shipment),
            ),
          )
          .limit(1),
    q
      .select({ linkedPurchaseId: shopOrder.linkedPurchaseId })
      .from(shopOrder)
      .where(
        and(
          inArray(shopOrder.linkedPurchaseId, [...lumpIds]),
          notDeleted(shopOrder),
        ),
      )
      .limit(1),
    q
      .select({ purchaseId: importSourceOrder.purchaseId })
      .from(importSourceOrder)
      .where(
        and(
          inArray(importSourceOrder.purchaseId, [...lumpIds]),
          notDeleted(importSourceOrder),
        ),
      )
      .limit(1),
    q
      .select({ id: inventoryEntry.id })
      .from(inventoryEntry)
      .where(
        and(
          notDeleted(inventoryEntry),
          or(
            inArray(inventoryEntry.sourcePurchaseId, [...lumpIds]),
            inArray(inventoryEntry.sourceExpenseId, [...lumpExpenseIds]),
          ),
        ),
      )
      .limit(1),
    lumpExpenseIds.length > 0
      ? q
          .select({ offsetsExpenseId: expense.offsetsExpenseId })
          .from(expense)
          .where(
            and(
              inArray(expense.offsetsExpenseId, [...lumpExpenseIds]),
              notDeleted(expense),
            ),
          )
          .limit(1)
      : [],
    q
      .select({ fromEntityId: entityLink.fromEntityId })
      .from(entityLink)
      .where(
        and(
          retiring
            ? or(
                inArray(entityLink.fromEntityId, linkedIds),
                inArray(entityLink.toEntityId, linkedIds),
              )
            : inArray(entityLink.fromEntityId, linkedIds),
          notDeleted(entityLink),
        ),
      )
      .limit(1),
    q
      .select({ entityId: entityExternalId.entityId })
      .from(entityExternalId)
      .where(
        and(
          inArray(entityExternalId.entityId, linkedIds),
          retiring?.ownedExternalIds.length
            ? notInArray(entityExternalId.id, [...retiring.ownedExternalIds])
            : undefined,
          notDeleted(entityExternalId),
        ),
      )
      .limit(1),
    q
      .select({ purchaseId: purchasePaymentEvidence.purchaseId })
      .from(purchasePaymentEvidence)
      .where(
        and(
          inArray(purchasePaymentEvidence.purchaseId, [...lumpIds]),
          notDeleted(purchasePaymentEvidence),
        ),
      )
      .limit(1),
    q
      .select({ purchaseId: utilityBill.purchaseId })
      .from(utilityBill)
      .where(inArray(utilityBill.purchaseId, [...lumpIds]))
      .limit(1),
    retiring
      ? q
          .select({ id: expense.id })
          .from(expense)
          .where(
            and(
              inArray(expense.purchaseId, [...lumpIds]),
              notDeleted(expense),
              lumpExpenseIds.length
                ? notInArray(expense.id, [...lumpExpenseIds])
                : undefined,
            ),
          )
          .limit(1)
      : [],
  ]);
  return (
    donorShipments.length > 0 ||
    donorShopOrders.length > 0 ||
    donorImportOrders.length > 0 ||
    donorInventory.length > 0 ||
    donorExpenseOffsets.length > 0 ||
    donorEntityLinks.length > 0 ||
    donorExternalIds.length > 0 ||
    donorPaymentEvidence.length > 0 ||
    donorUtilityBills.length > 0 ||
    otherLiveExpenses.length > 0
  );
}

/**
 * Validate donor shipments before an empty-order fold moves them onto the order:
 * reject contradictory order numbers, incompatible source ownership, explicit
 * member purchaseId assignments, or expense-backed ShipmentItem rows that do not
 * travel with the donor's expense.
 */
async function validateDonorShipmentsForEmptyOrderFold(
  tx: Database,
  orderRow: typeof purchase.$inferSelect,
  lumpIds: readonly PurchaseId[],
  lumpExpenseIdsByPurchase: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<(typeof shipment.$inferSelect)[]> {
  const q = repositoryQueries(tx);
  const rows = await q
    .select()
    .from(shipment)
    .where(
      and(inArray(shipment.purchaseId, [...lumpIds]), notDeleted(shipment)),
    )
    .orderBy(asc(shipment.id));
  if (rows.length === 0) return [];

  const orderKey = orderRow.orderId ? normalizeOrderKey(orderRow.orderId) : "";
  const shipmentSubjects = rows.map((row) => `shipment:${row.id}`);
  const [memberAssignments, items] = await Promise.all([
    q
      .select({ id: decisionCurrentState.decisionId })
      .from(decisionCurrentState)
      .where(
        and(
          inArray(decisionCurrentState.subject, shipmentSubjects),
          eq(decisionCurrentState.channel, "assignment"),
          eq(decisionCurrentState.field, "purchaseId"),
          eq(decisionCurrentState.kind, "set"),
          eq(decisionCurrentState.actorKind, "member"),
        ),
      )
      .limit(1),
    q
      .select({
        shipmentId: shipmentItem.shipmentId,
        expenseId: shipmentItem.expenseId,
      })
      .from(shipmentItem)
      .where(
        and(
          inArray(
            shipmentItem.shipmentId,
            rows.map((row) => row.id),
          ),
          isNotNull(shipmentItem.expenseId),
        ),
      ),
  ]);

  if (memberAssignments.length > 0) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A candidate shipment has an explicit member purchase assignment and cannot be folded here.",
    );
  }

  const itemsByShipment = groupRows(items, "shipmentId");

  for (const row of rows) {
    if (
      row.orderId &&
      orderKey &&
      normalizeOrderKey(row.orderId) !== orderKey
    ) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "A candidate shipment carries a different order number and cannot be folded into this order.",
      );
    }
    await assertMemberShipmentAssociation(tx, row, orderRow.id);
    const movingExpenses = row.purchaseId
      ? lumpExpenseIdsByPurchase.get(row.purchaseId)
      : undefined;
    for (const item of itemsByShipment.get(row.id) ?? []) {
      if (!movingExpenses?.has(item.expenseId!)) {
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "A candidate shipment item references an expense outside the folded charge.",
        );
      }
    }
  }

  return rows;
}

async function prepareDonorShipmentsForFold(
  tx: Database,
  isEmptyOrder: boolean,
  orderRow: typeof purchase.$inferSelect,
  lumpIds: readonly PurchaseId[],
  lumpExpenses: readonly { id: ExpenseId; purchaseId: PurchaseId | null }[],
): Promise<(typeof shipment.$inferSelect)[]> {
  if (!isEmptyOrder) return [];
  const byPurchase = new Map<string, Set<string>>();
  for (const exp of lumpExpenses) {
    if (!exp.purchaseId) continue;
    const set = byPurchase.get(exp.purchaseId) ?? new Set();
    set.add(exp.id);
    byPurchase.set(exp.purchaseId, set);
  }
  return validateDonorShipmentsForEmptyOrderFold(
    tx,
    orderRow,
    lumpIds,
    byPurchase,
  );
}

type GroupedReconcileInput = {
  orderPurchaseId: string;
  candidateKey: string;
  expectedReviewDigest: string;
  config?: GroupedDuplicateSettlementConfig;
};

type ValidatedGroupedDonor = {
  lumpRow: typeof purchase.$inferSelect;
  soleExpense: typeof expense.$inferSelect;
  soleAlloc: typeof financialTransactionAllocation.$inferSelect;
  linkedTx: typeof financialTransaction.$inferSelect;
};

function validateSingleGroupedDonor(
  lumpId: PurchaseId,
  ctx: {
    orderId: PurchaseId;
    orderRow: typeof purchase.$inferSelect;
    lumpRowsById: ReadonlyMap<PurchaseId, typeof purchase.$inferSelect>;
    distinctPairs: ReadonlySet<string>;
    lumpAllocs: readonly (typeof financialTransactionAllocation.$inferSelect)[];
    lumpExpenses: readonly (typeof expense.$inferSelect)[];
    orderTxIds: ReadonlySet<string>;
    txById: ReadonlyMap<string, typeof financialTransaction.$inferSelect>;
    accountDeletedById: ReadonlyMap<string, boolean>;
    txAllocStats: ReadonlyMap<string, { count: number; totalMinor: bigint }>;
    isEmptyOrder: boolean;
    protectedExpenseIds: ReadonlySet<string>;
  },
): ValidatedGroupedDonor {
  const {
    orderId,
    orderRow,
    lumpRowsById,
    distinctPairs,
    lumpAllocs,
    lumpExpenses,
    orderTxIds,
    txById,
    accountDeletedById,
    txAllocStats,
    isEmptyOrder,
    protectedExpenseIds,
  } = ctx;
  const lumpRow = lumpRowsById.get(lumpId)!;
  if (
    lumpRow.orderId !== null ||
    lumpRow.lifecycleDisposition === "cancelled"
  ) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Candidate ${lumpRow.shortcode} is no longer a replaceable bank lump.`,
    );
  }
  if (distinctPairs.has(purchasePairKey(orderId, lumpId))) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Candidate ${lumpRow.shortcode} is marked distinct from ${orderRow.shortcode}.`,
    );
  }

  const ownAllocs = lumpAllocs.filter((row) => row.purchaseId === lumpId);
  if (ownAllocs.length !== 1) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Candidate ${lumpRow.shortcode} must hold exactly one live settlement allocation.`,
    );
  }
  const soleAlloc = ownAllocs[0]!;
  if (soleAlloc.amountMinor <= 0n) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Candidate ${lumpRow.shortcode} must hold a positive purchase allocation.`,
    );
  }
  if (distinctPairs.has(txPurchasePairKey(soleAlloc.transactionId, orderId))) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Transaction on ${lumpRow.shortcode} is marked distinct from ${orderRow.shortcode}.`,
    );
  }
  if (orderTxIds.has(soleAlloc.transactionId)) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Transaction on ${lumpRow.shortcode} is already allocated to ${orderRow.shortcode}.`,
    );
  }

  const linkedTx = txById.get(soleAlloc.transactionId);
  if (
    !linkedTx ||
    linkedTx.deletedAt !== null ||
    accountDeletedById.get(linkedTx.accountId) !== false ||
    !countsAsPosted(linkedTx) ||
    linkedTx.kind !== "purchase" ||
    linkedTx.ledgerTransferId !== null ||
    linkedTx.amount <= 0n ||
    linkedTx.amount !== soleAlloc.amountMinor
  ) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Candidate ${lumpRow.shortcode} is not backed by a single live posted purchase transaction.`,
    );
  }
  const txStats = txAllocStats.get(linkedTx.id);
  if (
    !txStats ||
    txStats.count !== 1 ||
    txStats.totalMinor !== linkedTx.amount
  ) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Transaction ${linkedTx.shortcode} on ${lumpRow.shortcode} is split across another Purchase.`,
    );
  }

  const ownExpenses = lumpExpenses.filter((row) => row.purchaseId === lumpId);
  if (
    ownExpenses.length !== 1 ||
    // An edit moves along with the spending, so an empty order loses none.
    (!isEmptyOrder &&
      !isReplaceableBankLumpPurchase(ownExpenses, protectedExpenseIds))
  ) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Candidate ${lumpRow.shortcode} has edited or non-replaceable expenses.`,
    );
  }
  const soleExpense = ownExpenses[0]!;
  if (
    soleExpense.economicRole !== "vendor" ||
    soleExpense.future ||
    soleExpense.offsetsExpenseId !== null ||
    soleExpense.cost !== soleAlloc.amountMinor ||
    soleExpense.bookingTransactionCode !== linkedTx.shortcode
  ) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Candidate ${lumpRow.shortcode} expense does not match pure bank-lump provenance.`,
    );
  }

  return { lumpRow, soleExpense, soleAlloc, linkedTx };
}

function buildOrderBeforeSnapshot(
  orderRow: typeof purchase.$inferSelect,
): z.infer<typeof groupedReconcileUndoReceiptSchema>["orderBefore"] {
  return {
    vendorAccountId: orderRow.vendorAccountId,
    purchaserOverrideId: orderRow.purchaserOverrideId,
    defaultProjectId: orderRow.defaultProjectId,
    defaultTrade: orderRow.defaultTrade,
    spendingCategoryId: orderRow.spendingCategoryId,
    spendingCategoryOrigin: orderRow.spendingCategoryOrigin,
    itemizationExpectation: orderRow.itemizationExpectation,
    statedTotalMinor:
      orderRow.statedTotal === null ? null : orderRow.statedTotal.toString(),
    displayLabel: orderRow.displayLabel,
    notes: orderRow.notes,
    date: orderRow.date,
    sourceCurrency: orderRow.sourceCurrency,
    sourceStatedTotalMinor: orderRow.sourceStatedTotalMinor,
    fxStatus: orderRow.fxStatus,
    fxRate: orderRow.fxRate,
    fxRateDate: orderRow.fxRateDate,
    pointsAccountId: orderRow.pointsAccountId,
    pointsUsed: orderRow.pointsUsed,
  };
}

async function foldValidatedDonorInTransaction(
  innerTx: DrizzleTransaction,
  innerDb: Database,
  innerQ: ReturnType<typeof repositoryQueries>,
  params: {
    donor: ValidatedGroupedDonor;
    orderId: PurchaseId;
    orderRow: typeof purchase.$inferSelect;
    isEmptyOrder: boolean;
    requiresNonConfirmingMerchant: boolean;
    merchantCtx: Awaited<ReturnType<typeof loadMerchantConfirmationContext>>;
    actor: ActorContext;
    donorAttachments: readonly {
      id: string;
      entityId: string;
      imageId: string;
      documentKind: string | null;
    }[];
    donorEmailLinks: readonly { id: string; purchaseId: string }[];
    donorShipments: readonly (typeof shipment.$inferSelect)[];
    donorExpenseAttributions: readonly { id: string; expenseId: string }[];
    transitiveRedirects: readonly {
      id: string;
      mergedIntoId: string | null;
    }[];
  },
): Promise<
  z.infer<typeof groupedReconcileUndoReceiptSchema>["donors"][number]
> {
  const {
    donor,
    orderId,
    orderRow,
    isEmptyOrder,
    requiresNonConfirmingMerchant,
    merchantCtx,
    actor,
    donorAttachments,
    donorEmailLinks,
    donorShipments,
    donorExpenseAttributions,
    transitiveRedirects,
  } = params;
  const isCrossVendor =
    requiresNonConfirmingMerchant ||
    donor.lumpRow.vendorId !== orderRow.vendorId;
  const nextConfirmsMerchant = await resolveAllocationConfirmsMerchant(
    innerDb,
    {
      merchant: donor.linkedTx.merchant,
      rawDescription: donor.linkedTx.rawDescription,
      targetVendorId: orderRow.vendorId,
      requested: isCrossVendor ? false : donor.soleAlloc.confirmsMerchant,
      context: merchantCtx,
    },
  );
  if (donor.soleAlloc.confirmsMerchant !== nextConfirmsMerchant) {
    await restoreSettlementAllocations(
      innerTx,
      {
        updates: [
          {
            allocationId: donor.soleAlloc.id,
            confirmsMerchant: nextConfirmsMerchant,
          },
        ],
      },
      actor,
    );
  }

  // Retire the donor's replaceable bank-lump Expense before folding so
  // spend is never double-counted, then reuse `foldChargeInto` to
  // preserve member notes, attachments, email links, and merge redirects.
  // Pass `internalStep` for the internal lump-tombstone audit entry so
  // undoing this reconciliation does not falsely flag the restored lump
  // Expense as member-edited.
  // An empty order has no spending of its own, so there it moves.
  if (isEmptyOrder) {
    await pinEffectiveOuting(innerTx, donor.soleExpense.id, orderRow);
  } else {
    await retireMatchingBankLumpBeforeFold(
      innerDb,
      orderId,
      donor.lumpRow.id,
      internalStep(actor),
      { matchTotalMinor: donor.soleAlloc.amountMinor },
    );
  }
  const remainingDonorExpenses = await innerQ
    .select({ id: expense.id })
    .from(expense)
    .where(and(eq(expense.purchaseId, donor.lumpRow.id), notDeleted(expense)))
    .limit(1);
  if (!isEmptyOrder && remainingDonorExpenses.length > 0) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Candidate ${donor.lumpRow.shortcode} still has a live expense before fold.`,
    );
  }

  await foldChargeInto(
    innerTx,
    donor.lumpRow.id,
    orderId,
    isEmptyOrder ? internalStep(actor) : actor,
  );

  await dismissNeedsYouForRecord(
    innerDb,
    "financialTransaction",
    donor.linkedTx.id,
  );
  await dismissNeedsYouForRecord(innerDb, "purchase", donor.lumpRow.id, {
    includeAlerts: true,
    includeMissingFacts: true,
  });

  const [subject, other] = [
    `purchase:${orderId}`,
    `purchase:${donor.lumpRow.id}`,
  ].sort();
  const [writtenIdentityDecision] = await innerQ
    .insert(decision)
    .values({
      channel: "identity",
      subject: subject!,
      slot: other!,
      field: other!,
      kind: "same",
      ...decisionActor(actor),
      other: other!,
    })
    .returning({ id: decision.id });

  const ownAttachments = donorAttachments.filter(
    (row) => row.entityId === donor.lumpRow.id,
  );
  const ownEmailLinks = donorEmailLinks.filter(
    (row) => row.purchaseId === donor.lumpRow.id,
  );
  const ownShipments = donorShipments.filter(
    (row) => row.purchaseId === donor.lumpRow.id,
  );
  const ownExpenseAttributions = donorExpenseAttributions.filter(
    (row) => row.expenseId === donor.soleExpense.id,
  );
  const ownTransitiveRedirects = transitiveRedirects.filter(
    (row) => row.mergedIntoId === donor.lumpRow.id,
  );

  return {
    lumpId: donor.lumpRow.id,
    lumpShortcode: donor.lumpRow.shortcode,
    expenseId: donor.soleExpense.id,
    expenseAttributionIds: ownExpenseAttributions.map((row) => row.id),
    allocationId: donor.soleAlloc.id,
    transactionId: donor.linkedTx.id,
    originalConfirmsMerchant: donor.soleAlloc.confirmsMerchant,
    nextConfirmsMerchant,
    amountMinor: donor.soleAlloc.amountMinor.toString(),
    attachmentIds: ownAttachments.map((row) => row.id),
    attachmentImageIds: ownAttachments.map((row) => row.imageId),
    emailLinkIds: ownEmailLinks.map((row) => row.id),
    ...(ownShipments.length > 0
      ? { shipmentIds: ownShipments.map((row) => row.id) }
      : {}),
    redirectedEntityIds: ownTransitiveRedirects.map((row) => row.id),
    identityDecisionId: writtenIdentityDecision!.id,
  };
}

/**
 * Applies a digest-validated grouped duplicate-settlement reconciliation under
 * the money lock and transaction.
 *
 * Re-verifies full money-graph digest, authoritative `availableSpendingMinor`
 * survivor capacity, single-transaction unsplit positive posted `purchase`
 * donors with pure bank-lump provenance and no `distinct` decisions, folds
 * donors via `purchase-fold.ts` (preserving member notes, attachments, and
 * email links while refusing unsupported donor dependencies), applies the
 * centralized `confirmsMerchant` policy, and records a dependency-tested undo
 * receipt.
 */
export async function applyGroupedDuplicateSettlementReconcile(
  db: Database,
  actor: ActorContext,
  input: GroupedReconcileInput,
) {
  return reconcileGroupedDuplicateInternal(db, actor, input);
}

async function reconcileGroupedDuplicateInternal(
  db: Database,
  actor: ActorContext,
  input: GroupedReconcileInput,
  internalOptions?: { corroboratedAlternativesVerified?: boolean },
): Promise<{
  reconcileId: string;
  orderPurchaseId: PurchaseId;
  orderShortcode: string;
  reconciledBankPurchaseIds: string[];
  transferredAllocations: number;
  confirmsMerchant: boolean;
}> {
  return withMoneyLock(db, async (tx) => {
    const { liveGroup, candidate } = await resolveLiveGroupedCandidate(
      tx,
      input,
    );
    await assertNoBlockedCorroboratedAlternative(
      tx,
      liveGroup,
      candidate,
      internalOptions?.corroboratedAlternativesVerified,
      input.config,
    );

    const orderId = parseEntityId("purchase", liveGroup.orderUuid);
    const lumpIds = resolveCandidateLumpIds(liveGroup, candidate);

    const q = repositoryQueries(tx);
    const [
      livePurchases,
      orderExpenses,
      lumpExpenses,
      orderAllocs,
      lumpAllocs,
      distinctDecisionRows,
    ] = await Promise.all([
      readPurchases(q, [orderId, ...lumpIds]),
      readExpensesOf(q, [orderId]),
      readExpensesOf(q, lumpIds),
      readAllocationsOf(q, [orderId]),
      readAllocationsOf(q, lumpIds),
      q
        .select({
          subject: decisionCurrentState.subject,
          other: decisionCurrentState.other,
        })
        .from(decisionCurrentState)
        .where(
          and(
            eq(decisionCurrentState.channel, "identity"),
            eq(decisionCurrentState.kind, "distinct"),
            isNotNull(decisionCurrentState.other),
            or(
              eq(decisionCurrentState.subject, `purchase:${orderId}`),
              eq(decisionCurrentState.other, `purchase:${orderId}`),
            ),
          ),
        ),
    ]);

    const orderRow = livePurchases.find((row) => row.id === orderId);
    if (!orderRow || orderRow.lifecycleDisposition === "cancelled") {
      throw createAppError(
        "PURCHASE_NOT_FOUND",
        `Order Purchase ${liveGroup.item.orderPurchaseId} is no longer live.`,
      );
    }
    const lumpRowsById = new Map(
      livePurchases
        .filter((row) => row.id !== orderId)
        .map((row) => [row.id, row]),
    );
    if (lumpRowsById.size !== lumpIds.length) {
      throw createAppError(
        "PURCHASE_NOT_FOUND",
        "One or more candidate bank lump Purchases are no longer live.",
      );
    }

    const distinctPairs = new Set(
      distinctDecisionRows.map((row) =>
        row.subject < row.other!
          ? `${row.subject}|${row.other}`
          : `${row.other}|${row.subject}`,
      ),
    );

    const { txById, txAllocStats, accountDeletedById, settlement } =
      await purchaseCapacitySettlementReads(q, [...orderAllocs, ...lumpAllocs]);

    const orderClaimDates = await loadCreditClaimDates(tx, orderExpenses);

    // Recompute authoritative survivor capacity under the money lock.
    const liveCapacity = computeAuthoritativeOrderCapacity({
      purchaseDate: orderRow.date,
      statedTotalMinor: orderRow.statedTotal,
      sourceCurrency: orderRow.sourceCurrency,
      sourceStatedTotalMinor: orderRow.sourceStatedTotalMinor,
      lines: toCapacityLineInputs(orderExpenses, orderClaimDates),
      settlements: orderAllocs.map(settlement),
    });
    const isEmptyOrder = liveGroup.isEmpty;
    if (
      !isEmptyOrder &&
      liveCapacity?.remainingCapacityMinor !==
        liveGroup.item.remainingCapacityMinor
    ) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Order capacity is unavailable or changed before reconciliation.",
      );
    }

    const protectedExpenseIds = await loadProtectedExpenseIds(
      tx,
      lumpExpenses.map((row) => row.id),
    );
    const orderTxIds = new Set(orderAllocs.map((row) => row.transactionId));

    // Member notes, linked documents, attributions and validated empty-order shipments survive the fold.
    if (
      await hasUnsupportedDonorDependencies(
        tx,
        lumpIds,
        lumpExpenses.map((row) => row.id),
        { allowDonorShipments: isEmptyOrder },
      )
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "One or more candidate bank lumps carry unsupported linked dependencies and cannot be folded here.",
      );

    const donorShipments = await prepareDonorShipmentsForFold(
      tx,
      isEmptyOrder,
      orderRow,
      lumpIds,
      lumpExpenses,
    );

    const validatedDonors = lumpIds.map((lumpId) =>
      validateSingleGroupedDonor(lumpId, {
        orderId,
        orderRow,
        lumpRowsById,
        distinctPairs,
        lumpAllocs,
        lumpExpenses,
        orderTxIds,
        txById,
        accountDeletedById,
        txAllocStats,
        isEmptyOrder,
        protectedExpenseIds,
      }),
    );

    const totalMovingMinor = sumMinor(
      validatedDonors.map((donor) => donor.soleAlloc.amountMinor),
    );
    if (
      !isEmptyOrder &&
      totalMovingMinor !== BigInt(liveCapacity!.remainingCapacityMinor)
    ) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Candidate bank lump total no longer matches remaining order capacity.",
      );
    }

    // Snapshot pre-fold survivor metadata, attachments, email links, donor
    // ExpenseAttribution children, and transitive merge redirects for undo.
    const validatedExpenseIds = validatedDonors.map(
      (donor) => donor.soleExpense.id,
    );
    const [
      survivorAttachments,
      donorAttachments,
      donorEmailLinks,
      donorExpenseAttributions,
      transitiveRedirects,
      merchantCtx,
    ] = await Promise.all([
      q
        .select({
          imageId: entityAttachment.imageId,
          documentKind: entityAttachment.documentKind,
        })
        .from(entityAttachment)
        .where(
          and(
            eq(entityAttachment.entityId, orderId),
            notDeleted(entityAttachment),
          ),
        ),
      q
        .select({
          id: entityAttachment.id,
          entityId: entityAttachment.entityId,
          imageId: entityAttachment.imageId,
          documentKind: entityAttachment.documentKind,
        })
        .from(entityAttachment)
        .where(
          and(
            inArray(entityAttachment.entityId, lumpIds),
            notDeleted(entityAttachment),
          ),
        ),
      q
        .select({
          id: emailPurchaseLink.id,
          purchaseId: emailPurchaseLink.purchaseId,
        })
        .from(emailPurchaseLink)
        .where(inArray(emailPurchaseLink.purchaseId, lumpIds)),
      readLiveExpenseAttributionIds(q, validatedExpenseIds),
      q
        .select({
          id: entityIdentity.id,
          mergedIntoId: entityIdentity.mergedIntoId,
        })
        .from(entityIdentity)
        .where(inArray(entityIdentity.mergedIntoId, lumpIds))
        .orderBy(asc(entityIdentity.id)),
      loadMerchantConfirmationContext(tx),
    ]);

    // The fold keeps the order's copy of a shared document, and only its kind.
    if (
      isEmptyOrder &&
      donorAttachments.some(
        ({ imageId, documentKind }) =>
          (documentKind ?? "other") !== "other" &&
          survivorAttachments.some(
            (own) =>
              own.imageId === imageId && own.documentKind !== documentKind,
          ),
      )
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The charge and the order file the same document as different kinds. Give both the same kind first.",
      );

    const orderBefore = buildOrderBeforeSnapshot(orderRow);
    const orderExpenseIds = orderExpenses.map((row) => row.id);
    const orderExpenseAttributionsBefore = await readLiveExpenseAttributionIds(
      q,
      orderExpenseIds,
    );
    const reconcileId = randomUUID();
    const donorReceipts: z.infer<
      typeof groupedReconcileUndoReceiptSchema
    >["donors"] = [];

    const actualConfirmsMerchant = await withTransaction(
      tx,
      async (innerTx) => {
        const innerDb = databaseForTransaction(innerTx);
        const innerQ = repositoryQueries(innerDb);

        const { value: resultingConfirmsMerchant } = await withWriteReceipt(
          innerTx,
          {
            section: GROUPED_DUPLICATE_SECTION,
            entityKind: "purchase",
            survivorId: orderId,
            donorIds: lumpIds,
            actor,
          },
          async (writeReceiptId) => {
            const { purchaseIds: fxPurchaseIds } =
              await collectForeignPurchaseFxSnaps(async () => {
                for (const donor of validatedDonors) {
                  donorReceipts.push(
                    await foldValidatedDonorInTransaction(
                      innerTx,
                      innerDb,
                      innerQ,
                      {
                        donor,
                        orderId,
                        orderRow,
                        isEmptyOrder,
                        requiresNonConfirmingMerchant:
                          candidate.requiresNonConfirmingMerchant,
                        merchantCtx,
                        actor,
                        donorAttachments,
                        donorEmailLinks,
                        donorShipments,
                        donorExpenseAttributions,
                        transitiveRedirects,
                      },
                    ),
                  );
                }
              }, writeReceiptId);

            // Snap foreign-currency FX inside this transaction BEFORE capturing the
            // undo digest so a post-commit FX snap cannot mutate Purchase/Expense
            // rows after `afterDigest` is sealed and self-invalidate undo.
            await snapForeignPurchasesFxInTransaction(
              innerDb,
              fxPurchaseIds,
              internalStep(actor),
            );
            const orderExpensesBefore = await captureFxAffectedSurvivorExpenses(
              innerQ,
              orderExpenses,
              orderExpenseAttributionsBefore,
            );

            await validateProductPolicy(innerTx, { purchaseId: orderId });
            const movedShipmentIds = donorShipments.map((row) => row.id);
            await assertMovedShipmentItemsValid(innerDb, movedShipmentIds);
            await dismissOpenGroupedDuplicateReviewsForOrder(innerDb, orderId);

            // Derive audit and return `confirmsMerchant` from actual resulting rows.
            const movedAllocRows = await innerQ
              .select({
                confirmsMerchant:
                  financialTransactionAllocation.confirmsMerchant,
              })
              .from(financialTransactionAllocation)
              .where(
                and(
                  inArray(
                    financialTransactionAllocation.id,
                    validatedDonors.map((donor) => donor.soleAlloc.id),
                  ),
                  notDeleted(financialTransactionAllocation),
                ),
              );
            const nextConfirmsMerchantResult = movedAllocRows.some(
              (row) => row.confirmsMerchant,
            );

            await logAuditEntry(innerDb, actor, {
              entityKind: "purchase",
              entityId: orderId,
              action: "update",
              changes: {
                mergedFrom: { from: null, to: lumpIds },
                mergeReceiptId: { from: null, to: writeReceiptId },
                reconcileId: { from: null, to: reconcileId },
                reconciledBankLumpIds: {
                  from: null,
                  to: candidate.bankPurchaseIds,
                },
                confirmsMerchant: {
                  from: null,
                  to: nextConfirmsMerchantResult,
                },
              },
            });

            const afterDigest = await computeGroupedReconcileUndoDigest(
              innerDb,
              {
                orderId,
                lumpIds,
                expenseIds: validatedExpenseIds,
                allocationIds: validatedDonors.map(
                  (donor) => donor.soleAlloc.id,
                ),
                transactionIds: validatedDonors.map(
                  (donor) => donor.linkedTx.id,
                ),
                emailLinkIds: donorEmailLinks.map((row) => row.id),
                shipmentIds: movedShipmentIds,
                redirectedEntityIds: transitiveRedirects.map((row) => row.id),
                shared: {
                  retiredSurvivorExpenseIds: orderExpensesBefore
                    .filter((row) => row.retiredByFxSnap)
                    .map((row) => parseEntityId("expense", row.id)),
                },
              },
            );
            const receipt = groupedReconcileUndoReceiptSchema.parse({
              reconcileId,
              mergeReceiptId: writeReceiptId,
              orderPurchaseId: orderId,
              orderShortcode: orderRow.shortcode,
              afterDigest,
              orderBefore,
              ...(orderExpensesBefore.length > 0
                ? { orderExpensesBefore }
                : {}),
              ...(isEmptyOrder && {
                joinedLineBefore: validatedDonors[0]!.soleExpense,
              }),
              survivorExistingImageIds: survivorAttachments.map(
                (row) => row.imageId,
              ),
              donors: donorReceipts,
            });
            await innerQ.insert(decision).values({
              channel: "assignment",
              subject: `purchase:${orderId}`,
              slot: `${GROUPED_DUPLICATE_RECONCILE_SLOT_PREFIX}${reconcileId}`,
              field: DUPLICATE_FOLD_FIELD,
              kind: "set",
              value: receipt,
              ...decisionActor(actor),
            });

            return nextConfirmsMerchantResult;
          },
        );

        await refreshPurchaseReadSnapshots(innerTx, [orderId, ...lumpIds]);
        return resultingConfirmsMerchant;
      },
    );

    return {
      reconcileId,
      orderPurchaseId: orderId,
      orderShortcode: orderRow.shortcode,
      reconciledBankPurchaseIds: [...candidate.bankPurchaseIds],
      transferredAllocations: validatedDonors.length,
      confirmsMerchant: actualConfirmsMerchant,
    };
  });
}

const EXPECTED_REHEARSAL_REFUSAL_REASONS = new Set([
  "CONSTRAINT_VIOLATION",
  "PURCHASE_NOT_FOUND",
  "RECORD_WORK_STALE",
]);

async function resolveLiveGroupedCandidate(
  tx: Database,
  input: GroupedReconcileInput,
) {
  const groups = await findUnsettledOrdersWithBankDuplicatesDetailed(tx, {
    orderPurchaseId: input.orderPurchaseId,
    config: input.config,
  });
  const liveGroup = groups[0];
  if (
    !liveGroup ||
    liveGroup.item.reviewDigest !== input.expectedReviewDigest
  ) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "The duplicate-settlement candidates changed. Refresh before reconciling.",
    );
  }
  const candidate = liveGroup.item.candidates.find(
    (entry) => entry.candidateKey === input.candidateKey,
  );
  if (!candidate) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "The selected duplicate-settlement candidate is no longer available.",
    );
  }
  if (candidate.signedDeltaMinor !== 0) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Cannot reconcile a non-zero USD delta without final receipt evidence. Retrieve the final receipt first or keep the records distinct.",
    );
  }
  return { liveGroup, candidate };
}

function resolveCandidateLumpIds(
  liveGroup: GroupedDuplicateSettlementResult,
  candidate: GroupedDuplicateSettlementResult["item"]["candidates"][number],
): PurchaseId[] {
  return candidate.bankPurchaseIds.map((code) => {
    const uuid = liveGroup.lumpUuidsByShortcode.get(code);
    if (!uuid) {
      throw createAppError(
        "PURCHASE_NOT_FOUND",
        `Candidate bank lump ${code} is no longer live.`,
      );
    }
    return parseEntityId("purchase", uuid);
  });
}

async function assertNoBlockedCorroboratedAlternative(
  tx: Database,
  liveGroup: GroupedDuplicateSettlementResult,
  candidate: GroupedDuplicateSettlementResult["item"]["candidates"][number],
  corroboratedAlternativesVerified?: boolean,
  config?: GroupedDuplicateSettlementConfig,
): Promise<void> {
  if (
    corroboratedAlternativesVerified ||
    !liveGroup.isEmpty ||
    candidate.evidenceReasons.includes("order_corroborated")
  ) {
    return;
  }
  for (const other of liveGroup.item.candidates) {
    if (!other.evidenceReasons.includes("order_corroborated")) continue;
    if (
      !(await wouldReconcile(tx, liveGroup, other.candidateKey, { config }))
    ) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "A charge corroborated for this order cannot fold right now. Resolve that blocker before choosing another charge.",
      );
    }
  }
}

/** Whether a press on this charge would go through: the press itself, rolled
 * back, so a card never offers what the writer refuses. */
async function wouldReconcile(
  db: Database,
  { orderUuid, item }: GroupedDuplicateSettlementResult,
  candidateKey: string,
  options?: {
    corroboratedAlternativesVerified?: boolean;
    config?: GroupedDuplicateSettlementConfig;
  },
): Promise<boolean> {
  const rolledBack = new Error("The rehearsed press is rolled back.");
  try {
    return await withTransaction(db, async (tx): Promise<never> => {
      await reconcileGroupedDuplicateInternal(
        databaseForTransaction(tx),
        systemActor(),
        {
          orderPurchaseId: orderUuid,
          candidateKey,
          expectedReviewDigest: item.reviewDigest,
          config: options?.config,
        },
        options,
      );
      throw rolledBack;
    });
  } catch (error) {
    if (error === rolledBack) return true;
    if (
      error instanceof AppError &&
      EXPECTED_REHEARSAL_REFUSAL_REASONS.has(error.reason)
    )
      return false;
    throw error;
  }
}
