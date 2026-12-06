import { createHash } from "node:crypto";

import type { EntityRef } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import {
  entityInspectorMetadata,
  shortcodeEntities,
} from "@cubby/schemas/entity-manifest";
import { fieldEnvelopeFor, fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  entityProvenanceGraphInput,
  entityProvenanceGraphOutput,
  type EntityProvenanceGraphInput,
  type EntityProvenanceGraphOutput,
  type ProvenanceFactCandidate,
  type ProvenanceFactRow,
  type ProvenanceLayerChip,
  type ProvenanceLayerKey,
  type ProvenanceLayerTier,
  type ProvenancePartyShare,
  type ProvenanceRoleAttribution,
  type ProvenanceSourceBadge,
  type ProvenanceSourceNode,
  type ProvenanceTierRing,
} from "@cubby/schemas/field-explanation";
import {
  ENTITY_NOT_FOUND_REASON,
  parseEntityId,
} from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/shared/pluralize";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { formatCurrency } from "~/lib/number-format";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { decision, recordKey } from "~/server/db/kernel-schema";
import {
  expense,
  expenseAttribution,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  inventoryEntry,
  ledgerParty,
  location,
  product,
  productCategory,
  purchase,
  sourceOrderObservation,
  spendingCategory,
  vendor,
  vendorAccount,
} from "~/server/db/schema";
import { loadStoredInventoryOwnershipTraces } from "~/server/domains/inventory/repo/ownership";
import { loadProductOwnershipTimelines } from "~/server/domains/product/repo/ownership";
import { orderEvidence } from "~/server/domains/purchase-import/repo/order-evidence";
import { purchasePurchasersSql } from "~/server/domains/purchase/repo/purchase-purchaser";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { ENTITY_KERNEL_ENTITIES } from "~/server/entity-kernel/contracts";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import { createAppError } from "~/server/errors/app-error";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { evidenceVisibleTo } from "~/server/kernel/define";
import { jsonCursor } from "~/server/lib/json-cursor";

import { explainImageChain } from "./field-explanation.server";

const provenanceCursor = jsonCursor(
  z.object({ offset: z.number().int().nonnegative() }).strict(),
  { invalid: "Invalid provenance graph cursor" },
);

const MAX_CANDIDATES_PER_FACT = 6;
const MAX_SOURCE_NODES = 30;
const MAX_SAMPLE_SOURCES_PER_TIER = 4;

const LAYER_META: Record<
  ProvenanceLayerKey,
  { tier: ProvenanceLayerTier; label: string }
> = {
  manual: { tier: "member_override", label: "Member Override" },
  photo: { tier: "primary_evidence", label: "Photo & Tag Evidence" },
  order: { tier: "primary_evidence", label: "Order & Receipt" },
  bank: { tier: "bank_settlement", label: "Bank & Settlement" },
  policy: { tier: "derived_rule", label: "Category & Rules" },
};

const TIER_ORDER: readonly { tier: ProvenanceLayerTier; label: string }[] = [
  { tier: "member_override", label: "Member Overrides" },
  { tier: "primary_evidence", label: "Primary Evidence" },
  { tier: "bank_settlement", label: "Bank & Settlement" },
  { tier: "derived_rule", label: "Derived & Rules" },
];

const LAYER_ORDER: readonly ProvenanceLayerKey[] = [
  "manual",
  "photo",
  "order",
  "bank",
  "policy",
];

type DecisionRow = {
  id: string;
  field: string;
  actorKind: string;
  kind: string;
  at: Date;
};

type EntityProvenanceContribution = {
  facts: ProvenanceFactRow[];
  roles: ProvenanceRoleAttribution[];
  redactedSources: number;
};

function opaqueRef(prefix: string, seed: string): string {
  const digest = createHash("sha256").update(seed).digest("hex").slice(0, 12);
  return `ev:${prefix}:${digest}`;
}

function formatMinorDollars(minor: bigint | number | null | undefined): string {
  if (minor === null || minor === undefined) return formatCurrency(0);
  const numeric = typeof minor === "bigint" ? Number(minor) : minor;
  return formatCurrency(numeric / 100);
}

function formatDecimalDollars(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || Number.isNaN(amount))
    return formatCurrency(0);
  return formatCurrency(amount);
}

function formatReadableValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (Array.isArray(value)) {
    const items = value
      .map((entry) => formatReadableValue(entry))
      .filter((entry): entry is string => entry !== null);
    return items.length > 0 ? items.slice(0, 4).join(", ") : null;
  }
  const parsed = z.record(z.string(), z.unknown()).safeParse(value);
  if (parsed.success) {
    const record = parsed.data;
    if (typeof record.name === "string" && record.name.trim())
      return record.name.trim();
    if (typeof record.value === "number" && typeof record.unit === "string")
      return `${record.value} ${record.unit}`;
    if (typeof record.amount === "number")
      return formatDecimalDollars(record.amount);
  }
  return null;
}

function makeCandidate(input: {
  idSeed: string;
  layerKey: ProvenanceLayerKey;
  sourceLabel: string;
  value: string;
  status: ProvenanceFactCandidate["status"];
  reason?: string | null;
  entityRef?: EntityRef | null;
  evidenceRef?: string | null;
  observedAt?: string | null;
}): ProvenanceFactCandidate {
  const { tier } = LAYER_META[input.layerKey];
  return {
    id: opaqueRef("cand", input.idSeed),
    layerKey: input.layerKey,
    tier,
    sourceLabel: input.sourceLabel,
    value: input.value,
    status: input.status,
    reason: input.reason ?? null,
    entityRef: input.entityRef ?? null,
    evidenceRef: input.evidenceRef ?? null,
    observedAt: input.observedAt ?? null,
  };
}

function makeFactRow(input: {
  id: string;
  label: string;
  effectiveValue: string | null;
  state?: ProvenanceFactRow["state"];
  whyField?: string | null;
  candidates: ProvenanceFactCandidate[];
}): ProvenanceFactRow {
  const bounded = input.candidates.slice(0, MAX_CANDIDATES_PER_FACT);
  const winner =
    bounded.find((candidate) => candidate.status === "won") ?? null;
  const derivedState: ProvenanceFactRow["state"] =
    input.state ??
    (winner
      ? "resolved"
      : bounded.some((candidate) => candidate.status === "blocked")
        ? "blocked"
        : input.effectiveValue
          ? "resolved"
          : "unset");
  return {
    id: input.id,
    label: input.label,
    effectiveValue: input.effectiveValue,
    state: derivedState,
    winningLayer: winner?.layerKey ?? null,
    winningTier: winner?.tier ?? null,
    whyField: input.whyField ?? null,
    candidates: bounded,
  };
}

function buildPartyShares(
  rows: ReadonlyArray<{
    expenseId?: string;
    groupKey?: string;
    partyShortcode: string | null;
    partyName: string | null;
    weight: number;
    costMinor: bigint | null;
  }>,
): ProvenancePartyShare[] {
  if (rows.length === 0) return [];

  // Normalize weights within each expense/group so multi-expense totals sum
  // accurately instead of diluting each expense across all other expenses.
  const groups = new Map<string, Array<(typeof rows)[number]>>();
  for (const row of rows) {
    const groupKey = row.groupKey ?? row.expenseId ?? "__single__";
    const list = groups.get(groupKey) ?? [];
    list.push(row);
    groups.set(groupKey, list);
  }

  const byParty = new Map<
    string,
    {
      partyRef: EntityRef | null;
      partyName: string;
      weightShare: number;
      amountMinorExact: number;
      hasAmount: boolean;
    }
  >();

  for (const groupRows of groups.values()) {
    const groupWeight = groupRows.reduce(
      (sum, row) => sum + Math.max(0, row.weight),
      0,
    );
    if (groupWeight <= 0) continue;
    for (const row of groupRows) {
      const normalizedWeight = Math.max(0, row.weight) / groupWeight;
      if (normalizedWeight <= 0) continue;
      const key =
        row.partyShortcode ?? `unresolved:${row.partyName ?? "unknown"}`;
      const existing = byParty.get(key) ?? {
        partyRef: row.partyShortcode
          ? { entityKind: "ledgerParty" as const, entityId: row.partyShortcode }
          : null,
        partyName: row.partyName?.trim() || "Unresolved party",
        weightShare: 0,
        amountMinorExact: 0,
        hasAmount: false,
      };
      existing.weightShare += normalizedWeight;
      if (row.costMinor !== null) {
        existing.hasAmount = true;
        existing.amountMinorExact += Number(row.costMinor) * normalizedWeight;
      }
      byParty.set(key, existing);
    }
  }

  const entries = [...byParty.values()];
  if (entries.length === 0) return [];

  const allHaveAmounts = entries.every((entry) => entry.hasAmount);
  const totalAbsAmount = entries.reduce(
    (sum, entry) =>
      sum + (entry.hasAmount ? Math.abs(entry.amountMinorExact) : 0),
    0,
  );
  const totalWeightShare = entries.reduce(
    (sum, entry) => sum + entry.weightShare,
    0,
  );

  return entries
    .map((entry) => ({
      partyRef: entry.partyRef,
      partyName: entry.partyName,
      sharePercent:
        allHaveAmounts && totalAbsAmount > 0
          ? Math.round(
              (Math.abs(entry.amountMinorExact) / totalAbsAmount) * 1000,
            ) / 10
          : totalWeightShare > 0
            ? Math.round((entry.weightShare / totalWeightShare) * 1000) / 10
            : 0,
      amountMinor: entry.hasAmount ? Math.round(entry.amountMinorExact) : null,
    }))
    .sort(
      (a, b) =>
        b.sharePercent - a.sharePercent ||
        a.partyName.localeCompare(b.partyName),
    );
}

function buildSettlementPartyShares(
  transactions: ReadonlyArray<{
    cardholderShortcode: string | null;
    cardholderName: string | null;
    amountMinor: bigint;
  }>,
): ProvenancePartyShare[] {
  return buildPartyShares(
    transactions
      .filter((tx) => tx.cardholderShortcode && tx.cardholderName)
      .map((tx, index) => ({
        groupKey: `tx:${index}`,
        partyShortcode: tx.cardholderShortcode,
        partyName: tx.cardholderName,
        weight: 1,
        costMinor: tx.amountMinor,
      })),
  );
}

function summarizeShares(shares: readonly ProvenancePartyShare[]): string {
  if (shares.length === 0) return "Unrecorded";
  if (shares.length === 1 && shares[0]!.sharePercent >= 99.5)
    return shares[0]!.partyName;
  return shares
    .slice(0, 3)
    .map((share) => `${Math.round(share.sharePercent)}% ${share.partyName}`)
    .join(" · ");
}

type PurchaserResolution = {
  purchaserShortcode: string | null;
  purchaserName: string | null;
  overrideShortcode: string | null;
  overrideName: string | null;
  sourceLayer: ProvenanceLayerKey;
  sourceLabel: string | null;
  sourceRef: EntityRef | null;
};

