import { z } from "zod";

import { fieldOrigin } from "./field-authority";
import {
  fieldDecisionStep,
  fieldExplanationSource,
  fieldEvidenceCoverage,
} from "./field-explanation-evidence";
export {
  fieldExplanationSource,
  type FieldDecisionStep,
} from "./field-explanation-evidence";
import { fieldEnvelope, fieldSource } from "./field-envelope";
import {
  dataQualityCheckKind,
  dataQualityCheckTier,
} from "./data-quality-facets";
import {
  dataExceptionReason,
  dataQualityStatus,
  qualityCounts,
} from "./data-quality-shape";
import { entityRefSchema } from "./entity-core";
import {
  entityImageCoverMode,
  imageDisplaySourceClass,
} from "./display-images";
import { imageRepresentations } from "./image-summary";
import {
  reportBlock,
  reportRecordsBlock,
  stagePatchAction,
  stagePatchMode,
  type StagePatchAction,
  type StagePatchMode,
} from "./entity-report";
export {
  stagePatchAction,
  stagePatchMode,
  type StagePatchAction,
  type StagePatchMode,
};
import { fieldResolutionSourceSchema } from "./field-resolution";

/** Comparison data only: its JSON is never trusted as provenance or entity references. */
const displayedFieldResult = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("missing") }),
  z.object({ kind: z.literal("live"), decision: z.json() }),
  z.object({
    kind: z.literal("cached"),
    computedAt: z.iso.datetime(),
    decision: z.json(),
  }),
]);

export const fieldExplanationInput = entityRefSchema.extend({
  field: z.string().min(1),
  /** The result visible on the requesting surface, including its publication revision. */
  displayedResult: displayedFieldResult.optional(),
  /** The singular list scope whose contextual value is being explained. */
  scope: entityRefSchema.optional(),
  surface: z.enum(["list", "detail", "summary"]).default("detail"),
});

const qualityBreakdownCheck = z
  .object({
    check: z.string(),
    label: z.string(),
    facet: z.string(),
    kind: dataQualityCheckKind,
    /** 3 (essential), 2 (core), 1 (polish), or 0 (defect gate / diagnostic). */
    weight: z.number(),
    /** Assessed check tier; null for defect gates and diagnostics. */
    tier: dataQualityCheckTier.nullable().optional(),
    /** Always 100; kept for shipped native builds. */
    scoreCap: z.number(),
    state: z.enum(["satisfied", "gap", "excepted"]),
    /** Display text for `state` (and `kind` when a gap): "Problem", "Missing data", … */
    stateLabel: z.string(),
    /** Display text for what the check is: "Essential", "Core", "Polish", or "Problem check". */
    weightLabel: z.string(),
    /** Server-computed score if this open check were accepted as exempt (no client recomputation). */
    scoreAfterExemption: z.int().min(0).max(100).nullable().optional(),
    description: z.string(),
    /**
     * Reasons the server accepts for `dataQuality.setException` on this
     * check; empty when the check forbids exceptions, so no client restates
     * the list.
     */
    exceptionReasons: z.array(
      z.object({ reason: dataExceptionReason, label: z.string() }),
    ),
    /**
     * The recorded exception that `clearException` removes. A stale receipt
     * stays visible when its evidence or the applicable rule changes.
     */
    exception: z
      .object({
        reason: dataExceptionReason,
        recordedAt: z.iso.datetime().optional(),
        note: z.string(),
        state: z.enum(["active", "stale"]),
      })
      .meta({ id: "FieldExplanationQualityException" })
      .optional(),
  })
  .meta({ id: "FieldExplanationQualityCheck" });

export const qualityBreakdown = z.object({
  ...qualityCounts,
  status: dataQualityStatus,
  /** True when an open essential assessed gap halved the displayed score. */
  scoreHalved: z.boolean().optional(),
  weightedScore: z.number().nullable(),
  scoreCap: z.number().nullable(),
  /** Counted and passed checks for shipped native clients. */
  expectedWeight: z.number(),
  satisfiedWeight: z.number(),
  /** What is missing, as display text; clients render it verbatim. */
  summary: z.string(),
  checks: z.array(qualityBreakdownCheck),
});

/**
 * What a check's field reads now. A published score may predate it, so this
 * never stands in for the evidence that produced the score.
 */
const qualityCheckValue = z.object({
  check: z.string(),
  field: z.string(),
  label: z.string(),
  value: z.json(),
  /** Null when the read carries no provenance for this field. */
  envelope: fieldEnvelope(z.json(), z.json()).nullable(),
  /** Named records when the field is a reference. */
  references: z.array(fieldSource),
  /** `value` was shortened; the envelope keeps the full read. */
  truncated: z.boolean(),
});

