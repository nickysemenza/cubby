import { evidenceLimitMessage } from "@cubby/schemas/ai";
import { actorInRun, systemActor } from "@cubby/schemas/context";
import { isAuditableEntity } from "@cubby/schemas/entity-manifest";
import {
  financeReviewContext,
  undecidedFieldValue,
} from "@cubby/schemas/field-suggestion-policy";
import { parseEntityId, runEntityId } from "@cubby/schemas/identifiers";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import {
  garmentEvidenceValue,
  isGarmentDecisionField,
} from "~/domains/product/server/repo/garment-evidence";
import { loadGarmentPhotoEvidence } from "~/domains/product/server/repo/garment-photo-evidence";
import {
  deferPurchaseVendorOrderIdentity,
  purchasePatchTouchesOrderIdentity,
} from "~/domains/purchase/server/repo/purchase-order-identity";
import { fieldWorkStopped } from "~/domains/run/server/repo/execution-read";
import { findErrorCause } from "~/lib/error-diagnostics";
import { nextMailCheck } from "~/lib/household-schedule";
/**
 * The async `fields` job (ADR 0036): one record's AI fill-in and analysis,
 * run from a queue message instead of a kernel `fields` scope.
 *
 * It reads the record, its assignment and veto `Decision`s, its precedents
 * and the values each field held before, asks the field question for every
 * open or Cubby-held field ADR 0028's rules may still change, and stores the
 * result as an `Answer` keyed `entity:id`. A `write` verdict updates the
 * column directly, re-checked under a row lock, with an `AuditLog` row whose
 * provenance names that Answer, so Why this value (`field-origin.ts`) reads
 * it exactly as it read a kernel apply.
 */
import { findFundingWait } from "~/server/ai/budget";
import { backfillLocationDescription } from "~/server/ai/enrichment/location-vision";
import {
  learnProductColor,
  savePhotoShade,
  type ColorPorts,
} from "~/server/ai/fields/color-names";
import {
  prepareFieldQuestions,
  produceFieldAnswer,
} from "~/server/ai/fields/produce";
import { liveReferenceValue } from "~/server/ai/fields/reference-value";
import {
  decisionChannel,
  decisionKind,
  FIELDS_SCOPE,
  recordScopeKey,
  type DecisionKind,
  type FieldAuditProvenance,
} from "~/server/ai/fields/repo/provenance-keys";
import { GatewayProviderStopError } from "~/server/ai/gateway-egress-client";
import { aiRunOwner } from "~/server/ai/policy/call-owner";
import {
  FIELD_SUGGESTION_FEATURE,
  RUN_SUMMARY_FEATURE,
} from "~/server/ai/policy/features";
import {
  decideField,
  fieldJson,
  valueKey,
  type FieldValue,
} from "~/server/ai/policy/field-rules";
import { runProduce } from "~/server/ai/produce-ledger";
import { insertAnswer } from "~/server/ai/repo/model-answer";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { Database } from "~/server/db";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withEntityWrite } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { auditLog, product, run, runStep } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { answer } from "~/server/db/tables/field-provenance";
import { loadShipmentIdentityGuard } from "~/server/entity-kernel/plugins";
import { writeRowsWithIdentityGuard } from "~/server/entity-kernel/repo/guarded-row-write";
import {
  WorkDeferredError,
  WorkSupersededError,
} from "~/server/errors/work-errors";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import { fieldWriteRevision } from "~/server/generic/audit-log/repo/field-write";
import { publishBrandResearchCollision } from "~/server/generic/data-quality/repo/exceptions";
import { requestDerivedRefresh } from "~/server/generic/derived/repo/write-capture";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";
import { deferredWorkDelaySeconds } from "~/server/machinery/cron-gate/policy";
import { createLogger } from "~/server/observability/log";
import {
  enqueueBackgroundJob,
  type BackgroundJobMessage,
} from "~/server/worker/background-jobs";

import { runSummaryInput, summarizesRun } from "./analysis";
import type { FieldAskInput } from "./field-question";
import {
  fieldAnswer,
  fieldAnswerHash,
  readFieldAnswer,
  fieldPredictionHash,
  fieldQuestionInput,
  independentPrediction,
  fieldPredictionModels,
  type FieldAnswer,
} from "./repo/field-answer";
import { createRowClassificationGate } from "./repo/field-classification";
import { survivingIds } from "./repo/field-origin";
import { loadInheritedFields } from "./repo/inherited-fields";
import {
  assignmentKind,
  canFillInBackground,
  namedFieldsPlanOf,
  type EntityFieldsPlan,
  type FieldPlan,
  type FieldsRow,
} from "./repo/plan";
import {
  isProductSavedContext,
  savedRecordContext,
  type SavedSuggestionContext,
} from "./repo/saved-context";