async function loadPurchasersForPurchaseIds(
  db: EntityKernelContext["db"],
  purchaseIds: readonly ReturnType<typeof parseEntityId<"purchase">>[],
): Promise<Map<string, PurchaserResolution>> {
  const result = new Map<string, PurchaserResolution>();
  if (purchaseIds.length === 0) return result;
  const client = unwrapDb(db);
  const purchaseSelection = sql`
    SELECT p.id, p."vendorAccountId", p."purchaserOverrideId", p.date, p."deletedAt"
    FROM "Purchase" p
    WHERE p.id = ANY(ARRAY[${sql.join(
      purchaseIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}])
      AND ${notDeleted("p")}
  `;
  const [resolvedRows, purchaseRows] = await Promise.all([
    client.execute<{ id: string; value: string | null }>(
      purchasePurchasersSql(purchaseSelection),
    ),
    client
      .select({
        id: purchase.id,
        shortcode: purchase.shortcode,
        purchaserOverrideId: purchase.purchaserOverrideId,
        vendorAccountCode: vendorAccount.shortcode,
        overrideCode: ledgerParty.shortcode,
        overrideName: ledgerParty.name,
      })
      .from(purchase)
      .leftJoin(
        vendorAccount,
        and(
          eq(vendorAccount.id, purchase.vendorAccountId),
          notDeleted(vendorAccount),
        ),
      )
      .leftJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, purchase.purchaserOverrideId),
          notDeleted(ledgerParty),
        ),
      )
      .where(and(inArray(purchase.id, [...purchaseIds]), notDeleted(purchase))),
  ]);

  const resolvedShortcodes = new Set<string>();
  const resolvedByPurchase = new Map<string, string | null>();
  for (const row of resolvedRows.rows) {
    resolvedByPurchase.set(row.id, row.value);
    if (row.value) resolvedShortcodes.add(row.value);
  }
  const partyByCode = new Map<string, string>();
  if (resolvedShortcodes.size > 0) {
    const parties = await client
      .select({ shortcode: ledgerParty.shortcode, name: ledgerParty.name })
      .from(ledgerParty)
      .where(
        and(
          inArray(ledgerParty.shortcode, [...resolvedShortcodes]),
          notDeleted(ledgerParty),
        ),
      );
    for (const party of parties) partyByCode.set(party.shortcode, party.name);
  }

  for (const row of purchaseRows) {
    const effectiveCode = resolvedByPurchase.get(row.id) ?? null;
    const isOverride = Boolean(row.overrideCode);
    result.set(row.id, {
      purchaserShortcode: effectiveCode,
      purchaserName: effectiveCode
        ? (partyByCode.get(effectiveCode) ?? effectiveCode)
        : null,
      overrideShortcode: row.overrideCode ?? null,
      overrideName: row.overrideName ?? null,
      sourceLayer: isOverride
        ? "manual"
        : row.vendorAccountCode
          ? "order"
          : "bank",
      sourceLabel: isOverride
        ? "Member override"
        : row.vendorAccountCode
          ? `Account ${row.vendorAccountCode}`
          : "Payment card & order evidence",
      sourceRef: isOverride
        ? { entityKind: "purchase", entityId: row.shortcode }
        : row.vendorAccountCode
          ? { entityKind: "vendorAccount", entityId: row.vendorAccountCode }
          : { entityKind: "purchase", entityId: row.shortcode },
    });
  }
  return result;
}

type SettlementSummary = {
  purchaseId: string;
  purchaseShortcode: string;
  totalAllocatedMinor: bigint;
  transactions: Array<{
    txShortcode: string;
    accountShortcode: string;
    accountName: string;
    cardholderShortcode: string | null;
    cardholderName: string | null;
    amountMinor: bigint;
    date: string | null;
  }>;
};

async function loadSettlementsForPurchases(
  db: EntityKernelContext["db"],
  purchaseIds: readonly ReturnType<typeof parseEntityId<"purchase">>[],
): Promise<Map<string, SettlementSummary>> {
  const result = new Map<string, SettlementSummary>();
  if (purchaseIds.length === 0) return result;
  const client = unwrapDb(db);
  const rows = await client
    .select({
      purchaseId: financialTransactionAllocation.purchaseId,
      purchaseShortcode: purchase.shortcode,
      amountMinor: financialTransactionAllocation.amountMinor,
      txShortcode: financialTransaction.shortcode,
      txDate: financialTransaction.transactionDate,
      postedDate: financialTransaction.postedDate,
      accountShortcode: financialAccount.shortcode,
      accountName: financialAccount.name,
      cardholderShortcode: ledgerParty.shortcode,
      cardholderName: ledgerParty.name,
    })
    .from(financialTransactionAllocation)
    .innerJoin(
      purchase,
      and(
        eq(purchase.id, financialTransactionAllocation.purchaseId),
        notDeleted(purchase),
      ),
    )
    .innerJoin(
      financialTransaction,
      and(
        eq(
          financialTransaction.id,
          financialTransactionAllocation.transactionId,
        ),
        notDeleted(financialTransaction),
      ),
    )
    .innerJoin(
      financialAccount,
      and(
        eq(financialAccount.id, financialTransaction.accountId),
        notDeleted(financialAccount),
      ),
    )
    .leftJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, financialAccount.ledgerPartyId),
        notDeleted(ledgerParty),
      ),
    )
    .where(
      and(
        inArray(financialTransactionAllocation.purchaseId, [...purchaseIds]),
        notDeleted(financialTransactionAllocation),
      ),
    )
    .limit(50);

  for (const row of rows) {
    const existing = result.get(row.purchaseId) ?? {
      purchaseId: row.purchaseId,
      purchaseShortcode: row.purchaseShortcode,
      totalAllocatedMinor: 0n,
      transactions: [],
    };
    existing.totalAllocatedMinor += row.amountMinor;
    existing.transactions.push({
      txShortcode: row.txShortcode,
      accountShortcode: row.accountShortcode,
      accountName: row.accountName,
      cardholderShortcode: row.cardholderShortcode,
      cardholderName: row.cardholderName,
      amountMinor: row.amountMinor,
      date: row.txDate ?? row.postedDate ?? null,
    });
    result.set(row.purchaseId, existing);
  }
  return result;
}

type ObservationVisibility = {
  authorized: Array<{
    evidenceRef: string;
    sourceKind: string;
    observedAt: string;
    purchaseShortcode: string | null;
  }>;
  redactedCount: number;
};

async function loadAuthorizedObservationsForPurchases(
  db: EntityKernelContext["db"],
  actorUserId: string,
  purchaseIds: readonly ReturnType<typeof parseEntityId<"purchase">>[],
): Promise<ObservationVisibility> {
  if (purchaseIds.length === 0) return { authorized: [], redactedCount: 0 };
  const client = unwrapDb(db);
  const rows = await client
    .select({
      id: sourceOrderObservation.id,
      sourceKind: sourceOrderObservation.sourceKind,
      createdAt: sourceOrderObservation.createdAt,
      visible: evidenceVisibleTo(orderEvidence.ownership, actorUserId),
      purchaseShortcode: purchase.shortcode,
    })
    .from(sourceOrderObservation)
    .leftJoin(
      purchase,
      and(
        eq(purchase.id, sourceOrderObservation.purchaseId),
        notDeleted(purchase),
      ),
    )
    .where(inArray(sourceOrderObservation.purchaseId, [...purchaseIds]))
    .orderBy(desc(sourceOrderObservation.createdAt))
    .limit(25);

  const authorized: ObservationVisibility["authorized"] = [];
  let redactedCount = 0;
  for (const row of rows) {
    if (!row.visible) {
      redactedCount += 1;
      continue;
    }
    authorized.push({
      evidenceRef: opaqueRef("obs", row.id),
      sourceKind: row.sourceKind,
      observedAt: row.createdAt.toISOString(),
      purchaseShortcode: row.purchaseShortcode ?? null,
    });
  }
  return { authorized, redactedCount };
}

async function loadAttributionsForExpenses(
  db: EntityKernelContext["db"],
  expenseIds: readonly ReturnType<typeof parseEntityId<"expense">>[],
) {
  if (expenseIds.length === 0) return [];
  return unwrapDb(db)
    .select({
      expenseId: expenseAttribution.expenseId,
      role: expenseAttribution.role,
      weight: expenseAttribution.weight,
      partyShortcode: ledgerParty.shortcode,
      partyName: ledgerParty.name,
      costMinor: expense.cost,
    })
    .from(expenseAttribution)
    .innerJoin(expense, eq(expense.id, expenseAttribution.expenseId))
    .leftJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, expenseAttribution.ledgerPartyId),
        notDeleted(ledgerParty),
      ),
    )
    .where(
      and(
        inArray(expenseAttribution.expenseId, [...expenseIds]),
        notDeleted(expenseAttribution),
      ),
    );
}

function buildCoverFactRow(
  imageChain: Awaited<ReturnType<typeof explainImageChain>>,
  subject: EntityRef,
): ProvenanceFactRow {
  const candidates: ProvenanceFactCandidate[] = [];
  if (imageChain.coverMode === "none") {
    candidates.push(
      makeCandidate({
        idSeed: `${subject.entityId}:cover:none`,
        layerKey: "manual",
        sourceLabel: "Member cover setting",
        value: "No cover (explicitly hidden)",
        status: "won",
        reason: "Cover display is explicitly set to none.",
        entityRef: subject,
      }),
    );
    return makeFactRow({
      id: "cover",
      label: "Cover image",
      effectiveValue: "None (hidden)",
      whyField: "imageChain",
      candidates,
    });
  }

  let effectiveValue: string | null = null;
  for (const level of imageChain.levels) {
    for (const img of level.images) {
      if (img.hidden) continue;
      const layerKey: ProvenanceLayerKey = img.pinned
        ? "manual"
        : img.isOwn || level.sourceClass === "own"
          ? "photo"
          : level.sourceClass === "brand-mark" ||
              level.sourceClass === "context"
            ? "policy"
            : "order";
      const label = img.pinned
        ? `Pinned · ${img.id}`
        : `${level.label} (${img.id})`;
      const valueText = img.caption?.trim() || `${level.label} · ${img.id}`;
      if (img.chosen) effectiveValue = valueText;
      candidates.push(
        makeCandidate({
          idSeed: `${subject.entityId}:cover:${img.id}:${level.ruleId ?? "own"}`,
          layerKey,
          sourceLabel: label,
          value: valueText,
          status: img.chosen ? "won" : "overridden",
          reason: img.pinned
            ? "Pinned by member"
            : img.chosen
              ? "Highest-precedence display image"
              : "Lower-precedence fallback image",
          entityRef: img.owner ??
            level.source ?? { entityKind: "image", entityId: img.id },
          evidenceRef: opaqueRef("img", `${img.id}:${level.ruleId ?? "own"}`),
          observedAt: img.observedAt ?? null,
        }),
      );
      if (candidates.length >= MAX_CANDIDATES_PER_FACT) break;
    }
    if (candidates.length >= MAX_CANDIDATES_PER_FACT) break;
  }

  if (candidates.length === 0) {
    candidates.push(
      makeCandidate({
        idSeed: `${subject.entityId}:cover:unset`,
        layerKey: "photo",
        sourceLabel: "Display images",
        value: "No image attached or inherited",
        status: "unset",
      }),
    );
  }

  return makeFactRow({
    id: "cover",
    label: "Cover image",
    effectiveValue,
    whyField: "imageChain",
    candidates,
  });
}

function buildPurchaserRole(
  purchaserInfo: PurchaserResolution | undefined,
  whyField: string | null,
): ProvenanceRoleAttribution {
  return {
    role: "purchaser",
    label: "Purchaser",
    summary: purchaserInfo?.purchaserName ?? "Unknown",
    state: purchaserInfo?.purchaserName ? "resolved" : "unset",
    tier: purchaserInfo
      ? LAYER_META[purchaserInfo.sourceLayer].tier
      : "primary_evidence",
    layerKey: purchaserInfo?.sourceLayer ?? "order",
    sourceLabel: purchaserInfo?.sourceLabel ?? null,
    sourceRef: purchaserInfo?.sourceRef ?? null,
    whyField,
    shares:
      purchaserInfo?.purchaserShortcode && purchaserInfo.purchaserName
        ? [
            {
              partyRef: {
                entityKind: "ledgerParty",
                entityId: purchaserInfo.purchaserShortcode,
              },
              partyName: purchaserInfo.purchaserName,
              sharePercent: 100,
              amountMinor: null,
            },
          ]
        : [],
  };
}

function buildFunderRole(input: {
  funderShares: ProvenancePartyShare[];
  cardShares: ProvenancePartyShare[];
  fallbackAccount: { accountShortcode: string; accountName: string } | null;
  explicitSourceRef: EntityRef | null;
  whyField: string | null;
}): ProvenanceRoleAttribution {
  const effective =
    input.funderShares.length > 0 ? input.funderShares : input.cardShares;
  return {
    role: "funder",
    label: "Funder",
    summary: summarizeShares(effective),
    state:
      effective.length === 0
        ? "unset"
        : effective.length === 1
          ? "resolved"
          : "mixed",
    tier: input.funderShares.length > 0 ? "member_override" : "bank_settlement",
    layerKey: input.funderShares.length > 0 ? "manual" : "bank",
    sourceLabel:
      input.funderShares.length > 0
        ? "ExpenseAttribution (funder)"
        : input.fallbackAccount
          ? `Account ${input.fallbackAccount.accountName}`
          : null,
    sourceRef:
      input.funderShares.length > 0
        ? input.explicitSourceRef
        : input.fallbackAccount
          ? {
              entityKind: "financialAccount",
              entityId: input.fallbackAccount.accountShortcode,
            }
          : null,
    whyField: input.whyField,
    shares: effective,
  };
}

