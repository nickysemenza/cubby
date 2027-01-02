import {
  dataCheck,
  scoredEntities,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import type { Entity } from "@cubby/schemas/entity";
import {
  fieldEnvelopeReadSchema,
  hasFieldEnvelopeRead,
} from "@cubby/schemas/entity-field-envelopes";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import {
  entityMembership,
  shortcodeEntities,
} from "@cubby/schemas/entity-manifest";
import {
  fieldEnvelope,
  fieldDecision,
  fieldEnvelopeFor,
  fieldDecisionOf,
  fieldValueOf,
  type ReadableFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import {
  fieldExplanationInput,
  fieldExplanationOutput,
  type FieldExplanationOutput,
} from "@cubby/schemas/field-explanation";
import {
  fieldResolutionSchema,
  projectAllocationsSchema,
  type FieldResolution,
} from "@cubby/schemas/field-resolution";
import { imageProvenanceEvidence } from "@cubby/schemas/image-capture-fields";
import { spendingCategoryAllocationsSchema } from "@cubby/schemas/spending-classification";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { isEqual } from "es-toolkit";
import { z } from "zod";

import { fieldExplanationContract } from "~/contracts/field-explanation.contract";
import { fieldEnvelopeAtPath } from "~/entity/read-path";
import { describeFieldOrigin } from "~/server/ai/fields/repo/field-origin";
import { storedDerived } from "~/server/db/derived-declarations";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { ENTITY_KERNEL_ENTITIES } from "~/server/entity-kernel/contracts";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import {
  loadEntityBinding,
  preloadEntityRuntime,
} from "~/server/entity-kernel/plugins";
import { createAppError } from "~/server/errors/app-error";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import {
  buildQualityBreakdown,
  loadQualityBreakdown,
} from "~/server/generic/data-quality/repo/hydrate";
import { evaluateRow } from "~/server/generic/data-quality/repo/presentation";
import { loadPublishedQuality } from "~/server/generic/data-quality/repo/stored";
import { loadStoredDerived } from "~/server/generic/derived/repo/read";
import { readPublicEntityRow } from "~/server/generic/derived/service/public-read";
import { explanationReferenceValues } from "~/server/generic/field-explanation/repo/explanation-reference-values";
import { loadFieldCountEvidence } from "~/server/generic/field-explanation/repo/field-count-evidence";
import { withFieldExplanationSnapshot } from "~/server/generic/field-explanation/repo/field-explanation-evidence";
import { inheritedResetPreview } from "~/server/generic/field-explanation/repo/inherited-reset-preview";
import { loadFieldResolutionEvidence } from "~/server/generic/field-explanation/repo/resolution-contributors";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { jsonWire } from "~/server/lib/json-wire";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import { loadEntityProvenanceGraph } from "./entity-provenance-graph";
import { attachFieldExplanationPresentation } from "./field-explanation-blocks";
import { interpretFieldValue } from "./field-explanation-interpretation";
import { explainImageChain } from "./image-chain-explanation";
import { qualityCheckValues } from "./quality-check-values";

const jsonValue = z.json();
const jsonRecord = z.record(z.string(), jsonValue);
const jsonString = z.string();
const kernelEntities = entityMembership(ENTITY_KERNEL_ENTITIES);
type Json = z.infer<typeof jsonValue>;
type JsonRecord = z.infer<typeof jsonRecord>;
const explanationMetadata = z.object({
  ruleId: z.string(),
  version: z.number().int(),
  description: z.string(),
  readPath: z.string().nullable().optional(),
  resolver: z.enum([
    "field",
    "productValuation",
    "imageRepresentation",
    "imageCapture",
    "productQuantity",
    "recipeTotals",
    "locationValuation",
    "merchantVendorInference",
    "expenseAttribution",
  ]),
  projections: z
    .object({
      list: z.string().optional(),
      detail: z.string().optional(),
      summary: z.string().optional(),
    })
    .optional(),
  scopeFilters: z.record(z.string(), z.string()).optional(),
  sourceDependencies: z
    .array(z.object({ path: z.string(), label: z.string() }))
    .optional(),
});
type Explanation = z.infer<typeof explanationMetadata>;
type Surface = "list" | "detail" | "summary";

/** Labels the `imageCapture` resolver's source list by `provenanceEvidence.basis`
 * — the precedence `deriveImageCapture` enforces (manual > sighting >
 * import-url > exif > analysis > filename), spelled out for the reader. */
const IMAGE_CAPTURE_BASIS_LABELS = {
  manual: "Manual",
  sighting: "Photo library sightings",
  "import-url": "Import source URL",
  exif: "Embedded EXIF",
  analysis: "Analysis",
  filename: "Filename heuristic",
} as const satisfies Record<
  z.infer<typeof imageProvenanceEvidence>["basis"],
  string
>;

const asJsonRecord = <Projection extends object>(
  value: Projection,
): JsonRecord => jsonRecord.parse(jsonWire(value));

type ExplanationPathResult = { found: boolean; value: Json };
const fieldOutcome = fieldDecision(z.json()).shape.outcome;

/** A nullable parent means the projected value is null. An absent key is a
 * declaration/read-projection mismatch and must fail loudly. */
export function readExplanationPath(
  projection: JsonRecord,
  path: string,
): ExplanationPathResult {
  let value: Json = projection;
  for (const segment of path.split(".")) {
    if (value === null) return { found: true, value: null };
    const record = jsonRecord.safeParse(value);
    if (!record.success) return { found: false, value: null };
    const envelope = fieldEnvelopeFor(record.data, segment);
    if (envelope) {
      value = z.json().parse(fieldValueOf(envelope));
      continue;
    }
    if (!(segment in record.data)) {
      // An empty field outcome has no `value` member. It is known absence,
      // rather than a broken declaration path into a populated outcome.
      if (segment === "value") {
        const outcome = fieldOutcome.safeParse(record.data);
        if (outcome.success && outcome.data.kind === "empty")
          return { found: true, value: null };
      }
      return { found: false, value: null };
    }
    value = record.data[segment]!;
  }
  return { found: true, value };
}

function projectionPath(
  field: { readKey: string | null },
  explanation: Explanation,
  surface: Surface,
): string {
  const declared = explanation.projections?.[surface];
  const path = declared ?? explanation.readPath ?? field.readKey;
  if (!path) {
    throw new Error(
      `Explanation ${explanation.ruleId} has no ${surface} projection`,
    );
  }
  return path;
}

type Source = z.input<typeof fieldExplanationOutput>["sources"][number];

const MAX_EXPLANATION_SOURCES = 50;
const MAX_EVIDENCE_NODES = 500;
const MAX_EVIDENCE_ARRAY_ITEMS = 25;
const MAX_EVIDENCE_OBJECT_FIELDS = 30;
const MAX_EVIDENCE_DEPTH = 8;

const entityReferenceFromValue = (value: Json): Source["entity"] => {
  const stringValue = jsonString.safeParse(value);
  if (stringValue.success) {
    const parsed = parseShortcode(stringValue.data);
    return parsed
      ? { entityKind: parsed.type, entityId: parsed.shortcode }
      : null;
  }
  const record = jsonRecord.safeParse(value);
  if (!record.success) return null;
  const explicit = z
    .object({ entityKind: z.string(), entityId: z.string() })
    .safeParse(record.data);
  if (explicit.success) {
    const parsed = parseShortcode(explicit.data.entityId);
    if (parsed?.type === explicit.data.entityKind)
      return { entityKind: parsed.type, entityId: parsed.shortcode };
  }
  for (const key of [
    "id",
    "productId",
    "recipeId",
    "mealId",
    "purchaseId",
    "expenseId",
    "partyId",
    "ledgerPartyId",
    "transactionId",
    "financialTransactionId",
    "ledgerTransferId",
    "locationId",
    "inventoryId",
    "ingredientId",
    "cookbookId",
    "vendorId",
    "financialAccountId",
    "plantingId",
    "imageId",
    "projectId",
    "taskId",
    "vendorAccountId",
  ]) {
    const candidate = jsonString.safeParse(record.data[key]);
    if (!candidate.success) continue;
    const parsed = parseShortcode(candidate.data);
    if (parsed) return { entityKind: parsed.type, entityId: parsed.shortcode };
  }
  return null;
};

type BoundedEvidence = { value: Json; truncated: boolean };

function boundEvidenceValue(
  value: Json,
  state: { remaining: number },
  depth = 0,
): BoundedEvidence {
  if (state.remaining <= 0 || depth >= MAX_EVIDENCE_DEPTH)
    return { value: "[evidence truncated]", truncated: true };
  state.remaining -= 1;
  if (Array.isArray(value)) {
    const kept = value.slice(0, MAX_EVIDENCE_ARRAY_ITEMS);
    let truncated = kept.length !== value.length;
    const bounded: Json[] = [];
    for (const item of kept) {
      const result = boundEvidenceValue(item, state, depth + 1);
      bounded.push(result.value);
      truncated ||= result.truncated;
      if (state.remaining <= 0) {
        truncated ||= bounded.length !== kept.length;
        break;
      }
    }
    return { value: bounded, truncated };
  }
  if (value === null || typeof value !== "object")
    return { value, truncated: false };
  const entries = Object.entries(value);
  const kept = entries.slice(0, MAX_EVIDENCE_OBJECT_FIELDS);
  let truncated = kept.length !== entries.length;
  const bounded: Record<string, Json> = {};
  for (const [key, item] of kept) {
    const result = boundEvidenceValue(item, state, depth + 1);
    bounded[key] = result.value;
    truncated ||= result.truncated;
    if (state.remaining <= 0) {
      truncated ||= Object.keys(bounded).length !== kept.length;
      break;
    }
  }
  return { value: bounded, truncated };
}

type BoundedSources = {
  sources: Source[];
  truncated: boolean;
};

export function boundExplanationSources(sources: Source[]): BoundedSources {
  const state = { remaining: MAX_EVIDENCE_NODES };
  const kept = sources.slice(0, MAX_EXPLANATION_SOURCES);
  let truncated = kept.length !== sources.length;
  const bounded = kept.map((source) => {
    const result = boundEvidenceValue(source.value, state);
    truncated ||= result.truncated;
    return { ...source, value: result.value };
  });
  return { sources: bounded, truncated };
}

function dependencySourceEntries(label: string, value: Json): Source[] {
  const source = {
    label,
    entity: entityReferenceFromValue(value),
    value,
  } satisfies Source;
  if (!Array.isArray(value)) return [source];
  const linked: Source[] = [];
  const unlinked: Json[] = [];
  for (const [index, item] of value.entries()) {
    const entity = entityReferenceFromValue(item);
    if (entity) {
      linked.push({
        label: `${label} ${index + 1}`,
        entity,
        value: item,
      });
    } else {
      unlinked.push(item);
    }
  }
  // Keep unlinked evidence too, without repeating linked records in an aggregate.
  return linked.length > 0
    ? [
        ...linked,
        ...(unlinked.length > 0 ? [{ ...source, value: unlinked }] : []),
      ]
    : [source];
}

function dependencySources(
  projection: JsonRecord,
  explanation: Explanation,
): Source[] {
  return (explanation.sourceDependencies ?? []).flatMap((dependency) => {
    const resolved = readExplanationPath(projection, dependency.path);
    if (!resolved.found) {
      throw new Error(
        `Explanation ${explanation.ruleId} source does not expose ${dependency.path}`,
      );
    }
    return dependencySourceEntries(dependency.label, resolved.value);
  });
}

function explainAllocatedCategorySources(
  projection: JsonRecord,
  explanation: Explanation,
): Source[] | null {
  if (
    explanation.ruleId === "expense.effective-spending-category" &&
    readExplanationPath(projection, "fieldResolutions.spendingCategoryId.mode")
      .value === "allocated"
  ) {
    return spendingCategoryAllocationsSchema
      .parse(projection.spendingCategoryAllocations)
      .map((share): Source => ({
        label: share.spendingCategoryId
          ? "Category share"
          : "Unclassified share",
        entity: share.spendingCategoryId
          ? {
              entityKind: "spendingCategory",
              entityId: share.spendingCategoryId,
            }
          : null,
        value: {
          amount: share.amount,
          basis: share.basis,
          incomplete: share.incomplete,
          ...(share.suggested && { suggested: true }),
        },
      }));
  }
  return null;
}

/** Resolver-specific traces only interpret values already present in the same
 * public projection. They never rerun the underlying precedence or totals.
 * `hasResolution` is true when a typed `FieldResolution` was already read for
 * this field — it carries the same source/stored/fallback facts as the
 * declared `sourceDependencies` trio, so that trio is skipped rather than
 * duplicated in the output. */
export function explainProjectionSources(
  projection: JsonRecord,
  explanation: Explanation,
  value: Json,
  hasResolution = false,
): Source[] {
  const categorySources = explainAllocatedCategorySources(
    projection,
    explanation,
  );
  if (categorySources) return categorySources;
  if (
    explanation.ruleId === "expense.effective-project" &&
    readExplanationPath(projection, "fieldResolutions.projectId.mode").value ===
      "allocated"
  ) {
    const allocations = projectAllocationsSchema.parse(
      projection.projectAllocations,
    );
    const purchase = readExplanationPath(projection, "purchaseId").value;
    return [
      {
        label: "Purchase",
        entity: entityReferenceFromValue(purchase),
        value: null,
      },
      ...allocations.map((allocation): Source => {
        const value: JsonRecord = {
          amount: allocation.amount,
          basis:
            allocation.basis === "positive"
              ? "Proportional to positive item amounts across the whole purchase"
              : allocation.basis === "refund"
                ? "Proportional to absolute refund amounts across the whole purchase"
                : "Purchase default; no priced nonzero items",
        };
        if (allocation.incomplete)
          value.priceCoverage = "Incomplete: unpriced items provide no weight";
        return {
          label: allocation.projectId ? "Project share" : "Unassigned share",
          entity: allocation.projectId
            ? { entityKind: "project", entityId: allocation.projectId }
            : null,
          value,
        };
      }),
    ];
  }
  if (explanation.resolver === "expenseAttribution" && Array.isArray(value)) {
    return value.map((attribution) => {
      const parsed = z
        .object({ partyId: z.string().nullable(), weight: z.number() })
        .parse(attribution);
      return {
        label: parsed.partyId
          ? "Attributed ledger party"
          : "Unresolved attribution",
        entity: parsed.partyId
          ? { entityKind: "ledgerParty" as const, entityId: parsed.partyId }
          : null,
        value: { weight: parsed.weight },
      };
    });
  }
  if (!hasResolution) {
    const declared = dependencySources(projection, explanation);
    if (declared.length > 0) return declared;
  }
  switch (explanation.resolver) {
    case "productQuantity":
      return [
        {
          label: "Quantity ledger",
          entity: null,
          value: readExplanationPath(projection, "quantityLedger").value,
        },
        {
          label: "Current inventory entries",
          entity: null,
          value: readExplanationPath(projection, "inventoryEntry").value,
        },
      ];
    case "recipeTotals":
      return [
        {
          label: "Computed recipe totals",
          entity: null,
          value: readExplanationPath(projection, "totals").value,
        },
      ];
    case "locationValuation":
      return [{ label: "Location valuation rollup", entity: null, value }];
    case "merchantVendorInference":
      return [
        {
          label: "Merchant label",
          entity: null,
          value: readExplanationPath(projection, "merchant").value,
        },
        {
          label: "Transaction status",
          entity: null,
          value: readExplanationPath(projection, "status").value,
        },
        {
          label: "Confirmed allocations",
          entity: null,
          value: readExplanationPath(projection, "allocations").value,
        },
        {
          label: "Transfer link",
          entity: null,
          value: readExplanationPath(projection, "ledgerTransferId").value,
        },
        { label: "Matching settled transactions", entity: null, value },
      ];
    case "expenseAttribution":
      return [];
    case "productValuation":
      return [
        {
          label: "Effective product pricing",
          entity: null,
          value: readExplanationPath(projection, "pricing").value,
        },
      ];
    case "imageCapture": {
      const evidence = imageProvenanceEvidence
        .nullable()
        .parse(readExplanationPath(projection, "provenanceEvidence").value);
      const sources: Source[] = [
        {
          label: "Capture attribution",
          entity: null,
          value: readExplanationPath(projection, "captureAttribution").value,
        },
      ];
      if (evidence) {
        sources.push({
          label: IMAGE_CAPTURE_BASIS_LABELS[evidence.basis],
          entity: null,
          value: evidence,
        });
      }
      return sources;
    }
    case "field":
    case "imageRepresentation":
      return [];
  }
}

async function loadProjection(
  context: Parameters<typeof executeEntityAs>[0],
  entity: Entity,
  entityId: string,
  surface: Surface,
  scope?: ExplainFieldInput["scope"],
  scopeFilter?: string,
): Promise<JsonRecord> {
  if (entity === "usda-food") {
    if (!context.usdaService)
      throw new Error("USDA explanations are unavailable");
    const id = z.coerce.number().int().positive().parse(entityId);
    const item = await context.usdaService.getFoodSummaryByID(id);
    if (!item) throw new Error("Entity was not found");
    return asJsonRecord(item);
  }
  if (!kernelEntities.has(entity))
    throw new Error(`Unsupported explanation entity ${String(entity)}`);
  if (surface !== "detail" || scopeFilter) {
    const result = await executeEntityAs(context, "list", {
      entity: z.enum(ENTITY_KERNEL_ENTITIES).parse(entity),
      filters: {
        ids: [entityId],
        ...(scope && scopeFilter ? { [scopeFilter]: scope.entityId } : {}),
      },
      pagination: { pageIndex: 0, pageSize: 1 },
    });
    const item = result.items[0];
    if (!item) throw new Error("Entity was not found");
    return asJsonRecord(item);
  }
  const result = await executeEntityAs(context, "get", {
    entity: z.enum(ENTITY_KERNEL_ENTITIES).parse(entity),
    id: entityId,
    missing: "error",
  });
  if (!result.item) throw new Error("Entity was not found");
  return asJsonRecord(result.item);
}

type ExplainFieldInput = z.output<typeof fieldExplanationInput>;

/** Resolver observations are current inputs, separate from a cached display result. */
async function loadSourceProjection(
  context: EntityKernelContext,
  entity: Entity,
  entityId: string,
  surface: Surface,
): Promise<JsonRecord> {
  const supported = z.enum(ENTITY_KERNEL_ENTITIES).safeParse(entity);
  if (!supported.success)
    return loadProjection(context, entity, entityId, surface);
  const binding = await loadEntityBinding(supported.data);
  const item = await binding.repository.get(
    context,
    binding.schemas.id.parse(entityId),
  );
  if (!item) throw new Error("Entity was not found");
  return asJsonRecord(z.looseObject({}).parse(item));
}

function matchesDisplayedPublication(
  displayed: ExplainFieldInput["displayedResult"],
  actual: ReadableFieldEnvelope["result"] | undefined,
  input: Pick<ExplainFieldInput, "entityKind" | "field">,
): boolean {
  const view = storedDerived(input.entityKind, input.field)?.snapshotSource
    ?.view;
  if (!displayed) return true;
  if (!actual || displayed.kind !== actual.kind) return false;
  if (displayed.kind === "live" && actual.kind === "live")
    return isEqual(displayed.decision, actual.decision);
  return (
    displayed.kind !== "cached" ||
    (actual.kind === "cached" &&
      (view || displayed.computedAt === actual.computedAt) &&
      isEqual(displayed.decision, actual.decision))
  );
}

const storedQualityVersionSchema = z.object({ rulesVersion: z.number().int() });
const storedQualityPayloadSchema = z.object({
  rulesVersion: z.number().int().optional(),
  checks: z.record(z.string(), entityQualityCheckState),
});

function qualitySnapshotMatchesRulesVersion(
  entity: ScoredEntity,
  value: unknown,
): boolean {
  const parsed = storedQualityVersionSchema.safeParse(value);
  return (
    parsed.success &&
    parsed.data.rulesVersion === storedEntryFor(entity).rulesVersion
  );
}

function resolveExplanationEnvelope({
  projection,
  rawDetail,
  path,
  readKey,
  fieldKey,
  entity,
}: {
  projection: JsonRecord;
  rawDetail: JsonRecord | null;
  path: string;
  readKey: string;
  fieldKey: string;
  entity: Entity;
}) {
  const rawEnvelope = resolveFieldEnvelope(projection, path, readKey);
  if (
    fieldKey !== "dataQuality" ||
    entity !== "run" ||
    rawEnvelope?.result.kind !== "cached" ||
    rawDetail === null ||
    !("dataQuality" in rawDetail) ||
    rawDetail.dataQuality === undefined
  ) {
    return rawEnvelope;
  }
  const liveDecision = {
    outcome:
      rawDetail.dataQuality === null
        ? { kind: "empty" as const, reason: "unset" as const }
        : { kind: "value" as const, value: rawDetail.dataQuality },
    provenance: { kind: "computed" as const },
  };
  if (isEqual(rawEnvelope.result.decision, liveDecision)) {
    return rawEnvelope;
  }
  return fieldEnvelope(z.json(), z.json()).parse({
    ...rawEnvelope,
    result: {
      kind: "live",
      decision: liveDecision,
    },
  });
}

async function resolveQualityBreakdownForSnapshot({
  db,
  entity,
  entityId,
  fieldKey,
  publicationOnly,
  currentEnvelope,
  storedResult,
}: {
  db: Parameters<typeof loadQualityBreakdown>[0];
  entity: Entity;
  entityId: string;
  fieldKey: string;
  publicationOnly: boolean;
  currentEnvelope: ReadableFieldEnvelope | undefined;
  storedResult: { resultExists: boolean; value: unknown } | undefined;
}) {
  if (fieldKey !== "dataQuality") return undefined;
  const scoredEntity = z.enum(scoredEntities).safeParse(entity);
  if (!scoredEntity.success) return undefined;
  const versionMatches =
    storedResult?.resultExists === true &&
    qualitySnapshotMatchesRulesVersion(scoredEntity.data, storedResult.value);
  const staleCached =
    currentEnvelope?.result.kind === "cached" &&
    currentEnvelope.result.freshness === "stale";
  if (publicationOnly && entity !== "run" && versionMatches && !staleCached) {
    return undefined;
  }
  return loadQualityBreakdown(db, scoredEntity.data, entityId);
}

/** Exception actions follow durable decisions, independently of cached check states. */
async function loadCurrentQualityControls(
  db: EntityKernelContext["db"],
  entity: Entity,
  internalId: string,
) {
  const scored = z.enum(scoredEntities).safeParse(entity);
  if (!scored.success) return undefined;
  const row = (await loadPublishedQuality(db, scored.data, [internalId]))[0];
  if (!row) return undefined;
  const recorded = evaluateRow(scored.data, row).exceptions;
  const entries = Object.entries(row.checks).flatMap(([check, state]) => {
    const parsed = dataCheck.safeParse(check);
    return parsed.success ? ([[parsed.data, state]] as const) : [];
  });
  return buildQualityBreakdown(
    [
      ...new Set([
        ...entries
          .filter(([, state]) => state !== "not_applicable")
          .map(([check]) => check),
        ...recorded.flatMap((exception) => {
          const parsed = dataCheck.safeParse(exception.check);
          return parsed.success ? [parsed.data] : [];
        }),
      ]),
    ],
    entries.filter(([, state]) => state === "gap").map(([check]) => check),
    entries.filter(([, state]) => state === "waived").map(([check]) => check),
    recorded,
  ).checks;
}

/** A list row may omit fields its checks read, so values come from the detail read. */
async function loadCurrentQualityValues(
  context: EntityKernelContext,
  input: ExplainFieldInput,
  projection: JsonRecord,
) {
  const detail =
    input.surface === "detail" && !input.scope
      ? projection
      : await loadProjection(
          context,
          input.entityKind,
          input.entityId,
          "detail",
        );
  return qualityCheckValues(input.entityKind, detail, (value) =>
    boundEvidenceValue(value, { remaining: MAX_EVIDENCE_NODES }),
  );
}

/** Resolve the publication owner inside the explanation's existing MVCC snapshot. */
async function loadPublishedExplanationFacts({
  db,
  entity,
  internalId,
  projection,
  path,
  fieldKey,
  storedKey,
}: {
  db: Parameters<typeof loadStoredDerived>[0];
  entity: Entity;
  internalId: string | null;
  projection: JsonRecord;
  path: string;
  fieldKey: string;
  storedKey: string | null | undefined;
}) {
  const rootKey = path.split(/[.[]/u, 1)[0];
  const rootField = entityFieldModels[entity].fields.find(
    (candidate) => candidate.key === rootKey || candidate.readKey === rootKey,
  );
  const key = storedKey ?? rootField?.storedKey ?? fieldKey;
  const declaration = storedDerived(entity, key);
  if (declaration?.recordSource) {
    const root = rootKey ? fieldEnvelopeFor(projection, rootKey) : undefined;
    return {
      declaration,
      storedResult:
        root?.result.kind === "cached"
          ? {
              resultExists: true,
              value: fieldValueOf(root),
              computedAt: root.result.computedAt,
              evidence: undefined,
            }
          : undefined,
    };
  }
  return {
    declaration,
    storedResult:
      internalId && declaration
        ? (
            await loadStoredDerived(db, entity, [internalId], [key], {
              includeEvidence: true,
            })
          )
            .get(internalId)
            ?.get(key)
        : undefined,
  };
}

function resolveFieldEnvelope(
  projection: JsonRecord,
  path: string,
  readKey: string,
) {
  return (
    fieldEnvelopeFor(projection, path) ??
    fieldEnvelopeFor(projection, readKey) ??
    fieldEnvelopeAtPath(projection, path)
  );
}

async function loadExplanationSnapshot(
  context: EntityKernelContext,
  input: ExplainFieldInput,
  entity: Entity,
  field: (typeof entityFieldModels)[Entity]["fields"][number],
  explanation: Explanation,
  path: string,
  needsCountEvidence: boolean,
) {
  const fieldKey = field.key;
  const readKey = field.readKey ?? fieldKey;
  if (entity === "usda-food") {
    let projection: JsonRecord;
    let usdaBreakdown: FieldExplanationOutput["qualityBreakdown"];
    if (fieldKey === "dataQuality" && context.usdaService?.explainFoodQuality) {
      const id = z.coerce.number().int().positive().parse(input.entityId);
      const explained = await context.usdaService.explainFoodQuality(id);
      if (!explained) throw new Error("Entity was not found");
      projection = asJsonRecord(explained.food);
      usdaBreakdown = explained.breakdown;
    } else {
      projection = await loadProjection(
        context,
        entity,
        input.entityId,
        input.surface,
      );
    }
    return {
      projection,
      sourceProjection: projection,
      currentEnvelope: resolveFieldEnvelope(projection, path, readKey),
      resolution: explanationResolution(projection, fieldKey),
      origin: null,
      countEvidence: null,
      resolutionEvidence: null,
      resolutionEvidenceTruncated: false,
      resetPreview: null,
      qualityBreakdown: usdaBreakdown,
      currentQualityControls: undefined,
      currentQualityValues: undefined,
    };
  }
  // Preload this entity's kernel binding and operations before opening the MVCC
  // snapshot transaction so no dynamic import runs while holding a DB connection.
  await preloadEntityRuntime(entity);
  return withFieldExplanationSnapshot(context.db, async (snapshotDb) => {
    const snapshotContext: EntityKernelContext = {
      ...context,
      db: snapshotDb,
      services: {
        ...context.services,
        recipeCosting: context.services.recipeCosting.bindTo(snapshotDb),
      },
    };
    const rawDetail =
      input.surface === "detail" && !input.scope && hasFieldEnvelopeRead(entity)
        ? await loadSourceProjection(
            snapshotContext,
            entity,
            input.entityId,
            input.surface,
          )
        : null;
    const projection =
      rawDetail && hasFieldEnvelopeRead(entity)
        ? asJsonRecord(
            await readPublicEntityRow({
              db: snapshotDb,
              entity,
              projection: "detail",
              row: rawDetail,
            }),
          )
        : await loadProjection(
            snapshotContext,
            entity,
            input.entityId,
            input.surface,
            input.scope,
            explanation.scopeFilters?.[input.scope?.entityKind ?? ""],
          );
    const currentEnvelope = resolveExplanationEnvelope({
      projection,
      rawDetail,
      path,
      readKey,
      fieldKey,
      entity,
    });
    const publicationOnly =
      (currentEnvelope !== undefined &&
        currentEnvelope.result.kind !== "live") ||
      input.displayedResult?.kind === "cached";
    // Current inputs cannot reconstruct the evidence that produced a retained publication.
    const sourceProjection = publicationOnly
      ? projection
      : (rawDetail ??
        (await loadSourceProjection(
          snapshotContext,
          entity,
          input.entityId,
          input.surface,
        )));
    const resolution = explanationResolution(sourceProjection, fieldKey);
    const evidence = publicationOnly
      ? { evidence: null, truncated: false }
      : await loadFieldResolutionEvidence(
          snapshotDb,
          entity,
          input.entityId,
          fieldKey,
          resolution,
        );
    const shortcodeEntity = shortcodeEntities.find(
      (candidate) => candidate === entity,
    );
    const internalId = shortcodeEntity
      ? await resolveLiveShortcode(snapshotDb, input.entityId, shortcodeEntity)
      : null;
    const origin =
      !publicationOnly &&
      shortcodeEntity &&
      internalId &&
      field.control?.suggest?.mode === "fill"
        ? await describeFieldOrigin(
            snapshotDb,
            shortcodeEntity,
            internalId,
            fieldKey,
          )
        : null;
    const { declaration, storedResult } = await loadPublishedExplanationFacts({
      db: snapshotDb,
      entity,
      internalId,
      projection,
      path,
      fieldKey,
      storedKey: field.storedKey,
    });
    const resetPreview =
      internalId &&
      currentEnvelope?.current.controls.kind === "editable" &&
      currentEnvelope.current.controls.reset.kind === "available"
        ? await inheritedResetPreview(snapshotDb, entity, fieldKey, internalId)
        : null;
    const currentQualityControls =
      publicationOnly && fieldKey === "dataQuality" && internalId
        ? await loadCurrentQualityControls(snapshotDb, entity, internalId)
        : undefined;
    const qualityBreakdown = await resolveQualityBreakdownForSnapshot({
      db: snapshotDb,
      entity,
      entityId: input.entityId,
      fieldKey,
      publicationOnly,
      currentEnvelope,
      storedResult,
    });
    return {
      projection,
      currentEnvelope,
      resolution,
      origin,
      resetPreview,
      currentQualityControls,
      currentQualityValues:
        fieldKey === "dataQuality"
          ? await loadCurrentQualityValues(snapshotContext, input, projection)
          : undefined,
      qualityBreakdown,
      sourceProjection:
        storedResult?.resultExists &&
        currentEnvelope?.result.kind === "cached" &&
        currentEnvelope.result.computedAt === storedResult.computedAt
          ? {
              ...sourceProjection,
              storedResult: z.json().parse(storedResult.value),
              ...(storedResult.evidence !== undefined
                ? { storedEvidence: storedResult.evidence }
                : {}),
            }
          : {
              ...sourceProjection,
              // A declared snapshot can be unavailable while current live inputs decide a value.
              ...(declaration ? { storedResult: null } : {}),
            },
      resolutionEvidence: evidence.evidence,
      resolutionEvidenceTruncated: evidence.truncated,
      countEvidence:
        !publicationOnly && needsCountEvidence
          ? await loadFieldCountEvidence(
              snapshotDb,
              entity,
              input.entityId,
              fieldKey,
            )
          : null,
    };
  });
}

/** `editSource` points at the record that supplies an inherited value; with
 * nothing inherited, the source is the subject itself. */
function explanationActions(
  subject: { entityKind: Entity; entityId: string },
  resolution: FieldResolution | null,
): z.input<typeof fieldExplanationOutput>["actions"] {
  return [
    {
      kind: "editSource",
      label: "Edit source",
      target: resolution?.sourceEntity
        ? {
            entityKind: resolution.sourceEntity.entityKind,
            entityId: resolution.sourceEntity.entityId,
          }
        : subject,
    },
  ];
}

export function explainInterpretation(
  field: (typeof entityFieldModels)[Entity]["fields"][number],
  value: Json,
  sources: z.infer<typeof fieldExplanationOutput>["sources"],
  resolution: FieldResolution | null,
  resolutionEvidenceTruncated: boolean,
) {
  const boundedSources = boundExplanationSources(sources);
  const interpretation = interpretFieldValue(field, value, resolution);
  const resultLabel = interpretation.result;
  const caveats = [...interpretation.caveats];
  const nextSteps = interpretation.nextSteps;
  const summary = interpretation.summary;
  if (resolution?.mode === "inherit") {
    caveats.push(
      "This value follows its source and may change when that source changes.",
    );
  }
  if (boundedSources.truncated || resolutionEvidenceTruncated)
    caveats.push(
      "Evidence is bounded; the displayed sources are not an exhaustive list.",
    );
  return {
    interpretation: {
      result: resultLabel,
      summary,
      caveats,
      nextSteps,
    },
    finalSources: boundedSources,
  };
}

function explanationResolution(
  projection: JsonRecord,
  fieldKey: string,
): FieldResolution | null {
  const resolutionPath = readExplanationPath(
    projection,
    `fieldResolutions.${fieldKey}`,
  );
  const parsedResolution = resolutionPath.found
    ? fieldResolutionSchema.safeParse(resolutionPath.value)
    : null;
  const resolution: FieldResolution | null = parsedResolution?.success
    ? parsedResolution.data
    : null;
  return resolution;
}

type ExplainPublicationParams = {
  input: ExplainFieldInput;
  field: (typeof entityFieldModels)[Entity]["fields"][number];
  envelope: z.output<typeof fieldExplanationOutput>["envelope"];
  publishedFacts: Json | undefined;
  publishedEvidence: Json | undefined;
  explanation: Explanation;
  label: string;
  currentQualityControls: z.output<
    typeof fieldExplanationOutput
  >["currentQualityControls"];
  currentQualityValues: z.output<
    typeof fieldExplanationOutput
  >["currentQualityValues"];
  liveQualityBreakdown?: z.output<
    typeof fieldExplanationOutput
  >["qualityBreakdown"];
};

/** Cached explanations use only facts captured by the same publication. */
function explainPublication({
  input,
  field,
  envelope,
  publishedFacts,
  publishedEvidence,
  explanation,
  label,
  currentQualityControls,
  currentQualityValues,
  liveQualityBreakdown,
}: ExplainPublicationParams) {
  const subject = { entityKind: input.entityKind, entityId: input.entityId };
  const displayed = input.displayedResult;
  const actual = envelope.result;
  const matches = matchesDisplayedPublication(displayed, actual, input);
  const capturedProjection = {
    storedResult: publishedFacts ?? null,
    // A null parent is known absence in ordinary projections; missing evidence is not.
    ...(publishedEvidence != null ? { storedEvidence: publishedEvidence } : {}),
  };
  const capturedDependencies =
    explanation.sourceDependencies?.filter(
      (dependency) =>
        dependency.path === "storedResult" ||
        dependency.path.startsWith("storedResult.") ||
        dependency.path === "storedEvidence" ||
        dependency.path.startsWith("storedEvidence."),
    ) ?? [];
  const foundCapturedDependencies = capturedDependencies.flatMap(
    (dependency) => {
      const resolved = readExplanationPath(capturedProjection, dependency.path);
      return resolved.found ? [{ dependency, value: resolved.value }] : [];
    },
  );
  const capturedSources =
    publishedFacts == null && publishedEvidence == null
      ? []
      : capturedDependencies.length
        ? foundCapturedDependencies.flatMap(({ dependency, value }) =>
            dependencySourceEntries(dependency.label, value),
          )
        : [
            {
              label: "Published facts",
              entity: null,
              value: publishedFacts ?? publishedEvidence ?? null,
            },
          ];
  const bounded = boundExplanationSources([
    ...capturedSources,
    ...(input.scope && explanation.scopeFilters?.[input.scope.entityKind]
      ? [
          {
            label: "Requested list scope",
            entity: input.scope,
            value: input.scope,
          },
        ]
      : []),
  ]);
  const scoredEntity = z.enum(scoredEntities).safeParse(input.entityKind);
  const parsedPublishedQuality =
    input.field === "dataQuality" &&
    !liveQualityBreakdown &&
    scoredEntity.success &&
    input.entityKind !== "run"
      ? storedQualityPayloadSchema.safeParse(publishedFacts)
      : null;
  const publishedQualityVersionMatches =
    parsedPublishedQuality?.success === true &&
    scoredEntity.success &&
    parsedPublishedQuality.data.rulesVersion ===
      storedEntryFor(scoredEntity.data).rulesVersion;
  const checkEntries =
    publishedQualityVersionMatches && parsedPublishedQuality?.success
      ? Object.entries(parsedPublishedQuality.data.checks).flatMap(
          ([check, state]) => {
            const parsed = dataCheck.safeParse(check);
            return parsed.success ? ([[parsed.data, state]] as const) : [];
          },
        )
      : null;
  const qualityBreakdown =
    liveQualityBreakdown ??
    (checkEntries && scoredEntity.success
      ? buildQualityBreakdown(
          checkEntries
            .filter(([, state]) => state !== "not_applicable")
            .map(([check]) => check),
          checkEntries
            .filter(
              ([key, state]) =>
                state === "gap" ||
                (state === "waived" &&
                  currentQualityControls?.some(
                    (control) =>
                      control.check === key &&
                      control.state === "gap" &&
                      control.exception?.state === "active",
                  )),
            )
            .map(([check]) => check),
          checkEntries
            .filter(([, state]) => state === "waived")
            .map(([check]) => check),
          [],
          scoredEntity.data,
        )
      : undefined);
  return attachFieldExplanationPresentation(
    field,
    fieldExplanationOutput.parse({
      subject,
      field: input.field,
      label,
      envelope,
      evaluatedAt: new Date().toISOString(),
      publication: !matches
        ? {
            kind: "superseded",
            reason:
              "The displayed value has been replaced. Refresh the value and its explanation together.",
          }
        : qualityBreakdown ||
            ((publishedFacts != null || publishedEvidence != null) &&
              capturedDependencies.length > 0 &&
              foundCapturedDependencies.length ===
                explanation.sourceDependencies?.length)
          ? { kind: "current" }
          : {
              kind: "unavailable",
              reason:
                "Additional source evidence was not captured with this publication.",
            },
      rule: {
        id: explanation.ruleId,
        revision: explanation.version,
        description: explanation.description,
      },
      sources: matches ? bounded.sources : [],
      qualityBreakdown: matches ? qualityBreakdown : undefined,
      currentQualityControls: matches ? currentQualityControls : undefined,
      currentQualityValues: matches ? currentQualityValues : undefined,
      resolutionEvidence: null,
      truncated: matches && bounded.truncated,
      actions: explanationActions(subject, null),
    }),
  );
}

export async function explainField(
  context: EntityKernelContext,
  input: ExplainFieldInput,
) {
  const entity = input.entityKind;
  const field = entityFieldModels[entity].fields.find(
    (candidate) => candidate.key === input.field,
  );
  if (!field?.explanation)
    throw createAppError(
      "EXPLAIN_TARGET_UNSUPPORTED",
      `${entity}.${input.field} has no declared explanation`,
    );
  const explanation = explanationMetadata.parse(field.explanation);
  if (
    input.scope &&
    Object.keys(explanation.scopeFilters ?? {}).length > 0 &&
    !explanation.scopeFilters?.[input.scope.entityKind]
  )
    throw createAppError(
      "EXPLAIN_TARGET_UNSUPPORTED",
      `Unsupported explanation scope ${input.scope.entityKind} for ${entity}.${field.key}`,
    );
  const path = projectionPath(field, explanation, input.surface);
  const snapshot = await loadExplanationSnapshot(
    context,
    input,
    entity,
    field,
    explanation,
    path,
    !explanation.sourceDependencies?.length,
  );
  const { projection, sourceProjection, countEvidence } = snapshot;
  const resolved = readExplanationPath(sourceProjection, path);
  const displayedEnvelope = snapshot.currentEnvelope;
  if (!resolved.found && !displayedEnvelope)
    throw new Error(`Explanation projection does not expose ${path}`);
  let envelope =
    displayedEnvelope ??
    fieldEnvelope(z.json(), z.json()).parse({
      current: {
        assignment: null,
        controls: { kind: "readonly", reason: "computed" },
      },
      result: {
        kind: "live",
        decision: {
          outcome:
            resolved.value === null
              ? { kind: "empty", reason: "unset" }
              : { kind: "value", value: resolved.value },
          provenance: { kind: "computed" },
        },
      },
    });
  if (
    snapshot.resetPreview &&
    envelope.current.controls.kind === "editable" &&
    envelope.current.controls.reset.kind === "available"
  ) {
    const detailSchema = hasFieldEnvelopeRead(entity)
      ? fieldEnvelopeReadSchema(entity, "detail")
      : undefined;
    const fieldsSchema =
      detailSchema instanceof z.ZodObject
        ? detailSchema.shape.fields
        : undefined;
    const schema =
      fieldsSchema instanceof z.ZodObject
        ? fieldsSchema.shape[field.readKey ?? field.key]
        : undefined;
    if (!schema)
      throw new Error("Reset preview requires a canonical field schema");
    envelope = fieldEnvelope(z.json(), z.json()).parse(
      schema.parse({
        ...envelope,
        current: {
          ...envelope.current,
          controls: {
            ...envelope.current.controls,
            reset: {
              ...envelope.current.controls.reset,
              preview: { kind: "ready", result: snapshot.resetPreview },
            },
          },
        },
      }),
    );
  }
  const decision = fieldDecisionOf(envelope);
  const value =
    decision?.outcome.kind === "value"
      ? z.json().parse(decision.outcome.value)
      : null;
  const subject = { entityKind: entity, entityId: input.entityId };
  if (
    envelope.result.kind !== "live" ||
    input.displayedResult?.kind === "cached" ||
    !matchesDisplayedPublication(input.displayedResult, envelope.result, input)
  ) {
    return explainPublication({
      input,
      field,
      envelope,
      explanation,
      label: field.label,
      currentQualityControls: snapshot.currentQualityControls,
      currentQualityValues: snapshot.currentQualityValues,
      liveQualityBreakdown: snapshot.qualityBreakdown,
      publishedFacts: sourceProjection.storedResult,
      publishedEvidence:
        "storedEvidence" in sourceProjection
          ? sourceProjection.storedEvidence
          : undefined,
    });
  }

  const resolution = snapshot.resolution;
  const evidenceProjection = z.record(z.string(), z.json()).parse({
    ...sourceProjection,
    ...(explanation.ruleId === "product.unit-price" ? projection : {}),
    fields: {
      ...z.record(z.string(), z.unknown()).parse(projection.fields ?? {}),
      [field.readKey ?? field.key]: envelope,
    },
  });
  const sources = [
    ...explainProjectionSources(
      evidenceProjection,
      explanation,
      value,
      resolution !== null,
    ),
    ...(input.scope && explanation.scopeFilters?.[input.scope.entityKind]
      ? [
          {
            label: "Requested list scope",
            entity: input.scope,
            value: input.scope,
          },
        ]
      : []),
    ...("storedProjection" in field && field.storedProjection
      ? [
          {
            label: "Current projection context",
            entity: null,
            value:
              "Current inputs determine this value without a cached result timestamp.",
          },
        ]
      : []),
    ...(countEvidence?.sources ?? []),
  ];
  const actions = explanationActions(subject, resolution);
  const evidenceTruncated =
    snapshot.resolutionEvidenceTruncated || (countEvidence?.truncated ?? false);
  const { interpretation, finalSources } = explainInterpretation(
    field,
    value,
    sources,
    resolution,
    evidenceTruncated,
  );
  const linkedValues = await explanationReferenceValues(
    context.db,
    finalSources.sources.map((source) => source.value),
  );
  const linkedSources = finalSources.sources.map((source, index) => ({
    ...source,
    value: linkedValues[index] ?? source.value,
  }));
  const origin = snapshot.origin;
  return attachFieldExplanationPresentation(
    field,
    fieldExplanationOutput.parse({
      subject,
      field: field.key,
      label: field.label,
      envelope,
      evaluatedAt: new Date().toISOString(),
      ...(origin && { origin }),
      interpretation,
      rule: {
        id: explanation.ruleId,
        revision: explanation.version,
        description: explanation.description,
      },
      sources: linkedSources,
      qualityBreakdown: snapshot.qualityBreakdown,
      currentQualityValues: snapshot.currentQualityValues,
      resolutionEvidence: snapshot.resolutionEvidence,
      truncated: finalSources.truncated || evidenceTruncated,
      actions,
    }),
  );
}

export { explainImageChain } from "./image-chain-explanation";

export const fieldExplanationHandlers = implementOperationDomain(
  fieldExplanationContract,
  {
    explain: explainField,
    imageChain: explainImageChain,
    provenanceGraph: loadEntityProvenanceGraph,
  },
);