/** The rules a job write is stamped with; the `fields` reconciler's last version. */
const FIELD_FILL_VERSION = 8;

const ASSIGNMENT = sqlEnumConstant(decisionChannel, "assignment");
const VETO = sqlEnumConstant(decisionChannel, "veto");

export type FieldFillJobInput = {
  entity: string;
  recordId: string;
  /** Only these fields; all of the entity's fill fields when omitted. */
  fields?: readonly string[];
  runId?: string | null;
};

/** Test seam: a synthetic producer answers in place of the decision model. */
export type FieldFillPorts = {
  produce?: (input: FieldAskInput) => Promise<FieldAnswer>;
  enqueue?: typeof enqueueBackgroundJob;
  color?: ColorPorts;
};

export type FieldFillOutcome = {
  field: string;
  /** The Answer the verdict read, or null when no question was asked. */
  inputHash: string | null;
  result: "written" | "review" | "kept" | "skipped";
  reason: string;
};

const blank = (value: unknown) =>
  value === null ||
  value === undefined ||
  value === "" ||
  (Array.isArray(value) && value.length === 0);

const decisionRow = z.object({
  channel: decisionChannel,
  field: z.string().nullable(),
  kind: decisionKind,
  value: z.json().nullable(),
});

type FieldDecisions = {
  /** The newest assignment kind per field; `release` is no assignment. */
  assignments: ReadonlyMap<string, DecisionKind>;
  /** Value keys a person vetoed, per field. */
  vetoes: ReadonlyMap<string, readonly string[]>;
};