function buildBeneficiaryRole(input: {
  shares: ProvenancePartyShare[];
  sourceLabel: string | null;
  sourceRef: EntityRef | null;
  whyField: string | null;
  tier?: ProvenanceLayerTier;
  layerKey?: ProvenanceLayerKey;
}): ProvenanceRoleAttribution {
  return {
    role: "beneficiary",
    label: "Beneficiary",
    summary: summarizeShares(input.shares),
    state:
      input.shares.length === 0
        ? "unset"
        : input.shares.length === 1
          ? "resolved"
          : "mixed",
    tier: input.tier ?? "primary_evidence",
    layerKey: input.layerKey ?? "order",
    sourceLabel: input.shares.length > 0 ? input.sourceLabel : null,
    sourceRef: input.shares.length > 0 ? input.sourceRef : null,
    whyField: input.whyField,
    shares: input.shares,
  };
}

async function loadProductProvenance(
  context: EntityKernelContext,
  internalId: string,
  subject: EntityRef,
  latestDecisionByField: ReadonlyMap<string, DecisionRow>,
): Promise<EntityProvenanceContribution> {
  const client = unwrapDb(context.db);
  const productUuid = parseEntityId("product", internalId);
  const canonicalShortcode = subject.entityId;
  const facts: ProvenanceFactRow[] = [];

  const [productRow] = await client
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      model: product.model,
      sizeSystem: product.sizeSystem,
      size: product.size,
      color: product.color,
      fit: product.fit,
      materialComposition: product.materialComposition,
      careInstructions: product.careInstructions,
      season: product.season,
      price: product.price,
      brandShortcode: vendor.shortcode,
      brandName: vendor.name,
      categoryShortcode: productCategory.shortcode,
      categoryName: productCategory.name,
    })
    .from(product)
    .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
    .leftJoin(
      productCategory,
      and(
        eq(productCategory.id, product.categoryId),
        notDeleted(productCategory),
      ),
    )
    .where(and(eq(product.id, productUuid), notDeleted(product)))
    .limit(1);

  const [inventoryRows, expenseRows, timelines] = await Promise.all([
    client
      .select({
        id: inventoryEntry.id,
        shortcode: inventoryEntry.shortcode,
        productId: inventoryEntry.productId,
        locationShortcode: location.shortcode,
        locationName: location.name,
        amountValue: inventoryEntry.amountValue,
        amountUnit: inventoryEntry.amountUnit,
        ownershipMode: inventoryEntry.ownershipMode,
        ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
        ownerShortcode: ledgerParty.shortcode,
        ownerName: ledgerParty.name,
        sourceExpenseId: inventoryEntry.sourceExpenseId,
        sourcePurchaseId: inventoryEntry.sourcePurchaseId,
      })
      .from(inventoryEntry)
      .innerJoin(
        location,
        and(eq(location.id, inventoryEntry.locationId), notDeleted(location)),
      )
      .leftJoin(
        ledgerParty,
        and(
          eq(ledgerParty.id, inventoryEntry.ownerLedgerPartyId),
          notDeleted(ledgerParty),
        ),
      )
      .where(
        and(
          eq(inventoryEntry.productId, productUuid),
          notDeleted(inventoryEntry),
        ),
      )
      .limit(25),
    client
      .select({
        id: expense.id,
        shortcode: expense.shortcode,
        name: expense.name,
        cost: expense.cost,
        productQuantity: expense.productQuantity,
        date: expense.date,
        purchaseId: expense.purchaseId,
        purchaseShortcode: purchase.shortcode,
      })
      .from(expense)
      .leftJoin(
        purchase,
        and(eq(purchase.id, expense.purchaseId), notDeleted(purchase)),
      )
      .where(and(eq(expense.productId, productUuid), notDeleted(expense)))
      .orderBy(desc(expense.date), desc(expense.createdAt))
      .limit(25),
    loadProductOwnershipTimelines(client, [productUuid]),
  ]);

  const purchaseIds = [
    ...new Set(
      expenseRows
        .map((row) => row.purchaseId)
        .filter((id): id is NonNullable<typeof id> => id !== null),
    ),
  ];
  const expenseIds = expenseRows.map((row) => row.id);

  const [ownershipTraces, purchasers, settlements, observations, attributions] =
    await Promise.all([
      inventoryRows.length > 0
        ? loadStoredInventoryOwnershipTraces(context.db, inventoryRows)
        : Promise.resolve(new Map()),
      loadPurchasersForPurchaseIds(context.db, purchaseIds),
      loadSettlementsForPurchases(context.db, purchaseIds),
      loadAuthorizedObservationsForPurchases(
        context.db,
        context.actorContext.userId,
        purchaseIds,
      ),
      loadAttributionsForExpenses(context.db, expenseIds),
    ]);

  const latestOrderRef: EntityRef | null = expenseRows[0]?.purchaseShortcode
    ? { entityKind: "purchase", entityId: expenseRows[0].purchaseShortcode }
    : expenseRows[0]
      ? { entityKind: "expense", entityId: expenseRows[0].shortcode }
      : null;

  if (productRow) {
    facts.push(
      buildProductBrandFact(
        canonicalShortcode,
        subject,
        productRow,
        latestDecisionByField,
      ),
      buildProductApparelFact(
        canonicalShortcode,
        subject,
        productRow,
        latestOrderRef,
        latestDecisionByField,
      ),
      buildProductCareFact(
        canonicalShortcode,
        subject,
        productRow,
        latestDecisionByField,
      ),
      buildProductCategoryFact(
        canonicalShortcode,
        productRow,
        latestDecisionByField,
      ),
      buildProductPriceFact(
        canonicalShortcode,
        subject,
        productRow.price,
        expenseRows,
        settlements,
      ),
      buildProductStockFact(
        canonicalShortcode,
        inventoryRows,
        expenseRows,
        timelines.get(productUuid)?.acquiredAt ?? null,
        latestOrderRef,
      ),
    );
  }

  const purchaserEntries = [...purchasers.values()].filter(
    (entry) => entry.purchaserShortcode && entry.purchaserName,
  );
  const uniquePurchasers = new Map(
    purchaserEntries.map((entry) => [entry.purchaserShortcode!, entry]),
  );
  const purchaserList = [...uniquePurchasers.values()];
  const purchaserRole: ProvenanceRoleAttribution =
    purchaserList.length === 1
      ? buildPurchaserRole(
          purchaserList[0],
          purchaseIds.length === 1 ? "purchaserId" : null,
        )
      : {
          role: "purchaser",
          label: "Purchaser",
          summary:
            purchaserList.length === 0
              ? "Unrecorded"
              : purchaserList.map((entry) => entry.purchaserName!).join(" · "),
          state: purchaserList.length === 0 ? "unset" : "mixed",
          tier: "primary_evidence",
          layerKey: "order",
          sourceLabel: purchaserList[0]?.sourceLabel ?? null,
          sourceRef: purchaserList[0]?.sourceRef ?? null,
          whyField: null,
          shares: purchaserList.map((entry) => ({
            partyRef: {
              entityKind: "ledgerParty",
              entityId: entry.purchaserShortcode!,
            },
            partyName: entry.purchaserName!,
            sharePercent: Math.round((100 / purchaserList.length) * 10) / 10,
            amountMinor: null,
          })),
        };

  const funderShares = buildPartyShares(
    attributions.filter((row) => row.role === "funder"),
  );
  const settlementCards = [...settlements.values()].flatMap((summary) =>
    summary.transactions.filter(
      (tx) => tx.cardholderShortcode && tx.cardholderName,
    ),
  );
  const cardShares = buildSettlementPartyShares(settlementCards);
  const funderRole = buildFunderRole({
    funderShares,
    cardShares,
    fallbackAccount: settlementCards[0] ?? null,
    explicitSourceRef: expenseRows[0]
      ? { entityKind: "expense", entityId: expenseRows[0].shortcode }
      : null,
    whyField: null,
  });

  const beneficiaryShares = buildPartyShares(
    attributions.filter((row) => row.role === "beneficiary"),
  );
  const beneficiaryRole = buildBeneficiaryRole({
    shares: beneficiaryShares,
    sourceLabel: "ExpenseAttribution (beneficiary)",
    sourceRef: expenseRows[0]
      ? { entityKind: "expense", entityId: expenseRows[0].shortcode }
      : null,
    whyField: null,
  });

  const ownerResult = buildProductOwnerRoleAndFact(
    canonicalShortcode,
    inventoryRows,
    ownershipTraces,
  );
  facts.push(ownerResult.fact);

  if (funderRole.shares.length > 0 || beneficiaryShares.length > 0) {
    const splitCandidates: ProvenanceFactCandidate[] = [];
    if (funderRole.shares.length > 0) {
      splitCandidates.push(
        makeCandidate({
          idSeed: `${canonicalShortcode}:funder:primary`,
          layerKey: funderRole.layerKey,
          sourceLabel: funderRole.sourceLabel ?? "Funder allocation",
          value: funderRole.summary,
          status: "won",
          entityRef: funderRole.sourceRef,
        }),
      );
    }
    if (beneficiaryShares.length > 0) {
      splitCandidates.push(
        makeCandidate({
          idSeed: `${canonicalShortcode}:beneficiary:fallback`,
          layerKey: "order",
          sourceLabel: "Beneficiary split",
          value: summarizeShares(beneficiaryShares),
          status: splitCandidates.length === 0 ? "won" : "overridden",
          entityRef: expenseRows[0]
            ? { entityKind: "expense", entityId: expenseRows[0].shortcode }
            : null,
        }),
      );
    }
    facts.push(
      makeFactRow({
        id: "funder-split",
        label: "Funder & split",
        effectiveValue: splitCandidates[0]?.value ?? null,
        whyField: null,
        candidates: splitCandidates,
      }),
    );
  }

  return {
    facts,
    roles: [purchaserRole, funderRole, beneficiaryRole, ownerResult.role],
    redactedSources: observations.redactedCount,
  };
}

function buildProductBrandFact(
  code: string,
  subject: EntityRef,
  productRow: {
    brandShortcode: string | null;
    brandName: string | null;
    model: string | null;
  },
  latestDecisionByField: ReadonlyMap<string, DecisionRow>,
): ProvenanceFactRow {
  const brandDecision = latestDecisionByField.get("brandId");
  const candidates: ProvenanceFactCandidate[] = [];
  if (productRow.brandName) {
    const layerKey: ProvenanceLayerKey =
      brandDecision?.actorKind === "member" ? "manual" : "order";
    candidates.push(
      makeCandidate({
        idSeed: `${code}:brand`,
        layerKey,
        sourceLabel:
          layerKey === "manual"
            ? "Member brand assignment"
            : `Brand ${productRow.brandName}`,
        value: productRow.brandName,
        status: "won",
        entityRef: productRow.brandShortcode
          ? { entityKind: "vendor", entityId: productRow.brandShortcode }
          : subject,
        evidenceRef: brandDecision ? opaqueRef("dec", brandDecision.id) : null,
      }),
    );
  }
  if (productRow.model) {
    const modelDecision = latestDecisionByField.get("model");
    candidates.push(
      makeCandidate({
        idSeed: `${code}:model`,
        layerKey: modelDecision?.actorKind === "member" ? "manual" : "order",
        sourceLabel: "Model identifier",
        value: productRow.model,
        status: candidates.length === 0 ? "won" : "fallback",
        entityRef: subject,
        evidenceRef: modelDecision ? opaqueRef("dec", modelDecision.id) : null,
      }),
    );
  }
  return makeFactRow({
    id: "brand-model",
    label: "Brand & model",
    effectiveValue:
      [productRow.brandName, productRow.model].filter(Boolean).join(" · ") ||
      null,
    whyField: "brandId",
    candidates:
      candidates.length > 0
        ? candidates
        : [
            makeCandidate({
              idSeed: `${code}:brand:unset`,
              layerKey: "order",
              sourceLabel: "Catalog identity",
              value: "No brand or model recorded",
              status: "unset",
            }),
          ],
  });
}