/** A display image's precedence chain: one level per terminal owner + rule, in order. */
export const imageChainExplanation = z.object({
  coverMode: entityImageCoverMode.optional(),
  levels: z.array(
    z.object({
      label: z.string(),
      source: entityRefSchema.nullable(),
      sourceClass: imageDisplaySourceClass.optional(),
      ruleId: z.string().nullable().optional(),
      via: entityRefSchema.nullable().optional(),
      hopPath: z.array(entityRefSchema).optional(),
      images: z.array(
        z.object({
          id: z.string(),
          url: z.string(),
          chosen: z.boolean(),
          isOwn: z.boolean().optional(),
          sourceClass: imageDisplaySourceClass.optional(),
          owner: entityRefSchema.nullable().optional(),
          ownerLabel: z.string().nullable().optional(),
          via: entityRefSchema.nullable().optional(),
          ruleId: z.string().nullable().optional(),
          observedAt: z.string().nullable().optional(),
          caption: z.string().nullable().optional(),
          captureDeviceLabel: z.string().nullable().optional(),
          representations: imageRepresentations.optional(),
          pinned: z.boolean().optional(),
          hidden: z.boolean().optional(),
        }),
      ),
    }),
  ),
});

export const fieldExplanationOutput = z.object({
  subject: entityRefSchema,
  field: z.string(),
  label: z.string(),
  envelope: fieldEnvelope(z.json(), z.json()),
  evaluatedAt: z.iso.datetime(),
  publication: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("current") }),
      z.object({ kind: z.literal("superseded"), reason: z.string() }),
      z.object({ kind: z.literal("unavailable"), reason: z.string() }),
    ])
    .optional(),
  interpretation: z
    .object({
      result: z.string(),
      summary: z.string(),
      caveats: z.array(z.string()),
      nextSteps: z.array(z.string()),
    })
    .optional(),
  qualityBreakdown: qualityBreakdown.optional(),
  /** Current member decisions and available controls, separate from published score evidence. */
  currentQualityControls: qualityBreakdown.shape.checks.optional(),
  /** Current values of the fields the checks read, separate from published score evidence. */
  currentQualityValues: z.array(qualityCheckValue).optional(),
  imageChain: imageChainExplanation.optional(),
  /** Who set a suggested field's value, and Cubby's guess when it has one. */
  origin: fieldOrigin.optional(),
  rule: z.object({
    id: z.string(),
    revision: z.number().int(),
    description: z.string(),
  }),
  sources: z.array(fieldExplanationSource),
  resolutionEvidence: z
    .object({
      /** Evaluated sources in precedence order, with reasons and outcome labels. */
      chain: reportRecordsBlock,
      steps: z.array(fieldDecisionStep).optional(),
      coverage: fieldEvidenceCoverage.optional(),
      /** Coverage of inventory branches, independently of their decision rows. */
      branches: fieldEvidenceCoverage.optional(),
      fallbackSource: fieldResolutionSourceSchema.nullable(),
      /** Null effective values can mean different things; the server owns that distinction. */
      outcome: z.enum(["resolved", "mixed", "unset", "blocked"]).optional(),
      /** Independent contributors, each with its own precedence chain. */
      contributors: z
        .array(
          z.object({
            chain: reportRecordsBlock,
            steps: z.array(fieldDecisionStep).optional(),
            coverage: fieldEvidenceCoverage.optional(),
          }),
        )
        .optional(),
    })
    .nullable()
    .optional(),
  truncated: z.boolean(),
  /** Server-composed report blocks (e.g. checklist/notes) for unified explanation rendering. */
  blocks: z.array(reportBlock).optional(),
  /**
   * Draft-staging actions owned by the open editor's Save (`useInherited`,
   * `keepValue`, `setNone`, `setValue`). Kept separate from `actions` (source
   * navigation) and immediate `reportCommand` writes so installed builds stay
   * compatible and drafts are never bypassed.
   */
  draftActions: z.array(stagePatchAction).optional(),
  actions: z.array(
    z.object({
      kind: z.enum(["editSource"]),
      label: z.string(),
      target: entityRefSchema,
    }),
  ),
});

export type QualityCheckValue = z.infer<typeof qualityCheckValue>;
export type FieldExplanationOutput = z.infer<typeof fieldExplanationOutput>;

export {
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
} from "./entity-provenance";
