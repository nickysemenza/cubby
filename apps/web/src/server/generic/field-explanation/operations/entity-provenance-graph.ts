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
  type ProvenanceRoleAttribution,
  type ProvenanceSourceBadge,
  type ProvenanceSourceNode,
  type ProvenanceTierRing,
} from "@cubby/schemas/field-explanation";
import { ENTITY_NOT_FOUND_REASON } from "@cubby/schemas/identifiers";
import { countLabel } from "@cubby/shared/pluralize";
import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { unwrapDb } from "~/server/db/helpers/core";
import { decision, recordKey } from "~/server/db/kernel-schema";
import { loadExpenseProvenance } from "~/server/domains/expense/repo/provenance";
import { loadInventoryProvenance } from "~/server/domains/inventory/repo/provenance";
import { loadProductProvenance } from "~/server/domains/product/repo/provenance";
import { loadPurchaseProvenance } from "~/server/domains/purchase/repo/provenance";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { ENTITY_KERNEL_ENTITIES } from "~/server/entity-kernel/contracts";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import { createAppError } from "~/server/errors/app-error";
import {
  type DecisionRow,
  type EntityProvenanceContribution,
  LAYER_META,
  MAX_CANDIDATES_PER_FACT,
  formatReadableValue,
  makeCandidate,
  makeFactRow,
  opaqueRef,
  type ProvenanceAdapter,
} from "~/server/generic/field-explanation/repo/provenance-kit";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { jsonCursor } from "~/server/lib/json-cursor";

import { explainImageChain } from "./field-explanation.server";

const provenanceCursor = jsonCursor(
  z.object({ offset: z.number().int().nonnegative() }).strict(),
  { invalid: "Invalid provenance graph cursor" },
);

const MAX_SOURCE_NODES = 30;

const MAX_SAMPLE_SOURCES_PER_TIER = 4;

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
/**
 * The domain adapter that explains an entity's money, ownership and evidence,
 * or null for an entity explained by its field model alone.
 */
function domainProvenance(
  entity: EntityProvenanceGraphInput["entity"],
): ProvenanceAdapter | null {
  switch (entity) {
    case "product":
      return loadProductProvenance;
    case "purchase":
      return loadPurchaseProvenance;
    case "expense":
      return loadExpenseProvenance;
    case "inventory":
      return loadInventoryProvenance;
    default:
      return null;
  }
}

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

  const adapter = domainProvenance(input.entity);
  const domain = adapter
    ? await adapter(context, internalId, subject, latestDecisionByField)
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