function buildProductApparelFact(
  code: string,
  subject: EntityRef,
  productRow: {
    sizeSystem: string | null;
    size: string | null;
    color: string | null;
    fit: string | null;
  },
  latestOrderRef: EntityRef | null,
  latestDecisionByField: ReadonlyMap<string, DecisionRow>,
): ProvenanceFactRow {
  const parts = [
    productRow.sizeSystem && productRow.size
      ? `${productRow.sizeSystem} ${productRow.size}`
      : productRow.size,
    productRow.color,
    productRow.fit,
  ].filter((part): part is string => Boolean(part?.trim()));
  if (parts.length === 0) {
    return makeFactRow({
      id: "apparel-variant",
      label: "Size & color",
      effectiveValue: null,
      whyField: "size",
      candidates: [
        makeCandidate({
          idSeed: `${code}:apparel:unset`,
          layerKey: "photo",
          sourceLabel: "Apparel specs",
          value: "No structured size, color, or fit recorded",
          status: "unset",
        }),
      ],
    });
  }
  const sizeDecision =
    latestDecisionByField.get("size") ?? latestDecisionByField.get("color");
  const layerKey: ProvenanceLayerKey =
    sizeDecision?.actorKind === "member"
      ? "manual"
      : latestOrderRef
        ? "order"
        : "photo";
  return makeFactRow({
    id: "apparel-variant",
    label: "Size & color",
    effectiveValue: parts.join(" · "),
    whyField: "size",
    candidates: [
      makeCandidate({
        idSeed: `${code}:apparel:primary`,
        layerKey,
        sourceLabel:
          layerKey === "manual"
            ? "Member apparel spec"
            : latestOrderRef
              ? `Order ${latestOrderRef.entityId}`
              : "Photo / tag record",
        value: parts.join(" · "),
        status: "won",
        entityRef: latestOrderRef ?? subject,
        evidenceRef: sizeDecision ? opaqueRef("dec", sizeDecision.id) : null,
      }),
    ],
  });
}

function buildProductCareFact(
  code: string,
  subject: EntityRef,
  productRow: {
    materialComposition: string | null;
    careInstructions: string | null;
    season: string | null;
  },
  latestDecisionByField: ReadonlyMap<string, DecisionRow>,
): ProvenanceFactRow {
  const parts = [
    productRow.materialComposition,
    productRow.careInstructions,
    productRow.season,
  ].filter((part): part is string => Boolean(part?.trim()));
  return makeFactRow({
    id: "apparel-care",
    label: "Material & care",
    effectiveValue: parts.length > 0 ? parts.join(" · ") : null,
    whyField: "materialComposition",
    candidates:
      parts.length > 0
        ? [
            makeCandidate({
              idSeed: `${code}:care:primary`,
              layerKey:
                latestDecisionByField.get("materialComposition")?.actorKind ===
                "member"
                  ? "manual"
                  : "photo",
              sourceLabel: "Garment care & fiber specs",
              value: parts.join(" · "),
              status: "won",
              entityRef: subject,
            }),
          ]
        : [
            makeCandidate({
              idSeed: `${code}:care:unset`,
              layerKey: "photo",
              sourceLabel: "Garment care tag",
              value: "Missing care-tag OCR or retailer specs",
              status: "unset",
            }),
          ],
  });
}

function buildProductCategoryFact(
  code: string,
  productRow: { categoryShortcode: string | null; categoryName: string | null },
  latestDecisionByField: ReadonlyMap<string, DecisionRow>,
): ProvenanceFactRow {
  const categoryDecision = latestDecisionByField.get("categoryId");
  return makeFactRow({
    id: "category",
    label: "Category",
    effectiveValue: productRow.categoryName ?? null,
    whyField: "categoryId",
    candidates: productRow.categoryName
      ? [
          makeCandidate({
            idSeed: `${code}:category`,
            layerKey:
              categoryDecision?.actorKind === "member" ? "manual" : "policy",
            sourceLabel: productRow.categoryShortcode
              ? `Category ${productRow.categoryShortcode}`
              : "Category",
            value: productRow.categoryName,
            status: "won",
            entityRef: productRow.categoryShortcode
              ? {
                  entityKind: "productCategory",
                  entityId: productRow.categoryShortcode,
                }
              : null,
            evidenceRef: categoryDecision
              ? opaqueRef("dec", categoryDecision.id)
              : null,
          }),
        ]
      : [
          makeCandidate({
            idSeed: `${code}:category:unset`,
            layerKey: "policy",
            sourceLabel: "Category taxonomy",
            value: "Uncategorized",
            status: "unset",
          }),
        ],
  });
}

function buildProductPriceFact(
  code: string,
  subject: EntityRef,
  catalogPrice: number | null,
  expenseRows: ReadonlyArray<{
    shortcode: string;
    cost: bigint | null;
    productQuantity: number | null;
    date: string | null;
    purchaseShortcode: string | null;
  }>,
  settlements: ReadonlyMap<string, SettlementSummary>,
): ProvenanceFactRow {
  const netSpendMinor = expenseRows.reduce(
    (sum, row) => sum + (row.cost ?? 0n),
    0n,
  );
  const candidates: ProvenanceFactCandidate[] = [];
  if (expenseRows.length > 0) {
    const latestExpense = expenseRows[0]!;
    const qty =
      latestExpense.productQuantity && latestExpense.productQuantity > 0
        ? latestExpense.productQuantity
        : 1;
    const unitMinor =
      latestExpense.cost !== null
        ? BigInt(Math.round(Number(latestExpense.cost) / qty))
        : null;
    candidates.push(
      makeCandidate({
        idSeed: `${code}:price:expense:${latestExpense.shortcode}`,
        layerKey: "order",
        sourceLabel: latestExpense.purchaseShortcode
          ? `Purchase ${latestExpense.purchaseShortcode}`
          : `Expense ${latestExpense.shortcode}`,
        value:
          unitMinor !== null
            ? `${formatMinorDollars(unitMinor)}/ea (${formatMinorDollars(netSpendMinor)} net)`
            : formatMinorDollars(netSpendMinor),
        status: "won",
        entityRef: { entityKind: "expense", entityId: latestExpense.shortcode },
        observedAt: latestExpense.date ?? null,
      }),
    );
  }
  if (catalogPrice !== null) {
    candidates.push(
      makeCandidate({
        idSeed: `${code}:price:manual`,
        layerKey: "manual",
        sourceLabel: "Catalog reference price",
        value: formatDecimalDollars(catalogPrice),
        status: candidates.length === 0 ? "won" : "overridden",
        reason:
          candidates.length > 0
            ? "Overridden by settled purchase expense"
            : "Manual catalog price",
        entityRef: subject,
      }),
    );
  }
  for (const settlement of settlements.values()) {
    for (const tx of settlement.transactions.slice(0, 2)) {
      candidates.push(
        makeCandidate({
          idSeed: `${code}:settlement:${tx.txShortcode}`,
          layerKey: "bank",
          sourceLabel: `Bank ${tx.txShortcode} (${tx.accountName})`,
          value: `${formatMinorDollars(tx.amountMinor)} settled`,
          status: candidates.length === 0 ? "won" : "overridden",
          reason: "Bank statement settlement",
          entityRef: {
            entityKind: "financialTransaction",
            entityId: tx.txShortcode,
          },
          observedAt: tx.date,
        }),
      );
    }
  }
  return makeFactRow({
    id: "unit-price",
    label: "Unit price & spend",
    effectiveValue: candidates.find((c) => c.status === "won")?.value ?? null,
    whyField: "unitPrice",
    candidates:
      candidates.length > 0
        ? candidates
        : [
            makeCandidate({
              idSeed: `${code}:price:unset`,
              layerKey: "order",
              sourceLabel: "Pricing",
              value: "No purchase or reference price recorded",
              status: "unset",
            }),
          ],
  });
}

function buildProductStockFact(
  code: string,
  inventoryRows: ReadonlyArray<{
    shortcode: string;
    locationName: string;
    amountValue: number;
    amountUnit: string;
    sourceExpenseId: string | null;
  }>,
  expenseRows: ReadonlyArray<{ id: string; shortcode: string }>,
  acquiredAt: string | null,
  latestOrderRef: EntityRef | null,
): ProvenanceFactRow {
  const candidates: ProvenanceFactCandidate[] = inventoryRows.map(
    (entry, index) => {
      const linkedExpense = entry.sourceExpenseId
        ? expenseRows.find((row) => row.id === entry.sourceExpenseId)
        : null;
      return makeCandidate({
        idSeed: `${code}:stock:${entry.shortcode}`,
        layerKey: linkedExpense ? "order" : "photo",
        sourceLabel: `Inventory ${entry.shortcode}${linkedExpense ? ` · ${linkedExpense.shortcode}` : ""}`,
        value: `${entry.locationName} · Qty ${entry.amountValue} ${entry.amountUnit}`,
        status: index === 0 ? "won" : "fallback",
        reason: linkedExpense
          ? `Durably linked to acquisition ${linkedExpense.shortcode}`
          : "Physical count on hand",
        entityRef: { entityKind: "inventory", entityId: entry.shortcode },
      });
    },
  );
  if (acquiredAt && candidates.length === 0) {
    candidates.push(
      makeCandidate({
        idSeed: `${code}:timeline:acquired`,
        layerKey: "order",
        sourceLabel: "Acquisition history",
        value: `Acquired ${acquiredAt} (not stocked)`,
        status: "won",
        entityRef: latestOrderRef,
      }),
    );
  }
  return makeFactRow({
    id: "location-stock",
    label: "Location & stock",
    effectiveValue:
      inventoryRows.length > 0
        ? inventoryRows
            .slice(0, 2)
            .map(
              (entry) =>
                `${entry.locationName} (${entry.amountValue} ${entry.amountUnit})`,
            )
            .join(", ")
        : null,
    whyField: "owners",
    candidates:
      candidates.length > 0
        ? candidates
        : [
            makeCandidate({
              idSeed: `${code}:stock:unset`,
              layerKey: "photo",
              sourceLabel: "Inventory",
              value: "Not currently stocked",
              status: "unset",
            }),
          ],
  });
}

function buildProductOwnerRoleAndFact(
  code: string,
  inventoryRows: ReadonlyArray<{
    id: string;
    shortcode: string;
    amountValue: number;
    ownershipMode: string;
    ownerLedgerPartyId: string | null;
    ownerShortcode: string | null;
    ownerName: string | null;
  }>,
  ownershipTraces: ReadonlyMap<
    string,
    {
      ownership: {
        effectiveOwner: { id: string; name: string } | null;
        source: string;
      };
    }
  >,
): { role: ProvenanceRoleAttribution; fact: ProvenanceFactRow } {
  const candidates: ProvenanceFactCandidate[] = [];
  const sharesMap = new Map<
    string,
    { ref: EntityRef | null; name: string; count: number }
  >();
  let hasExplicit = false;
  let hasHousehold = false;

  for (const entry of inventoryRows) {
    const trace = ownershipTraces.get(entry.id);
    const explicit = entry.ownershipMode === "explicit";
    const effectiveOwner =
      trace?.ownership.effectiveOwner ??
      (explicit && entry.ownerShortcode && entry.ownerName
        ? { id: entry.ownerShortcode, name: entry.ownerName }
        : null);
    if (explicit) hasExplicit = true;
    if (explicit && !entry.ownerLedgerPartyId) hasHousehold = true;
    const ownerLabel = effectiveOwner
      ? effectiveOwner.name
      : explicit
        ? "Household"
        : "Unknown";
    const ownerKey = effectiveOwner?.id ?? (explicit ? "household" : "unknown");
    const existing = sharesMap.get(ownerKey) ?? {
      ref: effectiveOwner
        ? { entityKind: "ledgerParty" as const, entityId: effectiveOwner.id }
        : null,
      name: ownerLabel,
      count: 0,
    };
    existing.count += Math.max(1, entry.amountValue);
    sharesMap.set(ownerKey, existing);
    candidates.push(
      makeCandidate({
        idSeed: `${code}:owner:${entry.shortcode}`,
        layerKey: explicit ? "manual" : "photo",
        sourceLabel: `Inventory ${entry.shortcode}`,
        value: ownerLabel,
        status: candidates.length === 0 ? "won" : "fallback",
        reason: explicit
          ? "Explicit inventory ownership"
          : `Inherited (${trace?.ownership.source ?? "unknown"})`,
        entityRef: { entityKind: "inventory", entityId: entry.shortcode },
      }),
    );
  }

  const total = [...sharesMap.values()].reduce((sum, i) => sum + i.count, 0);
  const shares: ProvenancePartyShare[] =
    total > 0
      ? [...sharesMap.values()].map((item) => ({
          partyRef: item.ref,
          partyName: item.name,
          sharePercent: Math.round((item.count / total) * 1000) / 10,
          amountMinor: null,
        }))
      : [];

  return {
    role: {
      role: "physical_owner",
      label: "Physical Owner",
      summary: summarizeShares(shares),
      state:
        shares.length === 0
          ? "unset"
          : hasHousehold && shares.length === 1
            ? "household"
            : shares.length === 1
              ? "resolved"
              : "mixed",
      tier: hasExplicit ? "member_override" : "primary_evidence",
      layerKey: hasExplicit ? "manual" : "photo",
      sourceLabel: inventoryRows[0]
        ? `Inventory ${inventoryRows[0].shortcode}`
        : null,
      sourceRef: inventoryRows[0]
        ? { entityKind: "inventory", entityId: inventoryRows[0].shortcode }
        : null,
      whyField: "owners",
      shares,
    },
    fact: makeFactRow({
      id: "owner",
      label: "Owner / Wearer",
      effectiveValue: shares.length > 0 ? summarizeShares(shares) : null,
      whyField: "owners",
      candidates:
        candidates.length > 0
          ? candidates
          : [
              makeCandidate({
                idSeed: `${code}:owner:unset`,
                layerKey: "policy",
                sourceLabel: "Inventory ownership",
                value: "No physical owner recorded",
                status: "unset",
              }),
            ],
    }),
  };
}

