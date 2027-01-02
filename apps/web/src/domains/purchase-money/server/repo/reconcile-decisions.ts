import type { ActorContext } from "@cubby/schemas/context";
import { costTypeSchema, type CostType } from "@cubby/schemas/expense-fields";
import {
  parseEntityId,
  type ExpenseId,
  type LedgerPartyId,
  type PurchaseId,
  type SpendingCategoryId,
} from "@cubby/schemas/identifiers";
import { and, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import { z } from "zod";

import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { purchaseSettlementDirection } from "~/domains/financial-transaction/server/policy/settlement-direction";
import { hasCompleteCancellationOffsets } from "~/domains/purchase-money/server/policy/cancellation-offsets";
import type { BankPurchaseMatchCandidate } from "~/domains/purchase-money/server/policy/order-match";
import { resolveCanonicalEntityId } from "~/domains/purchase-money/server/repo/canonical-entity";
import { loadCreditClaimDates } from "~/domains/purchase-money/server/repo/expense-claim-dates";
import { decisionActor } from "~/domains/purchase-money/server/repo/itemization-undo";
import { refusedPurchases } from "~/domains/purchase-money/server/repo/open-order-charge";
import { loadVendorAccountOwners } from "~/domains/vendor-account/server/repo/vendor-account-owners";
import { vendorNameResolution } from "~/domains/vendor/server/policy/vendor-identity";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { entityIdentity, ledgerSourceClaim } from "~/server/db/retained-tables";
import {
  auditLog,
  expense,
  expenseAttribution,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  purchase,
  spendingCategory,
  vendor,
} from "~/server/db/schema";
import {
  decision,
  decisionCurrentState,
} from "~/server/db/tables/field-provenance";
import {
  resolveEntityIdentity,
  resolveEntityIdentityById,
} from "~/server/entity-kernel/repo/entity-identity";
import {
  collectProtectedExpenseIds,
  loadCapacitySettlementContext,
  toCapacityLineInputs,
} from "~/server/generic/problems/repo/order-settlement-evidence";

import {
  groupRows,
  isIssuerCardFee,
  NON_FINANCIAL_REVISION_FIELDS,
  readAllocationsFrom,
  readAllocationsOf,
  readExpensesOf,
} from "./reconcile-core";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const BANK_BOOKING_BENEFICIARIES = z.array(
  z.object({
    partyId: z.string().nullable(),
    weight: z.number().int().positive(),
  }),
);

export type BankBookingDecisions = {
  purchaseChoice:
    | { kind: "set"; value: string; at: Date; decisionId: string }
    | { kind: "none"; at: Date; decisionId: string }
    | null;
  spendingCategoryId: SpendingCategoryId | null;
  costType?: CostType;
  beneficiaries?: readonly { partyId: LedgerPartyId | null; weight: number }[];
};

export async function resolveLiveEntityId(
  tx: Database,
  expectedKind: "purchase" | "spendingCategory" | "ledgerParty",
  codeOrId: string,
): Promise<string | null> {
  const resolved = UUID_RE.test(codeOrId)
    ? await resolveEntityIdentityById(tx, codeOrId)
    : await resolveEntityIdentity(tx, codeOrId);
  if (resolved.state === "live" && resolved.kind === expectedKind) {
    return resolved.id;
  }
  if (
    resolved.state === "redirected" &&
    resolved.kind === expectedKind &&
    resolved.canonicalDeletedAt === null
  ) {
    return resolved.canonicalId;
  }
  return null;
}

function parseBankBookingPurchaseChoice(
  rawPurchase: typeof decision.$inferSelect | undefined,
): BankBookingDecisions["purchaseChoice"] {
  if (rawPurchase?.kind === "none") {
    return {
      kind: "none",
      at: rawPurchase.at,
      decisionId: rawPurchase.id,
    };
  }
  if (
    rawPurchase?.kind === "set" &&
    typeof rawPurchase.value === "string" &&
    rawPurchase.value.trim().length > 0
  ) {
    return {
      kind: "set",
      value: rawPurchase.value.trim(),
      at: rawPurchase.at,
      decisionId: rawPurchase.id,
    };
  }
  return null;
}

async function resolveBankBookingSpendingCategory(
  tx: Database,
  q: ReturnType<typeof repositoryQueries>,
  rawCategory: typeof decision.$inferSelect | undefined,
): Promise<SpendingCategoryId | null> {
  if (rawCategory?.kind !== "set" || typeof rawCategory.value !== "string") {
    return null;
  }
  const resolvedCat = await resolveLiveEntityId(
    tx,
    "spendingCategory",
    rawCategory.value,
  );
  if (!resolvedCat) return null;
  const [liveCat] = await q
    .select({ id: spendingCategory.id })
    .from(spendingCategory)
    .where(
      and(
        eq(spendingCategory.id, parseEntityId("spendingCategory", resolvedCat)),
        notDeleted(spendingCategory),
      ),
    )
    .limit(1);
  return liveCat?.id ?? null;
}

async function resolveBankBookingBeneficiaries(
  tx: Database,
  rawBeneficiaries: typeof decision.$inferSelect | undefined,
): Promise<BankBookingDecisions["beneficiaries"]> {
  if (rawBeneficiaries?.kind !== "set") return undefined;
  const parsed = BANK_BOOKING_BENEFICIARIES.safeParse(rawBeneficiaries.value);
  if (!parsed.success) return undefined;

  const resolvedShares: {
    partyId: LedgerPartyId | null;
    weight: number;
  }[] = [];
  for (const share of parsed.data) {
    if (share.partyId === null) {
      resolvedShares.push({ partyId: null, weight: share.weight });
      continue;
    }
    const resolvedParty = await resolveLiveEntityId(
      tx,
      "ledgerParty",
      share.partyId,
    );
    if (!resolvedParty) return undefined;
    resolvedShares.push({
      partyId: parseEntityId("ledgerParty", resolvedParty),
      weight: share.weight,
    });
  }
  return resolvedShares;
}

export async function loadBankBookingDecisions(
  tx: Database,
  ftId: string,
): Promise<BankBookingDecisions> {
  const q = repositoryQueries(tx);
  const rows = await q
    .select()
    .from(decision)
    .where(
      and(
        eq(decision.channel, "assignment"),
        or(
          eq(decision.subject, `purchaseEvent:${ftId}`),
          eq(decision.subject, `financialTransaction:${ftId}`),
        ),
        inArray(decision.slot, [
          "purchaseId",
          "spendingCategoryId",
          "costType",
          "beneficiaries",
        ]),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));

  const latest = new Map<string, typeof decision.$inferSelect>();
  for (const row of rows) {
    const slot = row.field ?? row.slot;
    if (!latest.has(slot)) latest.set(slot, row);
  }

  const purchaseChoice = parseBankBookingPurchaseChoice(
    latest.get("purchaseId"),
  );
  const spendingCategoryId = await resolveBankBookingSpendingCategory(
    tx,
    q,
    latest.get("spendingCategoryId"),
  );

  let costType: BankBookingDecisions["costType"];
  const rawCostType = latest.get("costType");
  if (rawCostType?.kind === "set") {
    const parsed = costTypeSchema.safeParse(rawCostType.value);
    if (parsed.success) costType = parsed.data;
  }

  const beneficiaries = await resolveBankBookingBeneficiaries(
    tx,
    latest.get("beneficiaries"),
  );

  return { purchaseChoice, spendingCategoryId, costType, beneficiaries };
}

export async function resolveTransactionVendor(
  tx: Database,
  ft: typeof financialTransaction.$inferSelect,
  account: typeof financialAccount.$inferSelect,
): Promise<typeof vendor.$inferSelect | null> {
  const q = repositoryQueries(tx);
  const decisions = await q
    .select()
    .from(decision)
    .where(
      and(
        eq(decision.channel, "assignment"),
        inArray(decision.slot, ["vendorId", "vendorName"]),
        or(
          eq(decision.subject, `purchaseEvent:${ft.id}`),
          eq(decision.subject, `financialTransaction:${ft.id}`),
        ),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));

  const liveVendors = await q.select().from(vendor).where(notDeleted(vendor));

  const latestVendorId = decisions.find((row) => row.slot === "vendorId");
  const latestVendorName = decisions.find((row) => row.slot === "vendorName");
  const vendorNameIsNewer =
    latestVendorName?.kind === "set" &&
    typeof latestVendorName.value === "string" &&
    latestVendorName.value.trim().length > 0 &&
    latestVendorId?.kind === "set" &&
    latestVendorName.at > latestVendorId.at;

  if (
    !vendorNameIsNewer &&
    latestVendorId?.kind === "set" &&
    typeof latestVendorId.value === "string"
  ) {
    const val = latestVendorId.value;
    const matched = liveVendors.find(
      (v) => v.id === val || v.shortcode === val,
    );
    if (matched) return matched;
  }

  if (
    latestVendorName?.kind === "set" &&
    typeof latestVendorName.value === "string" &&
    latestVendorName.value.trim().length > 0
  ) {
    const resolution = vendorNameResolution(
      liveVendors,
      latestVendorName.value.trim(),
      new Set(),
    );
    // An explicit reviewedVendorName never silently falls back to statement labels.
    return resolution.kind === "match" ? resolution.row : null;
  }

  if (isIssuerCardFee(account, ft) && account.providerVendorId) {
    const issuer = liveVendors.find((v) => v.id === account.providerVendorId);
    if (issuer) return issuer;
  }

  const labels = [ft.merchant, ft.rawDescription].filter(
    (s): s is string => typeof s === "string" && s.trim().length > 0,
  );
  for (const label of labels) {
    const resolution = vendorNameResolution(liveVendors, label, new Set());
    if (resolution.kind === "match") return resolution.row;
  }
  return null;
}

export async function loadPurchaseIdentityDecisions(
  tx: Database,
  subjects: readonly string[],
): Promise<{
  distinctIds: Set<string>;
  sameIds: Set<string>;
  distinctAtById: Map<string, { at: Date; id: string }>;
}> {
  if (subjects.length === 0) {
    return {
      distinctIds: new Set(),
      sameIds: new Set(),
      distinctAtById: new Map(),
    };
  }
  const subjectSet = new Set(subjects);
  const rows = await repositoryQueries(tx)
    .select()
    .from(decision)
    .where(
      and(
        eq(decision.channel, "identity"),
        or(
          inArray(decision.subject, [...subjects]),
          inArray(decision.other, [...subjects]),
        ),
      ),
    )
    .orderBy(desc(decision.at), desc(decision.id));

  const latestByPair = new Map<
    string,
    { kind: string; at: Date; id: string }
  >();
  for (const row of rows) {
    const peer = subjectSet.has(row.subject)
      ? (row.other ?? row.field)
      : row.subject;
    if (!peer || !peer.startsWith("purchase:")) continue;
    const pid = await resolveCanonicalEntityId(
      tx,
      peer.slice("purchase:".length),
    );
    // Merged since then: a Purchase is not distinct from itself.
    if (subjectSet.has(`purchase:${pid}`)) continue;
    if (!latestByPair.has(pid)) {
      latestByPair.set(pid, { kind: row.kind, at: row.at, id: row.id });
    }
  }
  const distinctIds = new Set<string>();
  const sameIds = new Set<string>();
  const distinctAtById = new Map<string, { at: Date; id: string }>();
  for (const [pid, latest] of latestByPair) {
    if (latest.kind === "distinct") {
      distinctIds.add(pid);
      distinctAtById.set(pid, { at: latest.at, id: latest.id });
    } else if (latest.kind === "same") {
      sameIds.add(pid);
    }
  }
  if (sameIds.size) {
    const live = await repositoryQueries(tx)
      .select({ id: purchase.id })
      .from(purchase)
      .where(
        and(
          notDeleted(purchase),
          inArray(
            purchase.id,
            [...sameIds].map((id) => parseEntityId("purchase", id)),
          ),
        ),
      );
    return {
      distinctIds,
      sameIds: new Set(live.map((row) => row.id)),
      distinctAtById,
    };
  }
  return { distinctIds, sameIds, distinctAtById };
}

export async function loadDistinctPurchaseIds(
  tx: Database,
  subjects: readonly string[],
): Promise<Set<string>> {
  const { distinctIds } = await loadPurchaseIdentityDecisions(tx, subjects);
  return distinctIds;
}

/** Store that an order's Purchase is none of these. False when all were. */
export async function keepApart(
  tx: Database,
  actor: ActorContext,
  id: PurchaseId,
  named: Iterable<PurchaseId>,
) {
  const stored = await loadDistinctPurchaseIds(tx, [`purchase:${id}`]);
  const apart = [...new Set(named)].filter(
    (other) => other !== id && !stored.has(other),
  );
  if (!apart.length) return false;
  await repositoryQueries(tx)
    .insert(decision)
    .values(
      apart.map((another) => {
        const [subject, other] = [
          `purchase:${another}`,
          `purchase:${id}`,
        ].toSorted();
        return {
          channel: "identity" as const,
          kind: "distinct" as const,
          subject: subject!,
          slot: other!,
          ...decisionActor(actor),
          other: other!,
        };
      }),
    );
  return true;
}

/** Keep an order apart from every charge a member refused on an Email that
 * prints its number. Read when a started order gets its first total, so the
 * answer counts whether it came before or after a notice started the order. */
export async function keepRefusedChargesApart(
  tx: Database,
  actor: ActorContext,
  id: PurchaseId,
) {
  const refused = await refusedPurchases(tx, [id]);
  await keepApart(tx, actor, id, refused.get(id) ?? []);
}

/** What a member may choose for a placeholder that its items can take over. */
export const CARRIED_CHOICES = ["spendingCategoryId", "projectId"] as const;

/** What every line that replaces another keeps of it, whoever chose it. */
const KEPT_FIELDS = ["outingId", "beneficiaries"] as const;

/** What all these lines agree on, or nothing. Read before they are deleted,
 * which ends their shares too. */
export const loadKeptFields = async (
  tx: Database,
  replaced: readonly (typeof expense.$inferSelect)[],
) => {
  const rows = await repositoryQueries(tx)
    .select({
      expenseId: expenseAttribution.expenseId,
      role: expenseAttribution.role,
      ledgerPartyId: expenseAttribution.ledgerPartyId,
      weight: expenseAttribution.weight,
    })
    .from(expenseAttribution)
    .where(
      and(
        inArray(
          expenseAttribution.expenseId,
          replaced.map(({ id }) => id),
        ),
        notDeleted(expenseAttribution),
      ),
    )
    .orderBy(expenseAttribution.role, expenseAttribution.ledgerPartyId);
  const sharesByExpenseId = groupRows(rows, "expenseId");
  const each = replaced.map(({ id, outingId }) => ({
    outingId,
    shares: (sharesByExpenseId.get(id) ?? []).map(
      ({ expenseId: _expenseId, ...share }) => share,
    ),
  }));
  return new Set(each.map((line) => digestValue(line))).size === 1
    ? each[0]
    : undefined;
};

/** The category and project a member chose for one line, and who did. One that
 * is gone has no `shortcode`. */
export const loadCarriedChoices = (tx: Database, expenseId: string) =>
  repositoryQueries(tx)
    .select({
      slot: decisionCurrentState.slot,
      actorId: decisionCurrentState.actorId,
      shortcode: entityIdentity.shortcode,
    })
    .from(decisionCurrentState)
    .leftJoin(
      entityIdentity,
      sql`${entityIdentity.id}::text = ${decisionCurrentState.value} #>> '{}' AND ${entityIdentity.deletedAt} IS NULL`,
    )
    .where(
      and(
        eq(decisionCurrentState.channel, "assignment"),
        eq(decisionCurrentState.subject, `expense:${expenseId}`),
        eq(decisionCurrentState.kind, "set"),
        eq(decisionCurrentState.actorKind, "member"),
        inArray(decisionCurrentState.slot, [...CARRIED_CHOICES]),
      ),
    );

export async function loadProtectedExpenseIds(
  tx: Database,
  expenseIds: readonly ExpenseId[],
  placeholderId = "",
  /** On these, no merge of their Purchases is an edit, nor is the mark that
   * the undo of an itemization leaves. */
  placeholderIds: readonly string[] = [placeholderId],
  choices: readonly string[] = ["name", ...CARRIED_CHOICES],
  options?: {
    /**
     * Treat edits limited to `KEPT_FIELDS` (`outingId`, `beneficiaries`) as
     * non-blocking. Only set by lump-replacement callers whose writer copies
     * those fields onto every replacement line (`executeEnrichBankPurchase`).
     */
    allowKeptFields?: boolean;
  },
): Promise<Set<string>> {
  if (expenseIds.length === 0) return new Set();
  const q = repositoryQueries(tx);
  const subjects = expenseIds.map((id) => `expense:${id}`);
  const allowKeptFields = options?.allowKeptFields === true;
  // On the placeholder, a member's `choices`, the kept fields and a line kind
  // sent as it already was are no edit. Each choice sent left a decision.
  const harmless = sql`(SELECT d.slot FROM ${decisionCurrentState} d
    WHERE d.channel = ${"assignment"} AND d.subject = ${`expense:${placeholderId}`} AND (
      (d.slot = ${"lineKind"} AND d.value #>> '{}' = ${"principal"})
      OR (d.slot = ANY(${textArrayParam(choices)}) AND d.kind = ${"set"} AND d."actorKind" = ${"member"}))
    UNION ALL SELECT unnest(${textArrayParam(KEPT_FIELDS)}))`;
  const [auditRows, decisionRows, claims] = await Promise.all([
    q
      .select({ entityId: auditLog.entityId })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "expense"),
          inArray(auditLog.entityId, [...expenseIds]),
          eq(auditLog.action, "update"),
          ne(auditLog.channel, "system"),
          // The kernel's own replacement of a bank lump, undone since, is not
          // a member edit. The undo leaves its own decision on the Expense.
          sql`NOT coalesce(jsonb_exists(${auditLog.changes}, 'replacedByItemization'), false)`,
          sql`NOT (${auditLog.entityId}::text = ${placeholderId} AND coalesce(${auditLog.changes} - ARRAY${harmless} = '{}', false))`,
          ...(allowKeptFields
            ? [
                sql`NOT coalesce(${auditLog.changes} - ${textArrayParam(KEPT_FIELDS)} = '{}', false)`,
              ]
            : []),
          sql`NOT (${auditLog.entityId}::text = ANY(${textArrayParam(placeholderIds)}) AND ${auditLog.changes} - 'purchaseId' = '{}' AND EXISTS (
            SELECT 1 FROM ${entityIdentity} WHERE ${entityIdentity.id}::text = ${auditLog.changes} #>> '{purchaseId,from}'
              AND ${entityIdentity.mergedIntoId}::text = ${auditLog.changes} #>> '{purchaseId,to}'))`,
        ),
      ),
    q
      .select({ subject: decisionCurrentState.subject })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "assignment"),
          inArray(decisionCurrentState.subject, subjects),
          ne(decisionCurrentState.kind, "release"),
          sql`NOT (${decisionCurrentState.subject} = ${`expense:${placeholderId}`} AND ${decisionCurrentState.slot} IN ${harmless})`,
          ...(allowKeptFields
            ? [
                sql`NOT (${decisionCurrentState.slot} = ANY(${textArrayParam(KEPT_FIELDS)}))`,
              ]
            : []),
          sql`NOT (${decisionCurrentState.subjectKey} = ANY(${textArrayParam(placeholderIds)}) AND ${decisionCurrentState.slot} = ${"itemization"})`,
        ),
      ),
    q
      .select({ id: ledgerSourceClaim.expenseId })
      .from(ledgerSourceClaim)
      .where(
        and(
          inArray(ledgerSourceClaim.expenseId, [...expenseIds]),
          notDeleted(ledgerSourceClaim),
        ),
      ),
  ]);
  return collectProtectedExpenseIds(auditRows, decisionRows, claims);
}

