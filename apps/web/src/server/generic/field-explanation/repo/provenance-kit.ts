/**
 * The shared vocabulary of an entity provenance graph: candidates, fact rows,
 * party shares and role attributions, and the contribution a domain adapter
 * returns. Pure: domain provenance adapters load their rows and build with
 * these; `entity-provenance-graph.ts` assembles the graph.
 */
import { createHash } from "node:crypto";

import type { EntityRef } from "@cubby/schemas/entity";
import {
  type ProvenanceFactCandidate,
  type ProvenanceFactRow,
  type ProvenanceLayerKey,
  type ProvenanceLayerTier,
  type ProvenancePartyShare,
  type ProvenanceRoleAttribution,
} from "@cubby/schemas/field-explanation";
import { allocateProportionalMinor } from "@cubby/schemas/values/money";
import { z } from "zod";

import { formatCurrency } from "~/lib/number-format";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";

export const MAX_CANDIDATES_PER_FACT = 6;

export const LAYER_META: Record<
  ProvenanceLayerKey,
  { tier: ProvenanceLayerTier; label: string }
> = {
  manual: { tier: "member_override", label: "Member Override" },
  photo: { tier: "primary_evidence", label: "Photo & Tag Evidence" },
  order: { tier: "primary_evidence", label: "Order & Receipt" },
  bank: { tier: "bank_settlement", label: "Bank & Settlement" },
  policy: { tier: "derived_rule", label: "Category & Rules" },
};

export type DecisionRow = {
  id: string;
  field: string;
  actorKind: string;
  kind: string;
  at: Date;
};

export type EntityProvenanceContribution = {
  facts: ProvenanceFactRow[];
  roles: ProvenanceRoleAttribution[];
  redactedSources: number;
};

/**
 * A domain's provenance adapter: the facts, roles and redacted-source count
 * of one live record, read as the context's member. The graph adds the
 * cover image, identity keys and summary itself.
 */
export type ProvenanceAdapter = (
  context: EntityKernelContext,
  internalId: string,
  subject: EntityRef,
  decisions: ReadonlyMap<string, DecisionRow>,
) => Promise<EntityProvenanceContribution>;

export function opaqueRef(prefix: string, seed: string): string {
  const digest = createHash("sha256").update(seed).digest("hex").slice(0, 12);
  return `ev:${prefix}:${digest}`;
}

export function formatMinorDollars(
  minor: bigint | number | null | undefined,
): string {
  if (minor === null || minor === undefined) return "Unknown cost";
  const numeric = typeof minor === "bigint" ? Number(minor) : minor;
  return formatCurrency(numeric / 100);
}

export function formatDecimalDollars(
  amount: number | null | undefined,
): string {
  if (amount === null || amount === undefined || Number.isNaN(amount))
    return formatCurrency(0);
  return formatCurrency(amount);
}