async function loadPurchaseProvenance(
  context: EntityKernelContext,
  internalId: string,
  subject: EntityRef,
): Promise<EntityProvenanceContribution> {
  const client = unwrapDb(context.db);
  const purchaseUuid = parseEntityId("purchase", internalId);
  const code = subject.entityId;
  const facts: ProvenanceFactRow[] = [];

  const [purchaseRow] = await client
    .select({
      id: purchase.id,
      shortcode: purchase.shortcode,
      statedTotal: purchase.statedTotal,
      spendingCategoryOrigin: purchase.spendingCategoryOrigin,
      vendorShortcode: vendor.shortcode,
      vendorName: vendor.name,
      spendingCategoryShortcode: spendingCategory.shortcode,
      spendingCategoryName: spendingCategory.name,
    })
    .from(purchase)
    .innerJoin(vendor, eq(vendor.id, purchase.vendorId))
    .leftJoin(
      spendingCategory,
      and(
        eq(spendingCategory.id, purchase.spendingCategoryId),
        notDeleted(spendingCategory),
      ),
    )
    .where(and(eq(purchase.id, purchaseUuid), notDeleted(purchase)))
    .limit(1);

  const [expenseRows, purchasers, settlements, observations, linkedInventory] =
    await Promise.all([
      client
        .select({
          id: expense.id,
          shortcode: expense.shortcode,
          cost: expense.cost,
        })
        .from(expense)
        .where(and(eq(expense.purchaseId, purchaseUuid), notDeleted(expense)))
        .limit(40),
      loadPurchasersForPurchaseIds(context.db, [purchaseUuid]),
      loadSettlementsForPurchases(context.db, [purchaseUuid]),
      loadAuthorizedObservationsForPurchases(
        context.db,
        context.actorContext.userId,
        [purchaseUuid],
      ),
      client
        .select({
          id: inventoryEntry.id,
          shortcode: inventoryEntry.shortcode,
          productId: inventoryEntry.productId,
          ownershipMode: inventoryEntry.ownershipMode,
          ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
          locationName: location.name,
        })
        .from(inventoryEntry)
        .innerJoin(
          location,
          and(eq(location.id, inventoryEntry.locationId), notDeleted(location)),
        )
        .where(
          and(
            eq(inventoryEntry.sourcePurchaseId, purchaseUuid),
            notDeleted(inventoryEntry),
          ),
        )
        .limit(20),
    ]);

  const [attributions, ownershipTraces] = await Promise.all([
    loadAttributionsForExpenses(
      context.db,
      expenseRows.map((row) => row.id),
    ),
    linkedInventory.length > 0
      ? loadStoredInventoryOwnershipTraces(context.db, linkedInventory)
      : Promise.resolve(new Map()),
  ]);

  const settlement = settlements.get(purchaseUuid);
  const purchaserInfo = purchasers.get(purchaseUuid);

  if (purchaseRow) {
    facts.push(
      makeFactRow({
        id: "vendor",
        label: "Merchant / Vendor",
        effectiveValue: purchaseRow.vendorName,
        whyField: "vendorId",
        candidates: [
          makeCandidate({
            idSeed: `${code}:vendor`,
            layerKey: "order",
            sourceLabel: `Vendor ${purchaseRow.vendorShortcode}`,
            value: purchaseRow.vendorName,
            status: "won",
            entityRef: {
              entityKind: "vendor",
              entityId: purchaseRow.vendorShortcode,
            },
          }),
        ],
      }),
    );

    const expenseNetMinor = expenseRows.reduce(
      (sum, row) => sum + (row.cost ?? 0n),
      0n,
    );
    const totalCandidates: ProvenanceFactCandidate[] = [];
    if (expenseRows.length > 0) {
      totalCandidates.push(
        makeCandidate({
          idSeed: `${code}:total:expenses`,
          layerKey: "order",
          sourceLabel: countLabel(expenseRows.length, "booked expense line"),
          value: formatMinorDollars(expenseNetMinor),
          status: "won",
          entityRef: {
            entityKind: "expense",
            entityId: expenseRows[0]!.shortcode,
          },
        }),
      );
    }
    if (settlement && settlement.transactions.length > 0) {
      totalCandidates.push(
        makeCandidate({
          idSeed: `${code}:total:bank`,
          layerKey: "bank",
          sourceLabel: `Settled via ${settlement.transactions[0]!.accountName}`,
          value: formatMinorDollars(settlement.totalAllocatedMinor),
          status: totalCandidates.length === 0 ? "won" : "overridden",
          reason: "Bank settlement allocation",
          entityRef: {
            entityKind: "financialTransaction",
            entityId: settlement.transactions[0]!.txShortcode,
          },
        }),
      );
    }
    if (purchaseRow.statedTotal !== null) {
      totalCandidates.push(
        makeCandidate({
          idSeed: `${code}:total:stated`,
          layerKey: "order",
          sourceLabel: "Receipt stated total",
          value: formatMinorDollars(purchaseRow.statedTotal),
          status: totalCandidates.length === 0 ? "won" : "overridden",
          entityRef: subject,
        }),
      );
    }
    facts.push(
      makeFactRow({
        id: "order-total",
        label: "Net spend & settlement",
        effectiveValue: totalCandidates[0]?.value ?? null,
        whyField: null,
        candidates: totalCandidates,
      }),
    );

    facts.push(
      makeFactRow({
        id: "spending-category",
        label: "Spending category",
        effectiveValue: purchaseRow.spendingCategoryName ?? null,
        whyField: "spendingCategoryId",
        candidates: purchaseRow.spendingCategoryName
          ? [
              makeCandidate({
                idSeed: `${code}:spendingCategory`,
                layerKey:
                  purchaseRow.spendingCategoryOrigin === "manual"
                    ? "manual"
                    : "policy",
                sourceLabel:
                  purchaseRow.spendingCategoryOrigin === "manual"
                    ? "Member spending category"
                    : "Inherited category rule",
                value: purchaseRow.spendingCategoryName,
                status: "won",
                entityRef: purchaseRow.spendingCategoryShortcode
                  ? {
                      entityKind: "spendingCategory",
                      entityId: purchaseRow.spendingCategoryShortcode,
                    }
                  : null,
              }),
            ]
          : [
              makeCandidate({
                idSeed: `${code}:spendingCategory:unset`,
                layerKey: "policy",
                sourceLabel: "Spending classification",
                value: "Uncategorized",
                status: "unset",
              }),
            ],
      }),
    );

    const purchaserCandidates: ProvenanceFactCandidate[] = [];
    if (purchaserInfo?.overrideShortcode && purchaserInfo.overrideName) {
      purchaserCandidates.push(
        makeCandidate({
          idSeed: `${code}:purchaser:override`,
          layerKey: "manual",
          sourceLabel: "Member purchaser override",
          value: purchaserInfo.overrideName,
          status: "won",
          entityRef: {
            entityKind: "ledgerParty",
            entityId: purchaserInfo.overrideShortcode,
          },
        }),
      );
    } else if (
      purchaserInfo?.purchaserShortcode &&
      purchaserInfo.purchaserName
    ) {
      purchaserCandidates.push(
        makeCandidate({
          idSeed: `${code}:purchaser:derived`,
          layerKey: purchaserInfo.sourceLayer,
          sourceLabel: purchaserInfo.sourceLabel ?? "Derived purchaser",
          value: purchaserInfo.purchaserName,
          status: "won",
          entityRef: purchaserInfo.sourceRef,
        }),
      );
    }
    if (settlement?.transactions[0]?.cardholderName) {
      const tx = settlement.transactions[0]!;
      if (
        !purchaserCandidates.some(
          (c) => c.layerKey === "bank" && c.value === tx.cardholderName,
        )
      ) {
        purchaserCandidates.push(
          makeCandidate({
            idSeed: `${code}:purchaser:card`,
            layerKey: "bank",
            sourceLabel: `Cardholder · ${tx.accountName}`,
            value: tx.cardholderName!,
            status: purchaserCandidates.length === 0 ? "won" : "overridden",
            entityRef: {
              entityKind: "financialAccount",
              entityId: tx.accountShortcode,
            },
          }),
        );
      }
    }
    facts.push(
      makeFactRow({
        id: "purchaser",
        label: "Purchaser",
        effectiveValue: purchaserInfo?.purchaserName ?? null,
        whyField: "purchaserId",
        candidates:
          purchaserCandidates.length > 0
            ? purchaserCandidates
            : [
                makeCandidate({
                  idSeed: `${code}:purchaser:unset`,
                  layerKey: "order",
                  sourceLabel: "Purchaser evidence",
                  value: "Unknown",
                  status: "unset",
                }),
              ],
      }),
    );

    if (linkedInventory.length > 0) {
      facts.push(
        makeFactRow({
          id: "physical-copies",
          label: "Linked physical copies",
          effectiveValue: countLabel(linkedInventory.length, "inventory copy"),
          whyField: null,
          candidates: linkedInventory.slice(0, 4).map((entry, idx) =>
            makeCandidate({
              idSeed: `${code}:inv:${entry.shortcode}`,
              layerKey: "photo",
              sourceLabel: `Inventory ${entry.shortcode}`,
              value: entry.locationName,
              status: idx === 0 ? "won" : "fallback",
              entityRef: { entityKind: "inventory", entityId: entry.shortcode },
            }),
          ),
        }),
      );
    }

    if (observations.authorized.length > 0) {
      facts.push(
        makeFactRow({
          id: "source-observations",
          label: "Retained source captures",
          effectiveValue: countLabel(
            observations.authorized.length,
            "authorized capture",
          ),
          whyField: null,
          candidates: observations.authorized.slice(0, 4).map((obs, idx) =>
            makeCandidate({
              idSeed: `${code}:obs:${obs.evidenceRef}`,
              layerKey: "order",
              sourceLabel: `Capture (${obs.sourceKind})`,
              value: obs.sourceKind,
              status: idx === 0 ? "won" : "fallback",
              evidenceRef: obs.evidenceRef,
              observedAt: obs.observedAt,
            }),
          ),
        }),
      );
    }
  }

  const funderShares = buildPartyShares(
    attributions.filter((row) => row.role === "funder"),
  );
  const cardShares = buildSettlementPartyShares(settlement?.transactions ?? []);
  const beneficiaryShares = buildPartyShares(
    attributions.filter((row) => row.role === "beneficiary"),
  );
  const invOwnerShares = buildPartyShares(
    linkedInventory.map((entry) => {
      const trace = ownershipTraces.get(entry.id);
      return {
        partyShortcode: trace?.ownership.effectiveOwner?.id ?? null,
        partyName:
          trace?.ownership.effectiveOwner?.name ??
          (entry.ownershipMode === "explicit" ? "Household" : "Unknown"),
        weight: 1,
        costMinor: null,
      };
    }),
  );

  return {
    facts,
    roles: [
      buildPurchaserRole(purchaserInfo, "purchaserId"),
      buildFunderRole({
        funderShares,
        cardShares,
        fallbackAccount: settlement?.transactions[0] ?? null,
        explicitSourceRef: subject,
        whyField: null,
      }),
      buildBeneficiaryRole({
        shares: beneficiaryShares,
        sourceLabel: "ExpenseAttribution (beneficiary)",
        sourceRef: expenseRows[0]
          ? { entityKind: "expense", entityId: expenseRows[0].shortcode }
          : null,
        whyField: null,
      }),
      {
        role: "physical_owner",
        label: "Physical Owner",
        summary: summarizeShares(invOwnerShares),
        state:
          invOwnerShares.length === 0
            ? "unset"
            : invOwnerShares.length === 1
              ? "resolved"
              : "mixed",
        tier: "primary_evidence",
        layerKey: "photo",
        sourceLabel: linkedInventory[0]
          ? `Inventory ${linkedInventory[0].shortcode}`
          : null,
        sourceRef: linkedInventory[0]
          ? { entityKind: "inventory", entityId: linkedInventory[0].shortcode }
          : null,
        whyField: null,
        shares: invOwnerShares,
      },
    ],
    redactedSources: observations.redactedCount,
  };
}

