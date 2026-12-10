import { z } from "zod";

import { entityRefSchema, entitySchema } from "./entity-core";

/**
 * Influence ring tier for Option A (Concentric Influence Rings).
 * Ordered from highest human authority to lowest derived fallback.
 */
const provenanceLayerTier = z
  .enum([
    "member_override",
    "primary_evidence",
    "bank_settlement",
    "derived_rule",
  ])
  .meta({ id: "ProvenanceLayerTier" });
export type ProvenanceLayerTier = z.infer<typeof provenanceLayerTier>;

/**
 * Interactive layer chip key for Option C (Layer-Peel X-Ray).
 */
const provenanceLayerKey = z
  .enum(["manual", "photo", "order", "bank", "policy"])
  .meta({ id: "ProvenanceLayerKey" });
export type ProvenanceLayerKey = z.infer<typeof provenanceLayerKey>;

/**
 * Distinct human/household attribution roles layered across purchases, spend, and stock.
 */
const provenanceRoleKind = z
  .enum(["purchaser", "funder", "beneficiary", "physical_owner"])
  .meta({ id: "ProvenanceRoleKind" });

const provenanceFactState = z
  .enum(["resolved", "mixed", "unset", "blocked"])
  .meta({ id: "ProvenanceFactState" });

const provenanceRoleState = z
  .enum(["resolved", "mixed", "household", "unset", "blocked"])
  .meta({ id: "ProvenanceRoleState" });

const provenanceCandidateStatus = z
  .enum(["won", "overridden", "fallback", "blocked", "unset"])
  .meta({ id: "ProvenanceCandidateStatus" });

const provenanceSourceBadge = z
  .object({
    label: z.string(),
    tier: provenanceLayerTier,
    layerKey: provenanceLayerKey,
    entityRef: entityRefSchema.nullable(),
    evidenceRef: z.string().nullable(),
  })
  .meta({ id: "ProvenanceSourceBadge" });
export type ProvenanceSourceBadge = z.infer<typeof provenanceSourceBadge>;

const provenanceTierRing = z
  .object({
    tier: provenanceLayerTier,
    label: z.string(),
    winningCount: z.number().int().nonnegative(),
    fallbackCount: z.number().int().nonnegative(),
    weight: z.number().min(0).max(1),
    sourceCount: z.number().int().nonnegative(),
    sampleSources: z.array(provenanceSourceBadge),
  })
  .meta({ id: "ProvenanceTierRing" });
export type ProvenanceTierRing = z.infer<typeof provenanceTierRing>;

const provenanceLayerChip = z
  .object({
    key: provenanceLayerKey,
    tier: provenanceLayerTier,
    label: z.string(),
    activeCount: z.number().int().nonnegative(),
    fallbackCount: z.number().int().nonnegative(),
  })
  .meta({ id: "ProvenanceLayerChip" });
export type ProvenanceLayerChip = z.infer<typeof provenanceLayerChip>;

const provenancePartyShare = z
  .object({
    partyRef: entityRefSchema.nullable(),
    partyName: z.string(),
    sharePercent: z.number().min(0).max(100),
    amountMinor: z.number().int().nullable(),
  })
  .meta({ id: "ProvenancePartyShare" });
export type ProvenancePartyShare = z.infer<typeof provenancePartyShare>;

const provenanceRoleAttribution = z
  .object({
    role: provenanceRoleKind,
    label: z.string(),
    summary: z.string(),
    state: provenanceRoleState,
    tier: provenanceLayerTier,
    layerKey: provenanceLayerKey,
    sourceLabel: z.string().nullable(),
    sourceRef: entityRefSchema.nullable(),
    whyField: z.string().nullable(),
    shares: z.array(provenancePartyShare),
  })
  .meta({ id: "ProvenanceRoleAttribution" });
export type ProvenanceRoleAttribution = z.infer<
  typeof provenanceRoleAttribution
>;

const provenanceFactCandidate = z
  .object({
    id: z.string(),
    layerKey: provenanceLayerKey,
    tier: provenanceLayerTier,
    sourceLabel: z.string(),
    value: z.string(),
    status: provenanceCandidateStatus,
    reason: z.string().nullable(),
    entityRef: entityRefSchema.nullable(),
    evidenceRef: z.string().nullable(),
    observedAt: z.string().nullable(),
  })
  .meta({ id: "ProvenanceFactCandidate" });
export type ProvenanceFactCandidate = z.infer<typeof provenanceFactCandidate>;

const provenanceFactRow = z
  .object({
    id: z.string(),
    label: z.string(),
    effectiveValue: z.string().nullable(),
    state: provenanceFactState,
    winningLayer: provenanceLayerKey.nullable(),
    winningTier: provenanceLayerTier.nullable(),
    whyField: z.string().nullable(),
    candidates: z.array(provenanceFactCandidate),
  })
  .meta({ id: "ProvenanceFactRow" });
export type ProvenanceFactRow = z.infer<typeof provenanceFactRow>;

const provenanceSourceNode = z
  .object({
    id: z.string(),
    tier: provenanceLayerTier,
    layerKey: provenanceLayerKey,
    kind: z.string(),
    label: z.string(),
    detail: z.string().nullable(),
    entityRef: entityRefSchema.nullable(),
    evidenceRef: z.string().nullable(),
    wonCount: z.number().int().nonnegative(),
    fallbackCount: z.number().int().nonnegative(),
  })
  .meta({ id: "ProvenanceSourceNode" });
export type ProvenanceSourceNode = z.infer<typeof provenanceSourceNode>;

export const entityProvenanceGraphInput = z.object({
  entity: entitySchema,
  id: z.string().min(1),
  cursor: z.string().min(1).optional(),
  pageSize: z.number().int().min(1).max(50).default(16),
});
export type EntityProvenanceGraphInput = z.infer<
  typeof entityProvenanceGraphInput
>;

export const entityProvenanceGraphOutput = z.object({
  subject: entityRefSchema,
  title: z.string(),
  evaluatedAt: z.iso.datetime(),
  summary: z.object({
    totalFacts: z.number().int().nonnegative(),
    resolvedFacts: z.number().int().nonnegative(),
    unsetFacts: z.number().int().nonnegative(),
    overriddenFacts: z.number().int().nonnegative(),
    redactedSources: z.number().int().nonnegative(),
    tiers: z.array(provenanceTierRing),
  }),
  layers: z.array(provenanceLayerChip),
  roles: z.array(provenanceRoleAttribution),
  facts: z.array(provenanceFactRow),
  sources: z.array(provenanceSourceNode),
  page: z.object({
    cursor: z.string().nullable(),
    nextCursor: z.string().nullable(),
    pageSize: z.number().int().positive(),
    totalFacts: z.number().int().nonnegative(),
    hasMore: z.boolean(),
  }),
});
export type EntityProvenanceGraphOutput = z.infer<
  typeof entityProvenanceGraphOutput
>;