/** The record's assignment and veto decisions in force, newest per slot. */
async function readFieldDecisions(
  db: Database,
  entity: EntityFieldsPlan["entity"],
  subject: string,
): Promise<FieldDecisions> {
  const result = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT DISTINCT ON (d.channel, d.slot) d.channel, d.field, d.kind, d.value
    FROM "Decision" d
    WHERE d.subject = ${subject} AND d.channel IN (${ASSIGNMENT}, ${VETO})
    ORDER BY d.channel, d.slot, d.at DESC, d.id DESC`);
  const assignments = new Map<string, DecisionKind>();
  const vetoes = new Map<string, string[]>();
  for (const raw of result.rows) {
    const row = decisionRow.parse(raw);
    if (!row.field) continue;
    if (row.channel === "assignment")
      assignments.set(row.field, assignmentKind(entity, row.field, row.kind));
    else if (row.channel === "veto" && row.kind === "veto")
      vetoes.set(row.field, [
        ...(vetoes.get(row.field) ?? []),
        valueKey(row.value),
      ]);
  }
  return { assignments, vetoes };
}

const heldByPerson = (decisions: FieldDecisions, field: string) => {
  const kind = decisions.assignments.get(field);
  return kind !== undefined && kind !== "release";
};

const auditChanges = z.record(
  z.string(),
  z.object({ from: z.unknown().optional() }).passthrough(),
);

/** The values each field held before an update replaced them. */
async function readReplaced(
  db: Database,
  plan: EntityFieldsPlan,
  recordId: string,
): Promise<Map<string, string[]>> {
  const fields = plan.fields.map((field) => field.key);
  const replaced = new Map<string, string[]>();
  if (!fields.length) return replaced;
  const rows = await repositoryQueries(db)
    .select({ changes: auditLog.changes })
    .from(auditLog)
    .where(
      sql`${auditLog.entityKind} = ${plan.entity} AND ${auditLog.entityId} = ${recordId}::uuid
        AND ${auditLog.action} = ${"update"} AND ${auditLog.changes} ?| ${sql`ARRAY[${sql.join(
          fields.map((field) => sql`${field}`),
          sql`, `,
        )}]::text[]`}`,
    );
  for (const row of rows) {
    const changes = auditChanges.safeParse(row.changes);
    if (!changes.success) continue;
    for (const field of fields) {
      const from = changes.data[field]?.from;
      if (from === undefined || from === null || from === "") continue;
      replaced.set(field, [...(replaced.get(field) ?? []), valueKey(from)]);
    }
  }
  return replaced;
}

/** A record's live row, or null when it is absent or deleted. */
async function readLiveRow(
  db: Database,
  plan: EntityFieldsPlan,
  recordId: string,
  lock = false,
): Promise<FieldsRow | null> {
  const query = repositoryQueries(db)
    .select()
    .from(plan.table)
    .where(eq(plan.table.id, recordId));
  const [row]: FieldsRow[] = lock ? await query.for("update") : await query;
  return row && !(plan.hasDeletedAt && row.deletedAt) ? row : null;
}

async function storedAnswer(db: Database, inputHash: string) {
  const [row] = await repositoryQueries(db)
    .select({ output: answer.output })
    .from(answer)
    .where(eq(answer.inputHash, inputHash));
  return row?.output;
}

const log = createLogger("field-fill");

const findWorkDeferred = (error: unknown): WorkDeferredError | undefined =>
  findErrorCause(
    error,
    (cause): cause is WorkDeferredError => cause instanceof WorkDeferredError,
  );

/** A funding window or provider deferral may outlast ordinary queue retries.
 * Preserve the question and let the delivery retry if scheduling itself fails. */
async function deferPrediction(
  wait: WorkDeferredError,
  job: Extract<
    BackgroundJobMessage,
    { kind: "field_fill" | "record_analysis" }
  >,
  enqueue = enqueueBackgroundJob,
) {
  const nowMs = Date.now();
  const delaySeconds = deferredWorkDelaySeconds(wait, {
    nowMs,
    probeFallbackAtMs: nextMailCheck(new Date(nowMs)).getTime(),
  });
  const queued = await enqueue(job, { delaySeconds });
  if (!queued) throw wait;
}

/** The field question's Answer: the stored one for this input, or a new one. */
async function fieldQuestionAnswer(
  db: Database,
  input: FieldAskInput,
  runId: string | null,
  ports: FieldFillPorts,
): Promise<
  | { kind: "answered"; inputHash: string; output: FieldAnswer }
  | { kind: "skipped"; reason: string }
> {
  const owner = runId ? runEntityId.parse(runId) : null;
  const stopped = {
    kind: "skipped",
    reason: "The requesting run was cancelled or retired",
  } as const;
  if (owner && (await fieldWorkStopped(db, owner))) return stopped;
  if (input.garmentPhotos?.length === 0)
    return { kind: "skipped", reason: "No eligible garment photo evidence" };
  const feature = FIELD_SUGGESTION_FEATURE;
  const inputHash = await fieldPredictionHash(db, input);
  const stored = await readFieldAnswer(db, input, inputHash);
  if (stored) return stored;
  if (
    input.garmentPhotos &&
    isGarmentDecisionField(input.entity, input.field)
  ) {
    const value = garmentEvidenceValue(input.row, input.garmentPhotos);
    if (!value)
      return { kind: "skipped", reason: "No corroborated garment evidence" };
    const output: FieldAnswer = {
      proposal: { value, label: value, confidence: 1, runnerUp: null },
      outcome: "pick",
    };
    const saved = await withTransactionDatabase(db, async (tx) => {
      if (owner && (await fieldWorkStopped(tx, owner, true))) return null;
      return insertAnswer(tx, {
        inputHash,
        feature: feature.feature,
        producer: "source",
        promptVersion: feature.promptVersion,
        output,
        runId,
        field: input.field,
        recordKey: recordScopeKey(input.entity, input.recordId),
      });
    });
    if (saved === null) return stopped;
    if (!saved) {
      const winner = await readFieldAnswer(db, input, inputHash);
      if (winner) return winner;
      throw new Error("The concurrent garment answer disappeared");
    }
    return { kind: "answered", inputHash, output };
  }
  const produced = await runProduce(async () => {
    if (ports.produce)
      return {
        output: await ports.produce(input),
        model: input.includedModel ?? fieldPredictionModels[0] ?? null,
        tier: feature.tier,
      };
    const [prepared] = await prepareFieldQuestions(db, [input]);
    if (!prepared || prepared.incomplete || !prepared.questions.length)
      return null;
    return produceFieldAnswer(
      db,
      { ...input, questions: prepared.questions },
      runId,
      owner
        ? {
            beforeRequest: async () => {
              if (await fieldWorkStopped(db, owner))
                throw new WorkSupersededError();
            },
          }
        : undefined,
    );
  });
  // A cancellation during inference must also stop delayed retries.
  if (produced.status === "failed") {
    if (owner && (await fieldWorkStopped(db, owner))) return stopped;
    const fundingWait = findFundingWait(produced.error);
    if (fundingWait) {
      await deferPrediction(
        fundingWait,
        {
          version: 4,
          kind: "field_fill",
          entity: input.entity,
          recordId: input.recordId,
          fields: [input.field],
          ...(runId ? { runId } : {}),
        },
        ports.enqueue,
      );
      return {
        kind: "skipped",
        reason: "Queued until included prediction capacity returns",
      };
    }
    const configuration = findErrorCause(
      produced.error,
      (cause): cause is GatewayProviderStopError =>
        cause instanceof GatewayProviderStopError &&
        cause.kind === "configuration",
    );
    if (configuration) {
      log.error("prediction_provider_configuration", {
        entity: input.entity,
        field: input.field,
        status: configuration.status,
        model: input.includedModel ?? fieldPredictionModels[0] ?? null,
      });
      return { kind: "skipped", reason: configuration.message };
    }
    const deferred = findWorkDeferred(produced.error);
    if (deferred) {
      if (
        deferred.probe === "configuration" ||
        deferred.probe === "rendition"
      ) {
        log.warn("prediction_provider_parked_probe", {
          entity: input.entity,
          field: input.field,
          probe: deferred.probe,
          model: input.includedModel ?? fieldPredictionModels[0] ?? null,
          message: deferred.message,
        });
        return { kind: "skipped", reason: deferred.message };
      }
      await deferPrediction(
        deferred,
        {
          version: 4,
          kind: "field_fill",
          entity: input.entity,
          recordId: input.recordId,
          fields: [input.field],
          ...(runId ? { runId } : {}),
        },
        ports.enqueue,
      );
      return {
        kind: "skipped",
        reason:
          deferred.message || "Queued until prediction capacity returns",
      };
    }
    throw produced.error;
  }
  if (!produced.value) {
    return { kind: "skipped", reason: "The field question is not ready" };
  }
  const output = fieldAnswer.parse(produced.value.output);
  const { model, tier } = produced.value;
  const save = async (tx: Database) => {
    // Serialize publication with cancellation without holding a lock during inference.
    if (owner && (await fieldWorkStopped(tx, owner, true))) return null;
    const saved = await insertAnswer(tx, {
      inputHash,
      feature: feature.feature,
      producer: "model",
      promptVersion: feature.promptVersion,
      output,
      model: model ?? null,
      tier: tier ?? null,
      costMicros: produced.costMicros,
      runId,
      field: input.field,
      recordKey: recordScopeKey(input.entity, input.recordId),
    });
    // This answer is the last rung of the Expense's category, so its stored
    // shares are out of date as soon as it is saved.
    if (
      saved &&
      input.entity === "expense" &&
      input.field === "spendingCategoryId"
    )
      await requestDerivedRefresh(tx, {
        table: "Expense",
        ids: [input.recordId],
      });
    return saved;
  };
  const saved = await withTransactionDatabase(db, save);
  if (saved === null) return stopped;
  // A concurrent job can win the insert. Apply only the value its receipt names.
  if (!saved) {
    const winner = await readFieldAnswer(db, input, inputHash);
    if (winner) return winner;
    throw new Error("The concurrent field answer disappeared");
  }
  return { kind: "answered", inputHash, output };
}

/** Each referenced id that still names a live record of its entity. */
async function liveReferences(
  db: Database,
  field: FieldPlan,
  value: FieldValue,
): Promise<ReadonlySet<string>> {
  const reference = field.reference;
  const ids = (Array.isArray(value) ? value : [value]).filter(
    (entry): entry is string =>
      typeof entry === "string" && entry !== field.undecided,
  );
  if (!reference || !ids.length) return new Set();
  const table = SHORTCODE_TABLE[reference];
  const rows = await repositoryQueries(db)
    .select()
    .from(table)
    .where(sql`${table.id} = ANY(${uuidArrayParam(ids)})`);
  return new Set(
    rows.flatMap((row: FieldsRow) => (row.deletedAt ? [] : [String(row.id)])),
  );
}

/** A reference names a live record; a value naming a removed record is not written. */
async function resolveLiveFieldValue(
  db: Database,
  field: FieldPlan,
  value: FieldValue,
) {
  if (!field.reference) return value;
  const live = await liveReferences(db, field, value);
  return liveReferenceValue(
    value,
    field.reference,
    (_entity, ref) => (live.has(ref) ? ref : null),
    field.undecided,
  );
}

type WriteResult = { kind: "written" } | { kind: "skipped"; reason: string };

/**
 * Write Cubby's value under a row lock: refused when a person edited the
 * column or took the field since Cubby read it, or when a Product's brand
 * would collide with a same-named Product's.
 */
async function writeFieldValue(
  db: Database,
  plan: EntityFieldsPlan,
  field: FieldPlan,
  recordId: string,
  read: FieldValue,
  value: FieldValue,
  inputHash: string,
  runId: string | null,
  garment?: FieldAskInput,
): Promise<WriteResult> {
  const subject = recordScopeKey(plan.entity, recordId);
  return withEntityWrite(db, plan.entity, async (tx) => {
    if (runId && (await fieldWorkStopped(tx, runEntityId.parse(runId), true)))
      return {
        kind: "skipped",
        reason: "The requesting run was cancelled or retired",
      };
    const row = await readLiveRow(tx, plan, recordId, true);
    if (!row) return { kind: "skipped", reason: "The record is gone" };
    const current = fieldJson(row[field.key]);
    if (valueKey(current) !== valueKey(read))
      return {
        kind: "skipped",
        reason: "The value changed since Cubby read it",
      };
    if (
      heldByPerson(
        await readFieldDecisions(tx, plan.entity, subject),
        field.key,
      )
    )
      return { kind: "skipped", reason: "A person holds this value" };
    if (garment) {
      const photos = await loadGarmentPhotoEvidence(tx, recordId, true);
      if (
        Object.entries(garment.row).some(
          ([key, before]) => valueKey(fieldJson(row[key])) !== valueKey(before),
        ) ||
        canonicalJson(photos) !== canonicalJson(garment.garmentPhotos ?? [])
      )
        return { kind: "skipped", reason: "The garment evidence changed" };
    }
    if (
      plan.entity === "product" &&
      field.key === "brandId" &&
      value !== null
    ) {
      const [peer] = await repositoryQueries(tx)
        .select({ id: product.id })
        .from(product)
        .where(
          and(
            eq(product.name, String(row.name)),
            isNull(product.deletedAt),
            sql`${product.id} <> ${recordId}::uuid`,
            // A brand reference is one id.
            sql`${product.brandId} = ${String(value)}::uuid`,
          ),
        )
        .limit(1);
      if (peer) {
        await publishBrandResearchCollision(
          tx,
          subject,
          recordScopeKey("product", peer.id),
        );
        return {
          kind: "skipped",
          reason: "Proposed brand matches another Product",
        };
      }
    }
    const provenance: FieldAuditProvenance = {
      scope: { kind: FIELDS_SCOPE, key: subject },
      version: FIELD_FILL_VERSION,
      inputs: [
        { kind: "answer", inputHash },
        ...[
          ...new Set(
            garment?.garmentPhotos?.map(({ analysisId }) => analysisId),
          ),
        ].map((analysisId) => ({ kind: "image_analysis", analysisId })),
      ],
    };
    const revision = await fieldWriteRevision(
      tx,
      plan.entity,
      recordId,
      field.key,
    );
    if (revision !== null)
      provenance.inputs.push({
        kind: "field_write_revision",
        revision: String(BigInt(revision) + 1n),
      });
    const fieldPatch = { [field.key]: value };
    await writeRowsWithIdentityGuard(tx, {
      table: plan.table,
      change: {
        op: "update",
        where: eq(plan.table.id, recordId),
        patch: fieldPatch,
      },
      loadGuards: loadShipmentIdentityGuard,
      write: (target) =>
        repositoryQueries(tx)
          .update(plan.table)
          .set(fieldPatch)
          .where(target)
          .returning({ id: plan.table.id }),
    });
    if (
      plan.entity === "purchase" &&
      purchasePatchTouchesOrderIdentity({ [field.key]: value })
    ) {
      await deferPurchaseVendorOrderIdentity(tx, [
        {
          purchaseId: recordId,
          baseline: { kind: "update", before: null },
        },
      ]);
    }
    // The audit row's provenance names the Answer, so Why this value
    // (`field-origin.ts`) attributes the value to Cubby.
    if (isAuditableEntity(plan.entity)) {
      const actor = systemActor();
      await repositoryQueries(tx)
        .insert(auditLog)
        .values({
          entityKind: plan.entity,
          entityId: recordId,
          action: "update",
          changes: { [field.key]: { from: current, to: value } },
          userId: actor.userId,
          channel: actor.channel,
          oauthClientId: actor.oauthClientId,
          deviceId: actor.deviceId,
          runId: runId ? runEntityId.parse(runId) : null,
          provenance,
        });
    }
    return { kind: "written" };
  });
}

/**
 * A Product's color name comes before its photos: describe a new name once,
 * then give a measured shade to the brand's color, where every Product with
 * that name shows it.
 */
async function settleColorName(
  db: Database,
  recordId: string,
  runId: string | null,
  ports: FieldFillPorts,
): Promise<Error | null> {
  const id = parseEntityId("product", recordId);
  const owner = runId ? runEntityId.parse(runId) : null;
  if (owner && (await fieldWorkStopped(db, owner))) return null;
  const actor = owner ? actorInRun(systemActor(), owner) : systemActor();
  try {
    await learnProductColor(db, id, { actor, ports: ports.color });
  } catch (error) {
    if (owner && (await fieldWorkStopped(db, owner))) return null;
    const wait = findFundingWait(error);
    const deferred = wait ?? findWorkDeferred(error);
    if (
      findErrorCause(
        error,
        (cause): cause is GatewayProviderStopError =>
          cause instanceof GatewayProviderStopError &&
          cause.kind === "configuration",
      ) ||
      deferred?.probe === "configuration" ||
      deferred?.probe === "rendition"
    )
      log.error("color_provider_configuration", {
        error: getErrorMessage(error),
      });
    else if (deferred)
      await deferPrediction(
        deferred,
        {
          version: 4,
          kind: "field_fill",
          entity: "product",
          recordId,
          fields: ["color"],
          ...(runId ? { runId } : {}),
        },
        ports.enqueue,
      );
    // The other fields do not wait for a color; the queue retries this one.
    else return error instanceof Error ? error : new Error(String(error));
  }
  await savePhotoShade(db, id, actor);
  return null;
}

function hasFieldBasis(
  entity: string,
  field: FieldPlan,
  row: FieldsRow,
  context: SavedSuggestionContext,
) {
  return (
    field.scoped ||
    field.basis.some((key) => !blank(row[key])) ||
    (context && financeReviewContext(entity, field.key)) ||
    (isProductSavedContext(context) &&
      field.key === "categoryId" &&
      context.basis.classificationEvidence !== null)
  );
}

/**
 * Ask and apply one record's field questions. Offers stay in the picker.
 * Inherited fields and independent answers under overrides never write
 * through to the direct column. A scoped field runs only when named.
 */
async function fillFields(
  db: Database,
  input: FieldFillJobInput,
  ports: FieldFillPorts,
): Promise<FieldFillOutcome[]> {
  const plan = namedFieldsPlanOf(input.entity);
  if (!plan) throw new Error(`${input.entity} has no AI fields`);
  const recordId = z.uuid().parse(input.recordId);
  const runId = input.runId ?? null;
  const wanted = input.fields ? new Set(input.fields) : null;
  const targets = plan.fields.filter(
    (field) =>
      (wanted ? wanted.has(field.key) : !field.scoped) &&
      canFillInBackground(field),
  );
  if (!targets.length) return [];
  const row = await readLiveRow(db, plan, recordId);
  if (!row) return [];
  const subject = recordScopeKey(plan.entity, recordId);
  // A reviewed field is never written, so neither its past values nor another
  // record's hold on it can change the verdict.
  const writes = targets.some((field) => field.apply === "auto");
  const [decisions, inheritedByRecord, replaced] = await Promise.all([
    readFieldDecisions(db, plan.entity, subject),
    writes
      ? loadInheritedFields(db, plan, [recordId])
      : new Map<string, Set<string>>(),
    writes ? readReplaced(db, plan, recordId) : new Map<string, string[]>(),
  ]);
  const inherited = inheritedByRecord.get(recordId) ?? new Set<string>();
  const outcomes: FieldFillOutcome[] = [];
  const context = await savedRecordContext(
    db,
    plan.entity,
    { id: recordId, code: String(row.shortcode) },
    targets.map((field) => field.key),
  );
  const admitsField = createRowClassificationGate(db, plan.entity, row);
  for (const field of targets) {
    const current = fieldJson(row[field.key]);
    const currentUndecided = undecidedFieldValue(
      plan.entity,
      field.key,
      row[field.key],
    );
    const vetoed = decisions.vetoes.get(field.key) ?? [];
    const ruledOut =
      !isGarmentDecisionField(plan.entity, field.key) &&
      !currentUndecided &&
      vetoed.includes(valueKey(current));
    const independent = independentPrediction(plan.entity, field.key);
    const held =
      heldByPerson(decisions, field.key) || (independent && !currentUndecided);
    if (
      !independent &&
      (held || (field.fillOnly && !currentUndecided && !ruledOut))
    )
      continue;
    if (!hasFieldBasis(plan.entity, field, row, context)) continue;
    if (
      context &&
      !isProductSavedContext(context) &&
      context.truncated &&
      financeReviewContext(plan.entity, field.key)
    ) {
      outcomes.push({
        field: field.key,
        inputHash: null,
        result: "skipped",
        reason: evidenceLimitMessage,
      });
      continue;
    }
    if (!(await admitsField(field.key))) {
      outcomes.push({
        field: field.key,
        inputHash: null,
        result: "skipped",
        reason: "This record's classification refuses this field",
      });
      continue;
    }
    const askInput = await fieldQuestionInput(
      db,
      plan,
      field,
      recordId,
      row,
      context,
    );
    if (askInput.itemization?.settled) {
      outcomes.push({
        field: field.key,
        inputHash: null,
        result: "skipped",
        reason: "A reviewed reimbursement decides this field",
      });
      continue;
    }
    const answered = await fieldQuestionAnswer(db, askInput, runId, ports);
    if (answered.kind === "skipped") {
      outcomes.push({
        field: field.key,
        inputHash: null,
        result: "skipped",
        reason: answered.reason,
      });
      continue;
    }
    if (held) {
      outcomes.push({
        field: field.key,
        inputHash: answered.inputHash,
        result: "kept",
        reason: "A person holds this value",
      });
      continue;
    }
    // Older stored answers can still name a field's undecided placeholder.
    const proposal = undecidedFieldValue(
      plan.entity,
      field.key,
      answered.output.proposal?.value,
    )
      ? null
      : answered.output.proposal;
    const verdict = decideField({
      apply: field.apply,
      fillOnly: field.fillOnly,
      current,
      currentUndecided,
      personHolds: false,
      vetoed,
      ...(field.reference && vetoed.length && proposal
        ? {
            survivors: await survivingIds(db, field.reference, [
              ...vetoed,
              valueKey(proposal.value),
            ]),
          }
        : {}),
      replaced: (replaced.get(field.key) ?? []).filter(
        (value) => value !== valueKey(current),
      ),
      outcome: answered.output.outcome,
      proposal,
    });
    const outcome = (
      result: FieldFillOutcome["result"],
      reason: string,
    ): FieldFillOutcome => ({
      field: field.key,
      inputHash: answered.inputHash,
      result,
      reason,
    });
    if (verdict.kind === "review") {
      outcomes.push(outcome("review", "The value waits for a person"));
      continue;
    }
    if (verdict.kind === "keep") {
      outcomes.push(outcome("kept", verdict.reason));
      continue;
    }
    if (inherited.has(field.key)) {
      outcomes.push(outcome("kept", "Another record decides this field"));
      continue;
    }
    const value = await resolveLiveFieldValue(db, field, verdict.value);
    if (value === undefined) {
      outcomes.push(outcome("skipped", "The answer names a removed record"));
      continue;
    }
    const written = await writeFieldValue(
      db,
      plan,
      field,
      recordId,
      current,
      value,
      answered.inputHash,
      runId,
      askInput.garmentPhotos && askInput,
    );
    if (written.kind === "written" && askInput.garmentPhotos)
      row[field.key] = value;
    outcomes.push(
      written.kind === "written"
        ? outcome("written", verdict.reason)
        : outcome("skipped", written.reason),
    );
  }
  return outcomes;
}

/** One record's background fill: a Product's color name, then its fields. */
export async function runFieldFillJob(
  db: Database,
  input: FieldFillJobInput,
  ports: FieldFillPorts = {},
): Promise<FieldFillOutcome[]> {
  const failure =
    input.entity === "product" &&
    (!input.fields || input.fields.includes("color"))
      ? await settleColorName(
          db,
          z.uuid().parse(input.recordId),
          input.runId ?? null,
          ports,
        )
      : null;
  const outcomes = await fillFields(db, input, ports);
  if (failure) throw failure;
  return outcomes;
}

export type RecordAnalysisJobInput = {
  entity: "location" | "run";
  recordId: string;
};

/** The analysis question for an ended Run, or null. */
async function runAnalysisQuestion(db: Database, recordId: string) {
  const q = repositoryQueries(db);
  const [row] = await q
    .select()
    .from(run)
    .where(sql`${run.id} = ${recordId}::uuid`);
  if (!row || !summarizesRun(row)) return null;
  const steps = await q
    .select()
    .from(runStep)
    .where(sql`${runStep.runId} = ${recordId}::uuid`);
  const generation = row.endedAt.toISOString();
  const modelInput = runSummaryInput(row, steps);
  if (modelInput.kind !== "structured")
    throw new Error("A Run summary is a structured question");
  return {
    feature: RUN_SUMMARY_FEATURE,
    input: modelInput,
    request: modelInput.request,
    // The summarized generation is stored with the text, so readers need no Ask.
    value: (output: unknown) => ({
      ...z.object({ text: z.string() }).parse(output),
      generation,
    }),
  };
}

/**
 * Describe a Location's photos or summarize an ended Run, storing the result
 * as the record's newest `Answer` (`location-ai-description.ts`,
 * `run-ai-summary.ts`). An unchanged question reuses its stored Answer.
 */
export async function runRecordAnalysisJob(
  db: Database,
  input: RecordAnalysisJobInput,
  ports: Pick<FieldFillPorts, "enqueue"> = {},
): Promise<{ inputHash: string | null; produced: boolean }> {
  const recordId = z.uuid().parse(input.recordId);
  if (input.entity === "location") {
    try {
      return await backfillLocationDescription(
        db,
        parseEntityId("location", recordId),
      );
    } catch (error) {
      const wait = findFundingWait(error) ?? findWorkDeferred(error);
      if (!wait) throw error;
      if (wait.probe === "configuration" || wait.probe === "rendition") {
        log.warn("record_analysis_parked_probe", {
          entity: input.entity,
          recordId,
          probe: wait.probe,
          message: wait.message,
        });
        return { inputHash: null, produced: false };
      }
      await deferPrediction(
        wait,
        {
          version: 4,
          kind: "record_analysis",
          entity: "location",
          recordId,
        },
        ports.enqueue,
      );
      return { inputHash: null, produced: false };
    }
  }
  const question = await runAnalysisQuestion(db, recordId);
  if (!question) return { inputHash: null, produced: false };
  const { feature } = question;
  const inputHash = await fieldAnswerHash(
    feature.feature,
    feature.promptVersion,
    question.input,
  );
  if ((await storedAnswer(db, inputHash)) !== undefined)
    return { inputHash, produced: false };
  let model: string | null = null;
  let tier: string = feature.tier;
  const produced = await runProduce(() =>
    runStructuredFeature<unknown>(feature, question.request, {
      ...aiRunOwner(null),
      db,
      operation: feature.feature,
      funding: "included",
      entity: { entityKind: input.entity, entityId: recordId },
      applicationCache: false,
      onAnswered: (answered) => {
        model = answered;
      },
      onProduced: (answered) => {
        tier = answered.tier;
      },
    }),
  );
  if (produced.status === "failed") {
    const wait =
      findFundingWait(produced.error) ?? findWorkDeferred(produced.error);
    if (!wait) throw produced.error;
    if (wait.probe === "configuration" || wait.probe === "rendition") {
      log.warn("record_analysis_parked_probe", {
        entity: input.entity,
        recordId,
        probe: wait.probe,
        message: wait.message,
      });
      return { inputHash, produced: false };
    }
    await deferPrediction(
      wait,
      {
        version: 4,
        kind: "record_analysis",
        entity: input.entity,
        recordId,
      },
      ports.enqueue,
    );
    return { inputHash, produced: false };
  }
  await insertAnswer(db, {
    inputHash,
    feature: feature.feature,
    producer: "model",
    promptVersion: feature.promptVersion,
    output: jsonSnapshot.parse({
      value: question.value(produced.value),
      model,
    }),
    model,
    tier,
    costMicros: produced.costMicros,
    recordKey: recordScopeKey(input.entity, recordId),
  });
  return { inputHash, produced: true };
}