function buildExpenseCoreFacts(input: {
  code: string;
  subject: EntityRef;
  expenseRow: {
    cost: bigint | null;
    date: string | null;
    lineKind: string;
    productShortcode: string | null;
    productName: string | null;
    purchaseShortcode: string | null;
    spendingCategoryShortcode: string | null;
    spendingCategoryName: string | null;
  };
  settlement: SettlementSummary | undefined;
  linkedCopies: ReadonlyArray<{ shortcode: string; locationName: string }>;
  latestDecisionByField: ReadonlyMap<string, DecisionRow>;
}): ProvenanceFactRow[] {
  const {
    code,
    subject,
    expenseRow,
    settlement,
    linkedCopies,
    latestDecisionByField,
  } = input;
  const bankFallback = settlement?.transactions[0]
    ? [
        makeCandidate({
          idSeed: `${code}:bank`,
          layerKey: "bank",
          sourceLabel: `Bank ${settlement.transactions[0].txShortcode}`,
          value: `${formatMinorDollars(settlement.totalAllocatedMinor)} order settlement`,
          status: "overridden",
          entityRef: {
            entityKind: "financialTransaction",
            entityId: settlement.transactions[0].txShortcode,
          },
        }),
      ]
    : [];
  const productLayer: ProvenanceLayerKey =
    latestDecisionByField.get("productId")?.actorKind === "member"
      ? "manual"
      : "order";
  const categoryLayer: ProvenanceLayerKey =
    latestDecisionByField.get("spendingCategoryId")?.actorKind === "member"
      ? "manual"
      : "policy";
  return [
    makeFactRow({
      id: "cost-role",
      label: "Booked cost & role",
      effectiveValue: `${formatMinorDollars(expenseRow.cost)} (${expenseRow.lineKind})`,
      whyField: "lineKind",
      candidates: [
        makeCandidate({
          idSeed: `${code}:cost`,
          layerKey: "order",
          sourceLabel: expenseRow.purchaseShortcode
            ? `Purchase ${expenseRow.purchaseShortcode}`
            : "Expense ledger line",
          value: `${formatMinorDollars(expenseRow.cost)} · ${expenseRow.lineKind}`,
          status: "won",
          entityRef: expenseRow.purchaseShortcode
            ? {
                entityKind: "purchase",
                entityId: expenseRow.purchaseShortcode,
              }
            : subject,
          observedAt: expenseRow.date ?? null,
        }),
        ...bankFallback,
      ],
    }),
    makeFactRow({
      id: "product",
      label: "Linked product",
      effectiveValue: expenseRow.productName ?? null,
      whyField: "productId",
      candidates:
        expenseRow.productShortcode && expenseRow.productName
          ? [
              makeCandidate({
                idSeed: `${code}:product`,
                layerKey: productLayer,
                sourceLabel: `Product ${expenseRow.productShortcode}`,
                value: expenseRow.productName,
                status: "won",
                entityRef: {
                  entityKind: "product",
                  entityId: expenseRow.productShortcode,
                },
              }),
            ]
          : [
              makeCandidate({
                idSeed: `${code}:product:unset`,
                layerKey: "order",
                sourceLabel: "Product binding",
                value: "Unbound expense line",
                status: "unset",
              }),
            ],
    }),
    makeFactRow({
      id: "spending-category",
      label: "Spending category",
      effectiveValue: expenseRow.spendingCategoryName ?? null,
      whyField: "spendingCategoryId",
      candidates: expenseRow.spendingCategoryName
        ? [
            makeCandidate({
              idSeed: `${code}:spendingCat`,
              layerKey: categoryLayer,
              sourceLabel: expenseRow.spendingCategoryShortcode
                ? `Category ${expenseRow.spendingCategoryShortcode}`
                : "Spending category",
              value: expenseRow.spendingCategoryName,
              status: "won",
              entityRef: expenseRow.spendingCategoryShortcode
                ? {
                    entityKind: "spendingCategory",
                    entityId: expenseRow.spendingCategoryShortcode,
                  }
                : null,
            }),
          ]
        : [
            makeCandidate({
              idSeed: `${code}:spendingCat:unset`,
              layerKey: "policy",
              sourceLabel: "Spending classification",
              value: "Uncategorized",
              status: "unset",
            }),
          ],
    }),
    makeFactRow({
      id: "physical-copy",
      label: "Physical copy link",
      effectiveValue:
        linkedCopies.length > 0
          ? linkedCopies
              .map((copy) => `${copy.shortcode} (${copy.locationName})`)
              .join(", ")
          : null,
      whyField: null,
      candidates:
        linkedCopies.length > 0
          ? linkedCopies.map((copy, idx) =>
              makeCandidate({
                idSeed: `${code}:copy:${copy.shortcode}`,
                layerKey: "photo",
                sourceLabel: `Inventory ${copy.shortcode}`,
                value: copy.locationName,
                status: idx === 0 ? "won" : "fallback",
                entityRef: {
                  entityKind: "inventory",
                  entityId: copy.shortcode,
                },
              }),
            )
          : [
              makeCandidate({
                idSeed: `${code}:copy:unset`,
                layerKey: "photo",
                sourceLabel: "Inventory correspondence",
                value: "No physical copy linked yet",
                status: "unset",
              }),
            ],
    }),
  ];
}

async function loadExpenseProvenance(
  context: EntityKernelContext,
  internalId: string,
  subject: EntityRef,
  latestDecisionByField: ReadonlyMap<string, DecisionRow>,
): Promise<EntityProvenanceContribution> {
  const client = unwrapDb(context.db);
  const expenseUuid = parseEntityId("expense", internalId);
  const code = subject.entityId;

  const [expenseRow] = await client
    .select({
      id: expense.id,
      shortcode: expense.shortcode,
      cost: expense.cost,
      date: expense.date,
      lineKind: expense.lineKind,
      productShortcode: product.shortcode,
      productName: product.name,
      purchaseId: expense.purchaseId,
      purchaseShortcode: purchase.shortcode,
      spendingCategoryShortcode: spendingCategory.shortcode,
      spendingCategoryName: spendingCategory.name,
    })
    .from(expense)
    .leftJoin(
      product,
      and(eq(product.id, expense.productId), notDeleted(product)),
    )
    .leftJoin(
      purchase,
      and(eq(purchase.id, expense.purchaseId), notDeleted(purchase)),
    )
    .leftJoin(
      spendingCategory,
      and(
        eq(spendingCategory.id, expense.spendingCategoryId),
        notDeleted(spendingCategory),
      ),
    )
    .where(and(eq(expense.id, expenseUuid), notDeleted(expense)))
    .limit(1);

  const purchaseIds = expenseRow?.purchaseId ? [expenseRow.purchaseId] : [];
  const [attributions, purchasers, settlements, observations, linkedCopies] =
    await Promise.all([
      loadAttributionsForExpenses(context.db, [expenseUuid]),
      loadPurchasersForPurchaseIds(context.db, purchaseIds),
      loadSettlementsForPurchases(context.db, purchaseIds),
      loadAuthorizedObservationsForPurchases(
        context.db,
        context.actorContext.userId,
        purchaseIds,
      ),
      client
        .select({
          id: inventoryEntry.id,
          shortcode: inventoryEntry.shortcode,
          productId: inventoryEntry.productId,
          ownershipMode: inventoryEntry.ownershipMode,
          ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
          locationName: location.name,
        })
        .from(inventoryEntry)
        .innerJoin(
          location,
          and(eq(location.id, inventoryEntry.locationId), notDeleted(location)),
        )
        .where(
          and(
            eq(inventoryEntry.sourceExpenseId, expenseUuid),
            notDeleted(inventoryEntry),
          ),
        )
        .limit(10),
    ]);

  const ownershipTraces =
    linkedCopies.length > 0
      ? await loadStoredInventoryOwnershipTraces(context.db, linkedCopies)
      : new Map();
  const settlement = expenseRow?.purchaseId
    ? settlements.get(expenseRow.purchaseId)
    : undefined;
  const purchaserInfo = expenseRow?.purchaseId
    ? purchasers.get(expenseRow.purchaseId)
    : undefined;

  const facts: ProvenanceFactRow[] = expenseRow
    ? buildExpenseCoreFacts({
        code,
        subject,
        expenseRow,
        settlement,
        linkedCopies,
        latestDecisionByField,
      })
    : [];

  const funderShares = buildPartyShares(
    attributions.filter((row) => row.role === "funder"),
  );
  const cardShares = buildSettlementPartyShares(settlement?.transactions ?? []);
  const beneficiaryShares = buildPartyShares(
    attributions.filter((row) => row.role === "beneficiary"),
  );
  const funderRole = buildFunderRole({
    funderShares,
    cardShares,
    fallbackAccount: settlement?.transactions[0] ?? null,
    explicitSourceRef: subject,
    whyField: "funders",
  });

  facts.push(
    makeFactRow({
      id: "funder",
      label: "Funder split",
      effectiveValue: funderRole.shares.length > 0 ? funderRole.summary : null,
      whyField: "funders",
      candidates: [
        ...(funderShares.length > 0
          ? [
              makeCandidate({
                idSeed: `${code}:funder:explicit`,
                layerKey: "manual",
                sourceLabel: "ExpenseAttribution (funder)",
                value: summarizeShares(funderShares),
                status: "won",
                entityRef: subject,
              }),
            ]
          : []),
        ...(cardShares.length > 0
          ? [
              makeCandidate({
                idSeed: `${code}:funder:card`,
                layerKey: "bank",
                sourceLabel: settlement?.transactions[0]
                  ? `Account ${settlement.transactions[0].accountName}`
                  : "Payment account",
                value: summarizeShares(cardShares),
                status: funderShares.length === 0 ? "won" : "overridden",
                entityRef: settlement?.transactions[0]
                  ? {
                      entityKind: "financialAccount",
                      entityId: settlement.transactions[0].accountShortcode,
                    }
                  : null,
              }),
            ]
          : []),
      ],
    }),
    makeFactRow({
      id: "beneficiary",
      label: "Beneficiary split",
      effectiveValue:
        beneficiaryShares.length > 0
          ? summarizeShares(beneficiaryShares)
          : null,
      whyField: "beneficiaries",
      candidates:
        beneficiaryShares.length > 0
          ? [
              makeCandidate({
                idSeed: `${code}:beneficiary`,
                layerKey: "manual",
                sourceLabel: "ExpenseAttribution (beneficiary)",
                value: summarizeShares(beneficiaryShares),
                status: "won",
                entityRef: subject,
              }),
            ]
          : [
              makeCandidate({
                idSeed: `${code}:beneficiary:unset`,
                layerKey: "policy",
                sourceLabel: "Beneficiary allocation",
                value: "Unassigned",
                status: "unset",
              }),
            ],
    }),
  );

  const firstCopy = linkedCopies[0];
  const firstCopyOwner = firstCopy
    ? (ownershipTraces.get(firstCopy.id)?.ownership.effectiveOwner ?? null)
    : null;

  return {
    facts,
    roles: [
      buildPurchaserRole(purchaserInfo, null),
      funderRole,
      buildBeneficiaryRole({
        shares: beneficiaryShares,
        sourceLabel: "ExpenseAttribution (beneficiary)",
        sourceRef: subject,
        whyField: "beneficiaries",
        tier: "member_override",
        layerKey: "manual",
      }),
      {
        role: "physical_owner",
        label: "Physical Owner",
        summary: firstCopy
          ? (firstCopyOwner?.name ??
            (firstCopy.ownershipMode === "explicit" ? "Household" : "Unknown"))
          : "No linked physical copy",
        state: firstCopy ? "resolved" : "unset",
        tier: "primary_evidence",
        layerKey: "photo",
        sourceLabel: firstCopy ? `Inventory ${firstCopy.shortcode}` : null,
        sourceRef: firstCopy
          ? { entityKind: "inventory", entityId: firstCopy.shortcode }
          : null,
        whyField: null,
        shares: firstCopyOwner
          ? [
              {
                partyRef: {
                  entityKind: "ledgerParty",
                  entityId: firstCopyOwner.id,
                },
                partyName: firstCopyOwner.name,
                sharePercent: 100,
                amountMinor: null,
              },
            ]
          : [],
      },
    ],
    redactedSources: observations.redactedCount,
  };
}