export async function loadExpenseRevisionProtection(
  tx: Database,
  expenseIds: readonly ExpenseId[],
): Promise<{
  strictProtectedIds: Set<string>;
  metadataProtectedIds: Set<string>;
}> {
  const strictProtectedIds = new Set<string>();
  const metadataProtectedIds = new Set<string>();
  if (expenseIds.length === 0) {
    return { strictProtectedIds, metadataProtectedIds };
  }
  const q = repositoryQueries(tx);
  const subjects = expenseIds.map((id) => `expense:${id}`);
  const [auditRows, decisionRows, claims] = await Promise.all([
    q
      .select({ entityId: auditLog.entityId, changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "expense"),
          inArray(auditLog.entityId, [...expenseIds]),
          eq(auditLog.action, "update"),
          ne(auditLog.channel, "system"),
        ),
      ),
    q
      .select({
        subject: decisionCurrentState.subject,
        field: decisionCurrentState.field,
        slot: decisionCurrentState.slot,
        actorKind: decisionCurrentState.actorKind,
      })
      .from(decisionCurrentState)
      .where(
        and(
          eq(decisionCurrentState.channel, "assignment"),
          inArray(decisionCurrentState.subject, subjects),
          ne(decisionCurrentState.kind, "release"),
        ),
      ),
    q
      .select({ id: ledgerSourceClaim.expenseId })
      .from(ledgerSourceClaim)
      .where(
        and(
          inArray(ledgerSourceClaim.expenseId, [...expenseIds]),
          notDeleted(ledgerSourceClaim),
        ),
      ),
  ]);
  for (const claim of claims) {
    if (claim.id) strictProtectedIds.add(claim.id);
  }
  for (const row of auditRows) {
    const keys =
      row.changes &&
      typeof row.changes === "object" &&
      !Array.isArray(row.changes)
        ? Object.keys(row.changes)
        : [];
    if (
      keys.length > 0 &&
      keys.every((key) => NON_FINANCIAL_REVISION_FIELDS.has(key))
    ) {
      metadataProtectedIds.add(row.entityId);
    } else {
      strictProtectedIds.add(row.entityId);
    }
  }
  for (const row of decisionRows) {
    const id = row.subject.slice("expense:".length);
    const fieldName = row.field ?? row.slot;
    if (
      fieldName === "importReview" ||
      row.slot.startsWith("work:import-review:")
    ) {
      continue;
    }
    if (
      (fieldName && NON_FINANCIAL_REVISION_FIELDS.has(fieldName)) ||
      (fieldName === "productQuantity" && row.actorKind !== "member")
    ) {
      metadataProtectedIds.add(id);
    } else {
      strictProtectedIds.add(id);
    }
  }
  return { strictProtectedIds, metadataProtectedIds };
}