export function formatReadableValue(value: unknown): string | null {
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

export function makeCandidate(input: {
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

export function makeFactRow(input: {
  id: string;
  label: string;
  effectiveValue: string | null;
  state?: ProvenanceFactRow["state"];
  whyField?: string | null;
  candidates: ProvenanceFactCandidate[];
}): ProvenanceFactRow {
  const winnerIndex = input.candidates.findIndex(
    (candidate) => candidate.status === "won",
  );
  const winner = winnerIndex >= 0 ? input.candidates[winnerIndex]! : null;
  const blockedIndex =
    winner === null
      ? input.candidates.findIndex(
          (candidate) => candidate.status === "blocked",
        )
      : -1;
  const decisiveIndex = winnerIndex >= 0 ? winnerIndex : blockedIndex;
  const bounded =
    decisiveIndex >= MAX_CANDIDATES_PER_FACT
      ? [
          ...input.candidates.slice(0, MAX_CANDIDATES_PER_FACT - 1),
          input.candidates[decisiveIndex]!,
        ]
      : input.candidates.slice(0, MAX_CANDIDATES_PER_FACT);
  const derivedState: ProvenanceFactRow["state"] =
    input.state ??
    (winner
      ? "resolved"
      : blockedIndex >= 0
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

export function buildPartyShares(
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
      amountMinor: bigint;
      incomplete: boolean;
    }
  >();

  const partyKey = (row: (typeof rows)[number]) =>
    row.partyShortcode ?? `unresolved:${row.partyName ?? "unknown"}`;

  for (const groupRows of groups.values()) {
    const weighted = groupRows
      .filter((row) => row.weight > 0)
      .sort((a, b) => partyKey(a).localeCompare(partyKey(b)));
    if (weighted.length === 0) continue;
    const cost = weighted[0]?.costMinor ?? null;
    const priced =
      cost !== null && weighted.every((row) => row.costMinor === cost);
    const groupWeight = weighted.reduce((sum, row) => sum + row.weight, 0);
    const allocated = priced
      ? allocateProportionalMinor(
          cost,
          weighted.map((row) => BigInt(row.weight)),
        )
      : [];
    for (const [index, row] of weighted.entries()) {
      const normalizedWeight = row.weight / groupWeight;
      const key = partyKey(row);
      const existing = byParty.get(key) ?? {
        partyRef: row.partyShortcode
          ? { entityKind: "ledgerParty" as const, entityId: row.partyShortcode }
          : null,
        partyName: row.partyName?.trim() || "Unresolved party",
        weightShare: 0,
        amountMinorExact: 0,
        amountMinor: 0n,
        incomplete: false,
      };
      existing.weightShare += normalizedWeight;
      if (priced) {
        existing.amountMinor += allocated[index]!;
        existing.amountMinorExact += Number(cost) * normalizedWeight;
      } else {
        existing.incomplete = true;
      }
      byParty.set(key, existing);
    }
  }

  const entries = [...byParty.values()];
  if (entries.length === 0) return [];

  const allHaveAmounts = entries.every((entry) => !entry.incomplete);
  const totalAbsAmount = entries.reduce(
    (sum, entry) => sum + Math.abs(entry.amountMinorExact),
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
      amountMinor: entry.incomplete ? null : Number(entry.amountMinor),
    }))
    .sort(
      (a, b) =>
        b.sharePercent - a.sharePercent ||
        a.partyName.localeCompare(b.partyName),
    );
}

export function buildSettlementPartyShares(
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

export function summarizeShares(
  shares: readonly ProvenancePartyShare[],
): string {
  if (shares.length === 0) return "Unrecorded";
  if (shares.length === 1 && shares[0]!.sharePercent >= 99.5)
    return shares[0]!.partyName;
  return shares
    .slice(0, 3)
    .map((share) => `${Math.round(share.sharePercent)}% ${share.partyName}`)
    .join(" · ");
}

export type PurchaserResolution = {
  purchaserShortcode: string | null;
  purchaserName: string | null;
  overrideShortcode: string | null;
  overrideName: string | null;
  sourceLayer: ProvenanceLayerKey;
  sourceLabel: string | null;
  sourceRef: EntityRef | null;
};

export type SettlementSummary = {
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

export type ObservationVisibility = {
  authorized: Array<{
    evidenceRef: string;
    sourceKind: string;
    observedAt: string;
    purchaseShortcode: string | null;
  }>;
  redactedCount: number;
};

export function buildPurchaserRole(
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

export function buildFunderRole(input: {
  funderShares: ProvenancePartyShare[];
  cardShares: ProvenancePartyShare[];
  soloPurchaserShares?: ProvenancePartyShare[];
  soloPurchaserSource?: { label: string; ref: EntityRef | null } | null;
  notChargedSource?: { label: string; ref: EntityRef | null } | null;
  fallbackAccount: { accountShortcode: string; accountName: string } | null;
  explicitSourceRef: EntityRef | null;
  whyField: string | null;
}): ProvenanceRoleAttribution {
  const soloShares = input.soloPurchaserShares ?? [];
  const effective =
    input.funderShares.length > 0
      ? input.funderShares
      : input.cardShares.length > 0
        ? input.cardShares
        : soloShares;
  const fromExplicit = input.funderShares.length > 0;
  const fromCard = !fromExplicit && input.cardShares.length > 0;
  const fromSolo = !fromExplicit && !fromCard && soloShares.length > 0;
  const fromNotCharged =
    !fromExplicit && !fromCard && !fromSolo && Boolean(input.notChargedSource);
  return {
    role: "funder",
    label: "Funder",
    summary: fromNotCharged
      ? "Not charged ($0 net)"
      : summarizeShares(effective),
    state: fromNotCharged
      ? "resolved"
      : effective.length === 0
        ? "unset"
        : effective.length === 1
          ? "resolved"
          : "mixed",
    tier: fromExplicit
      ? "member_override"
      : fromSolo || fromNotCharged
        ? "derived_rule"
        : "bank_settlement",
    layerKey: fromExplicit
      ? "manual"
      : fromSolo || fromNotCharged
        ? "policy"
        : "bank",
    sourceLabel: fromExplicit
      ? "ExpenseAttribution (funder)"
      : fromSolo
        ? (input.soloPurchaserSource?.label ??
          "Order purchaser (pre-household)")
        : fromNotCharged
          ? (input.notChargedSource?.label ?? "Verified uncharged Purchase")
          : input.fallbackAccount
            ? `Account ${input.fallbackAccount.accountName}`
            : null,
    sourceRef: fromExplicit
      ? input.explicitSourceRef
      : fromSolo
        ? (input.soloPurchaserSource?.ref ?? null)
        : fromNotCharged
          ? (input.notChargedSource?.ref ?? null)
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

export function buildBeneficiaryRole(input: {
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