function buildInventoryAcquisitionFact(
  code: string,
  entryRow: {
    sourceExpenseShortcode: string | null;
    sourceExpenseCost: bigint | null;
    sourcePurchaseShortcode: string | null;
  },
): ProvenanceFactRow {
  const candidates: ProvenanceFactCandidate[] = [];
  if (entryRow.sourceExpenseShortcode) {
    candidates.push(
      makeCandidate({
        idSeed: `${code}:acq:expense`,
        layerKey: "order",
        sourceLabel: `Expense ${entryRow.sourceExpenseShortcode}`,
        value:
          entryRow.sourceExpenseCost !== null
            ? formatMinorDollars(entryRow.sourceExpenseCost)
            : entryRow.sourceExpenseShortcode,
        status: "won",
        reason: "Durable physical-copy acquisition link",
        entityRef: {
          entityKind: "expense",
          entityId: entryRow.sourceExpenseShortcode,
        },
      }),
    );
  }
  if (entryRow.sourcePurchaseShortcode) {
    candidates.push(
      makeCandidate({
        idSeed: `${code}:acq:purchase`,
        layerKey: "order",
        sourceLabel: `Purchase ${entryRow.sourcePurchaseShortcode}`,
        value: entryRow.sourcePurchaseShortcode,
        status: entryRow.sourceExpenseShortcode ? "fallback" : "won",
        entityRef: {
          entityKind: "purchase",
          entityId: entryRow.sourcePurchaseShortcode,
        },
      }),
    );
  }
  if (candidates.length === 0) {
    candidates.push(
      makeCandidate({
        idSeed: `${code}:acq:unset`,
        layerKey: "order",
        sourceLabel: "Acquisition correspondence",
        value: "No direct expense link recorded",
        status: "unset",
      }),
    );
  }
  return makeFactRow({
    id: "acquisition-link",
    label: "Acquisition link",
    effectiveValue: entryRow.sourceExpenseShortcode
      ? `${entryRow.sourceExpenseShortcode}${entryRow.sourceExpenseCost !== null ? ` (${formatMinorDollars(entryRow.sourceExpenseCost)})` : ""}`
      : (entryRow.sourcePurchaseShortcode ?? null),
    whyField: null,
    candidates,
  });
}

function buildInventoryOwnerFact(
  code: string,
  subject: EntityRef,
  explicit: boolean,
  effectiveOwner: { id: string; name: string } | null,
  trace: Awaited<
    ReturnType<typeof loadStoredInventoryOwnershipTraces>
  > extends Map<unknown, infer T>
    ? T | undefined
    : never,
): ProvenanceFactRow {
  const ownerCandidates: ProvenanceFactCandidate[] = [];
  if (explicit) {
    ownerCandidates.push(
      makeCandidate({
        idSeed: `${code}:owner:explicit`,
        layerKey: "manual",
        sourceLabel: "Explicit inventory owner",
        value: effectiveOwner?.name ?? "Household",
        status: "won",
        reason: "Explicitly set on inventory entry",
        entityRef: effectiveOwner
          ? {
              entityKind: "ledgerParty",
              entityId: effectiveOwner.id,
            }
          : subject,
      }),
    );
  }
  for (const step of trace?.steps ?? []) {
    if (step.source === "acquisition") continue;
    const stepLayer: ProvenanceLayerKey =
      step.source === "inherited_payment_account" ? "bank" : "order";
    const stepLabel =
      step.source === "inherited_beneficiary"
        ? "Expense beneficiary"
        : step.source === "inherited_vendor_account"
          ? "Vendor account default"
          : "Payment account default";
    const isWinner = !explicit && step.effect === "used";
    ownerCandidates.push(
      makeCandidate({
        idSeed: `${code}:owner:step:${step.source}`,
        layerKey: stepLayer,
        sourceLabel: stepLabel,
        value: step.owner?.name ?? step.reason,
        status: isWinner
          ? "won"
          : step.effect === "blocked"
            ? "blocked"
            : step.effect === "fallback"
              ? "unset"
              : "overridden",
        reason: step.reason,
        entityRef: step.ref ?? null,
      }),
    );
  }
  const effectiveOwnerName =
    effectiveOwner?.name ?? (explicit ? "Household" : null);
  return makeFactRow({
    id: "owner",
    label: "Physical owner",
    effectiveValue: effectiveOwnerName,
    whyField: "ownerLedgerPartyId",
    candidates:
      ownerCandidates.length > 0
        ? ownerCandidates
        : [
            makeCandidate({
              idSeed: `${code}:owner:unset`,
              layerKey: "policy",
              sourceLabel: "Ownership inheritance",
              value: "Unknown",
              status: "unset",
            }),
          ],
  });
}

async function loadInventoryProvenance(
  context: EntityKernelContext,
  internalId: string,
  subject: EntityRef,
): Promise<EntityProvenanceContribution> {
  const client = unwrapDb(context.db);
  const inventoryUuid = parseEntityId("inventory", internalId);
  const code = subject.entityId;

  const [entryRow] = await client
    .select({
      id: inventoryEntry.id,
      shortcode: inventoryEntry.shortcode,
      productId: inventoryEntry.productId,
      locationShortcode: location.shortcode,
      locationName: location.name,
      amountValue: inventoryEntry.amountValue,
      amountUnit: inventoryEntry.amountUnit,
      placement: inventoryEntry.placement,
      ownershipMode: inventoryEntry.ownershipMode,
      ownerLedgerPartyId: inventoryEntry.ownerLedgerPartyId,
      ownerShortcode: ledgerParty.shortcode,
      ownerName: ledgerParty.name,
      sourceExpenseId: inventoryEntry.sourceExpenseId,
      sourcePurchaseId: inventoryEntry.sourcePurchaseId,
      sourceExpenseShortcode: expense.shortcode,
      sourceExpenseCost: expense.cost,
      sourcePurchaseShortcode: purchase.shortcode,
    })
    .from(inventoryEntry)
    .innerJoin(location, eq(location.id, inventoryEntry.locationId))
    .leftJoin(
      ledgerParty,
      and(
        eq(ledgerParty.id, inventoryEntry.ownerLedgerPartyId),
        notDeleted(ledgerParty),
      ),
    )
    .leftJoin(
      expense,
      and(eq(expense.id, inventoryEntry.sourceExpenseId), notDeleted(expense)),
    )
    .leftJoin(
      purchase,
      and(
        eq(purchase.id, inventoryEntry.sourcePurchaseId),
        notDeleted(purchase),
      ),
    )
    .where(
      and(eq(inventoryEntry.id, inventoryUuid), notDeleted(inventoryEntry)),
    )
    .limit(1);

  if (!entryRow) return { facts: [], roles: [], redactedSources: 0 };

  const purchaseIds = entryRow.sourcePurchaseId
    ? [entryRow.sourcePurchaseId]
    : [];
  const [ownershipTraces, purchasers, settlements, observations, attributions] =
    await Promise.all([
      loadStoredInventoryOwnershipTraces(context.db, [entryRow]),
      loadPurchasersForPurchaseIds(context.db, purchaseIds),
      loadSettlementsForPurchases(context.db, purchaseIds),
      loadAuthorizedObservationsForPurchases(
        context.db,
        context.actorContext.userId,
        purchaseIds,
      ),
      entryRow.sourceExpenseId
        ? loadAttributionsForExpenses(context.db, [entryRow.sourceExpenseId])
        : Promise.resolve([]),
    ]);

  const trace = ownershipTraces.get(entryRow.id);
  const explicit = entryRow.ownershipMode === "explicit";
  const effectiveOwner =
    trace?.ownership.effectiveOwner ??
    (explicit && entryRow.ownerShortcode && entryRow.ownerName
      ? { id: entryRow.ownerShortcode, name: entryRow.ownerName }
      : null);
  const effectiveOwnerName =
    effectiveOwner?.name ?? (explicit ? "Household" : null);
  const ownerFact = buildInventoryOwnerFact(
    code,
    subject,
    explicit,
    effectiveOwner,
    trace,
  );

  const facts: ProvenanceFactRow[] = [
    makeFactRow({
      id: "location-stock",
      label: "Location & stock",
      effectiveValue: `${entryRow.locationName} · ${entryRow.amountValue} ${entryRow.amountUnit}`,
      whyField: null,
      candidates: [
        makeCandidate({
          idSeed: `${code}:loc`,
          layerKey: "photo",
          sourceLabel: `Location ${entryRow.locationShortcode}`,
          value: `${entryRow.locationName} (${entryRow.placement})`,
          status: "won",
          entityRef: {
            entityKind: "location",
            entityId: entryRow.locationShortcode,
          },
        }),
      ],
    }),
    buildInventoryAcquisitionFact(code, entryRow),
    ownerFact,
  ];

  const purchaserInfo = entryRow.sourcePurchaseId
    ? purchasers.get(entryRow.sourcePurchaseId)
    : undefined;
  const settlement = entryRow.sourcePurchaseId
    ? settlements.get(entryRow.sourcePurchaseId)
    : undefined;
  const funderShares = buildPartyShares(
    attributions.filter((row) => row.role === "funder"),
  );
  const cardShares = buildSettlementPartyShares(settlement?.transactions ?? []);
  const beneficiaryShares = buildPartyShares(
    attributions.filter((row) => row.role === "beneficiary"),
  );

  return {
    facts,
    roles: [
      buildPurchaserRole(purchaserInfo, null),
      buildFunderRole({
        funderShares,
        cardShares,
        fallbackAccount: settlement?.transactions[0] ?? null,
        explicitSourceRef: entryRow.sourceExpenseShortcode
          ? { entityKind: "expense", entityId: entryRow.sourceExpenseShortcode }
          : null,
        whyField: null,
      }),
      buildBeneficiaryRole({
        shares: beneficiaryShares,
        sourceLabel: entryRow.sourceExpenseShortcode
          ? `Expense ${entryRow.sourceExpenseShortcode}`
          : null,
        sourceRef: entryRow.sourceExpenseShortcode
          ? { entityKind: "expense", entityId: entryRow.sourceExpenseShortcode }
          : null,
        whyField: null,
      }),
      {
        role: "physical_owner",
        label: "Physical Owner",
        summary: effectiveOwnerName ?? "Unknown",
        state: effectiveOwner ? "resolved" : explicit ? "household" : "unset",
        tier:
          ownerFact.winningTier ??
          (explicit ? "member_override" : "primary_evidence"),
        layerKey: ownerFact.winningLayer ?? (explicit ? "manual" : "order"),
        sourceLabel: explicit
          ? "Explicit inventory owner"
          : `Inherited (${trace?.ownership.source ?? "unknown"})`,
        sourceRef: subject,
        whyField: "ownerLedgerPartyId",
        shares: effectiveOwner
          ? [
              {
                partyRef: {
                  entityKind: "ledgerParty",
                  entityId: effectiveOwner.id,
                },
                partyName: effectiveOwner.name,
                sharePercent: 100,
                amountMinor: null,
              },
            ]
          : [],
      },
    ],
    redactedSources: observations.redactedCount,
  };
}