export async function purchaseCapacitySettlementReads(
  q: ReturnType<typeof repositoryQueries>,
  scopedAllocations: readonly (typeof financialTransactionAllocation.$inferSelect)[],
) {
  const txIds = [...new Set(scopedAllocations.map((a) => a.transactionId))];
  const [linkedTxs, allAllocsForTxs] =
    txIds.length > 0
      ? await Promise.all([
          // includes-deleted: capacity checks inspect deleted flag explicitly.
          q
            .select()
            .from(financialTransaction)
            .where(inArray(financialTransaction.id, txIds)),
          readAllocationsFrom(q, txIds),
        ])
      : [[], []];

  return loadCapacitySettlementContext(q, linkedTxs, allAllocsForTxs);
}

export async function buildPurchaseCapacities(
  tx: Database,
  purchaseRows: readonly (typeof purchase.$inferSelect)[],
  targetAmountSign: -1 | 1,
  projectReversals = false,
): Promise<Map<string, BankPurchaseMatchCandidate>> {
  const result = new Map<string, BankPurchaseMatchCandidate>();
  if (purchaseRows.length === 0) return result;
  const q = repositoryQueries(tx);
  const purchaseIds = purchaseRows.map((p) => p.id);

  const [expenses, allocations] = await Promise.all([
    readExpensesOf(q, purchaseIds),
    readAllocationsOf(q, purchaseIds),
  ]);

  const { settlement } = await purchaseCapacitySettlementReads(q, allocations);

  const vaPartyById = await loadVendorAccountOwners(
    tx,
    purchaseRows.map((p) => p.vendorAccountId),
  );

  const claimDatesByExpenseId = await loadCreditClaimDates(tx, expenses);

  const expensesByPurchase = groupRows(expenses, "purchaseId");
  const allocationsByPurchase = groupRows(allocations, "purchaseId");
  for (const row of purchaseRows) {
    const pExpenses = expensesByPurchase.get(row.id) ?? [];
    const pAllocs = allocationsByPurchase.get(row.id) ?? [];
    // Evaluate the hypothetical booking before mutating any cancelled order.
    const canRestore =
      projectReversals &&
      row.lifecycleDisposition === "cancelled" &&
      !pAllocs.length &&
      hasCompleteCancellationOffsets(pExpenses);
    const gross = canRestore
      ? pExpenses.filter((e) => !e.offsetsExpenseId)
      : pExpenses;
    const lines = toCapacityLineInputs(gross, claimDatesByExpenseId);
    const settlements = pAllocs.map(settlement);
    const previouslySettledSameDirectionMinor = pAllocs
      .filter((a) =>
        targetAmountSign < 0 ? a.amountMinor < 0n : a.amountMinor > 0n,
      )
      .reduce((sum, a) => sum + a.amountMinor, 0n);

    result.set(row.id, {
      id: row.id,
      shortcode: row.shortcode,
      vendorId: row.vendorId,
      date: row.date,
      statedTotal: row.statedTotal,
      purchaserId:
        row.purchaserOverrideId ??
        (row.vendorAccountId
          ? (vaPartyById.get(row.vendorAccountId) ?? null)
          : null),
      lifecycleDisposition: canRestore ? "active" : row.lifecycleDisposition,
      direction: purchaseSettlementDirection(lines),
      capacity: {
        purchaseDate: row.date,
        statedTotalMinor: row.statedTotal,
        sourceCurrency: row.sourceCurrency,
        sourceStatedTotalMinor: row.sourceStatedTotalMinor,
        lines,
        settlements,
      },
      previouslySettledSameDirectionMinor,
    });
  }
  return result;
}
