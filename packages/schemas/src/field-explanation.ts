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
/** @public Names a generated native model. */
export { fieldDecisionStep } from "./field-explanation-evidence";
/** @public Names a generated native model. */
export { fieldDecisionReason } from "./field-explanation-evidence";
/** @public Names a generated native model. */
export { fieldEvidenceCoverage } from "./field-explanation-evidence";
import { fieldEnvelope } from "./field-envelope";
import { dataExceptionReason, dataQualityStatus } from "./data-quality-shape";
import { entityRefSchema } from "./entity-core";
import {
  entityImageCoverMode,
  imageDisplaySourceClass,
} from "./display-images";
import { imageRepresentations } from "./image-summary";
import { reportRecordsBlock } from "./entity-report";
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

export const qualityBreakdown = z.object({
  /** Shipped native builds decode these keys; only `status` and `summary` carry meaning. */
  score: z.number().nullable(),
  status: dataQualityStatus,
  weightedScore: z.number().nullable(),
  scoreCap: z.number().nullable(),
  /** Applicable checks that count toward suggestion, and those not currently gaps. */
  expectedWeight: z.number(),
  satisfiedWeight: z.number(),
  /** What is missing, as display text; clients render it verbatim. */
  summary: z.string(),
  checks: z.array(
    z.object({
      check: z.string(),
      label: z.string(),
      facet: z.string(),
      kind: z.enum(["missing", "defect"]),
      /** 1 when the check counts toward suggestion, 0 for a diagnostic. */
      weight: z.number(),
      /** Always 100; kept for shipped native builds. */
      scoreCap: z.number(),
      state: z.enum(["satisfied", "gap", "excepted"]),
      /** Display text for `state` (and `kind` when a gap): "Defect", "Missing data", … */
      stateLabel: z.string(),
      /** Display text for what the check is: "Check" or "Diagnostic". */
      weightLabel: z.string(),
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
       * The recorded exception that `clearException` removes. Waivers never
       * reopen; `stale` marks only a recorded waiver on a check that no longer
       * accepts waivers.
       */
      exception: z
        .object({
          reason: dataExceptionReason,
          note: z.string(),
          state: z.enum(["active", "stale"]),
        })
        .optional(),
    }),
  ),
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
  actions: z.array(
    z.object({
      kind: z.enum(["editSource"]),
      label: z.string(),
      target: entityRefSchema,
    }),
  ),
});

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
/** @public Names a generated native model. */
export { provenanceCandidateStatus } from "./entity-provenance";
/** @public Names a generated native model. */
export { provenanceFactCandidate } from "./entity-provenance";
/** @public Names a generated native model. */
export { provenanceFactRow } from "./entity-provenance";
/** @public Names a generated native model. */
export { provenanceFactState } from "./entity-provenance";
/** @public Names a generated native model. */
export { provenanceLayerChip } from "./entity-provenance";
/** @public Names a generated native model. */
export { provenanceLayerKey } from "./entity-provenance";
/** @public Names a generated native model. */
export { provenanceLayerTier } from "./entity-provenance";
/** @public Names a generated native model. */
export { provenancePartyShare } from "./entity-provenance";
/** @public Names a generated native model. */
export { provenanceRoleAttribution } from "./entity-provenance";
/** @public Names a generated native model. */
export { provenanceRoleKind } from "./entity-provenance";
/** @public Names a generated native model. */
export { provenanceRoleState } from "./entity-provenance";
/** @public Names a generated native model. */
export { provenanceSourceBadge } from "./entity-provenance";
/** @public Names a generated native model. */
export { provenanceSourceNode } from "./entity-provenance";
/** @public Names a generated native model. */
export { provenanceTierRing } from "./entity-provenance";