function loadGenericProvenance(
  entity: EntityProvenanceGraphInput["entity"],
  record: Record<string, unknown>,
  subject: EntityRef,
  latestDecisionByField: ReadonlyMap<string, DecisionRow>,
): EntityProvenanceContribution {
  const model = entityFieldModels[entity];
  const facts: ProvenanceFactRow[] = [];
  for (const field of model.fields) {
    if (!field.explanation) continue;
    const envelope = fieldEnvelopeFor(record, field.readKey ?? field.key);
    const rawValue = envelope
      ? fieldValueOf(envelope)
      : record[field.readKey ?? field.key];
    const formatted = formatReadableValue(rawValue);
    const decisionRow = latestDecisionByField.get(field.key);
    const layerKey: ProvenanceLayerKey =
      decisionRow?.actorKind === "member" ? "manual" : "policy";
    facts.push(
      makeFactRow({
        id: `field:${field.key}`,
        label: field.label,
        effectiveValue: formatted,
        whyField: field.key,
        candidates: formatted
          ? [
              makeCandidate({
                idSeed: `${subject.entityId}:${field.key}`,
                layerKey,
                sourceLabel:
                  layerKey === "manual" ? "Member value" : "Derived / stored",
                value: formatted,
                status: "won",
                entityRef: subject,
                evidenceRef: decisionRow
                  ? opaqueRef("dec", decisionRow.id)
                  : null,
              }),
            ]
          : [
              makeCandidate({
                idSeed: `${subject.entityId}:${field.key}:unset`,
                layerKey: "policy",
                sourceLabel: field.label,
                value: "Not recorded",
                status: "unset",
              }),
            ],
      }),
    );
  }
  return { facts, roles: [], redactedSources: 0 };
}

function summarizeGraph(
  facts: readonly ProvenanceFactRow[],
  roles: readonly ProvenanceRoleAttribution[],
  redactedSources: number,
): {
  summary: EntityProvenanceGraphOutput["summary"];
  layers: ProvenanceLayerChip[];
  sources: ProvenanceSourceNode[];
} {
  const sourceMap = new Map<string, ProvenanceSourceNode>();
  const layerCounts = new Map<
    ProvenanceLayerKey,
    { active: number; fallback: number }
  >(LAYER_ORDER.map((key) => [key, { active: 0, fallback: 0 }]));
  const tierCounts = new Map<
    ProvenanceLayerTier,
    {
      winning: number;
      fallback: number;
      sources: Map<string, ProvenanceSourceBadge>;
    }
  >(
    TIER_ORDER.map(({ tier }) => [
      tier,
      { winning: 0, fallback: 0, sources: new Map() },
    ]),
  );

  for (const fact of facts) {
    for (const candidate of fact.candidates) {
      if (candidate.status === "unset") continue;
      const isWin = candidate.status === "won";
      const layerBucket = layerCounts.get(candidate.layerKey)!;
      const tierBucket = tierCounts.get(candidate.tier)!;
      if (isWin) {
        layerBucket.active += 1;
        tierBucket.winning += 1;
      } else {
        layerBucket.fallback += 1;
        tierBucket.fallback += 1;
      }
      const sourceKey = candidate.entityRef
        ? `${candidate.tier}:${candidate.entityRef.entityKind}:${candidate.entityRef.entityId}`
        : `${candidate.tier}:${candidate.evidenceRef ?? candidate.sourceLabel}`;
      if (!tierBucket.sources.has(sourceKey)) {
        tierBucket.sources.set(sourceKey, {
          label: candidate.sourceLabel,
          tier: candidate.tier,
          layerKey: candidate.layerKey,
          entityRef: candidate.entityRef,
          evidenceRef: candidate.evidenceRef,
        });
      }
      const existingNode = sourceMap.get(sourceKey);
      if (existingNode) {
        if (isWin) existingNode.wonCount += 1;
        else existingNode.fallbackCount += 1;
      } else if (sourceMap.size < MAX_SOURCE_NODES) {
        sourceMap.set(sourceKey, {
          id: opaqueRef("src", sourceKey),
          tier: candidate.tier,
          layerKey: candidate.layerKey,
          kind: candidate.entityRef?.entityKind ?? candidate.layerKey,
          label: candidate.sourceLabel,
          detail: candidate.reason,
          entityRef: candidate.entityRef,
          evidenceRef: candidate.evidenceRef,
          wonCount: isWin ? 1 : 0,
          fallbackCount: isWin ? 0 : 1,
        });
      }
    }
  }

  for (const role of roles) {
    if (role.state === "unset") continue;
    const tierBucket = tierCounts.get(role.tier)!;
    const sourceKey = role.sourceRef
      ? `${role.tier}:${role.sourceRef.entityKind}:${role.sourceRef.entityId}`
      : `${role.tier}:role:${role.role}`;
    if (!tierBucket.sources.has(sourceKey) && role.sourceLabel) {
      tierBucket.sources.set(sourceKey, {
        label: role.sourceLabel,
        tier: role.tier,
        layerKey: role.layerKey,
        entityRef: role.sourceRef,
        evidenceRef: null,
      });
    }
  }

  const totalTierSignal = [...tierCounts.values()].reduce(
    (sum, bucket) => sum + bucket.winning * 2 + bucket.fallback,
    0,
  );
  const tiers: ProvenanceTierRing[] = TIER_ORDER.map(({ tier, label }) => {
    const bucket = tierCounts.get(tier)!;
    const score = bucket.winning * 2 + bucket.fallback;
    return {
      tier,
      label,
      winningCount: bucket.winning,
      fallbackCount: bucket.fallback,
      weight:
        totalTierSignal > 0
          ? Math.round((score / totalTierSignal) * 1000) / 1000
          : 0,
      sourceCount: bucket.sources.size,
      sampleSources: [...bucket.sources.values()].slice(
        0,
        MAX_SAMPLE_SOURCES_PER_TIER,
      ),
    };
  });

  const layers: ProvenanceLayerChip[] = LAYER_ORDER.map((key) => {
    const bucket = layerCounts.get(key)!;
    return {
      key,
      tier: LAYER_META[key].tier,
      label: LAYER_META[key].label,
      activeCount: bucket.active,
      fallbackCount: bucket.fallback,
    };
  });

  const resolvedFacts = facts.filter(
    (fact) => fact.state === "resolved",
  ).length;
  const unsetFacts = facts.filter((fact) => fact.state === "unset").length;
  const overriddenFacts = facts.filter((fact) =>
    fact.candidates.some((candidate) => candidate.status === "overridden"),
  ).length;

  const sources = [...sourceMap.values()].sort(
    (a, b) =>
      b.wonCount - a.wonCount ||
      b.fallbackCount - a.fallbackCount ||
      a.label.localeCompare(b.label),
  );

  return {
    summary: {
      totalFacts: facts.length,
      resolvedFacts,
      unsetFacts,
      overriddenFacts,
      redactedSources,
      tiers,
    },
    layers,
    sources,
  };
}

/**
 * Authorized, cursor-paginated entity-level provenance graph powering
 * Option A (Concentric Influence Rings) and Option C (Layer-Peel X-Ray)
 * across Web and SwiftUI.
 */
export async function loadEntityProvenanceGraph(
  context: EntityKernelContext,
  rawInput: EntityProvenanceGraphInput,
): Promise<EntityProvenanceGraphOutput> {
  const input = entityProvenanceGraphInput.parse(rawInput);
  const offset = input.cursor
    ? provenanceCursor.decode(input.cursor).offset
    : 0;

  const kernelEntity = ENTITY_KERNEL_ENTITIES.find(
    (candidate) => candidate === input.entity,
  );
  if (!kernelEntity) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `Provenance graph is not supported for entity ${input.entity}.`,
    );
  }

  // Enforce entity existence, absorbed-code resolution, and member visibility.
  const detailResult = await executeEntityAs(context, "get", {
    entity: kernelEntity,
    id: input.id,
    missing: "null",
  });
  if (!detailResult.item) {
    throw createAppError(
      ENTITY_NOT_FOUND_REASON[kernelEntity],
      `${entityInspectorMetadata[input.entity]?.singular ?? input.entity} ${input.id} not found`,
    );
  }
  const record = z.record(z.string(), z.unknown()).parse(detailResult.item);
  const canonicalShortcode =
    typeof record.id === "string" ? record.id : input.id;
  const subject: EntityRef = {
    entityKind: input.entity,
    entityId: canonicalShortcode,
  };

  const shortcodeEntity = shortcodeEntities.find(
    (candidate) => candidate === input.entity,
  );
  const internalId = shortcodeEntity
    ? await resolveLiveShortcode(
        context.db,
        canonicalShortcode,
        shortcodeEntity,
      )
    : null;
  if (!internalId) {
    throw createAppError(
      ENTITY_NOT_FOUND_REASON[kernelEntity],
      `${entityInspectorMetadata[input.entity]?.singular ?? input.entity} ${canonicalShortcode} not found`,
    );
  }

  const client = unwrapDb(context.db);
  const [imageChain, recordKeys, recentDecisions] = await Promise.all([
    explainImageChain(context, subject),
    client
      .select({
        scopeKind: recordKey.scopeKind,
        scopeKey: recordKey.scopeKey,
        naturalKey: recordKey.naturalKey,
        createdAt: recordKey.createdAt,
      })
      .from(recordKey)
      .where(
        and(
          eq(recordKey.entity, input.entity),
          eq(recordKey.entityId, internalId),
          isNull(recordKey.mergedAt),
          isNull(recordKey.rejectedAt),
        ),
      )
      .orderBy(desc(recordKey.createdAt))
      .limit(12),
    client
      .select({
        id: decision.id,
        field: decision.field,
        actorKind: decision.actorKind,
        kind: decision.kind,
        at: decision.at,
      })
      .from(decision)
      .where(eq(decision.subject, `${input.entity}:${internalId}`))
      .orderBy(desc(decision.at))
      .limit(40),
  ]);

  const latestDecisionByField = new Map<string, DecisionRow>();
  for (const row of recentDecisions) {
    if (row.field && !latestDecisionByField.has(row.field)) {
      latestDecisionByField.set(row.field, {
        id: row.id,
        field: row.field,
        actorKind: row.actorKind,
        kind: row.kind,
        at: row.at,
      });
    }
  }

  const titleField =
    entityInspectorMetadata[input.entity]?.singular ?? input.entity;
  const title =
    (typeof record.name === "string" && record.name.trim()) ||
    (typeof record.displayName === "string" && record.displayName.trim()) ||
    (typeof record.displayLabel === "string" && record.displayLabel.trim()) ||
    `${titleField} ${canonicalShortcode}`;

  const domain =
    input.entity === "product"
      ? await loadProductProvenance(
          context,
          internalId,
          subject,
          latestDecisionByField,
        )
      : input.entity === "purchase"
        ? await loadPurchaseProvenance(context, internalId, subject)
        : input.entity === "expense"
          ? await loadExpenseProvenance(
              context,
              internalId,
              subject,
              latestDecisionByField,
            )
          : input.entity === "inventory"
            ? await loadInventoryProvenance(context, internalId, subject)
            : loadGenericProvenance(
                input.entity,
                record,
                subject,
                latestDecisionByField,
              );

  const facts: ProvenanceFactRow[] = [
    buildCoverFactRow(imageChain, subject),
    ...domain.facts,
  ];

  if (recordKeys.length > 0) {
    facts.push(
      makeFactRow({
        id: "record-identity",
        label: "Ingestion scope keys",
        effectiveValue: countLabel(recordKeys.length, "active scope"),
        whyField: null,
        candidates: recordKeys.slice(0, 4).map((rk, index) => {
          const rkSeed = `${rk.scopeKind}:${rk.scopeKey}:${rk.naturalKey}`;
          const layerKey: ProvenanceLayerKey =
            rk.scopeKind === "purchaseEvent"
              ? "order"
              : rk.scopeKind === "statement" || rk.scopeKind === "bank"
                ? "bank"
                : "policy";
          return makeCandidate({
            idSeed: `${canonicalShortcode}:rk:${rkSeed}`,
            layerKey,
            sourceLabel: `Scope · ${rk.scopeKind}`,
            value: opaqueRef("rk", rkSeed),
            status: index === 0 ? "won" : "fallback",
            reason: "Active canonical RecordKey binding",
            entityRef: subject,
            evidenceRef: opaqueRef("rk", rkSeed),
            observedAt: rk.createdAt.toISOString(),
          });
        }),
      }),
    );
  }

  const { summary, layers, sources } = summarizeGraph(
    facts,
    domain.roles,
    domain.redactedSources,
  );
  const pageFacts = facts.slice(offset, offset + input.pageSize);
  const nextOffset = offset + pageFacts.length;
  const hasMore = nextOffset < facts.length;

  return entityProvenanceGraphOutput.parse({
    subject,
    title,
    evaluatedAt: new Date().toISOString(),
    summary,
    layers,
    roles: domain.roles,
    facts: pageFacts,
    sources,
    page: {
      cursor: input.cursor ?? null,
      nextCursor: hasMore
        ? provenanceCursor.encode({ offset: nextOffset })
        : null,
      pageSize: input.pageSize,
      totalFacts: facts.length,
      hasMore,
    },
  });
}
