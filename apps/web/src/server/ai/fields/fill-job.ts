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
import { systemActor } from "@cubby/schemas/context";
import { isAuditableEntity } from "@cubby/schemas/entity-manifest";
import { undecidedFieldValue } from "@cubby/schemas/field-suggestion-policy";
import { runEntityId } from "@cubby/schemas/identifiers";
import { and, asc, eq, getTableColumns, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import {
  deferPurchaseVendorOrderIdentity,
  purchasePatchTouchesOrderIdentity,
} from "~/domains/purchase/server/repo/purchase-order-identity";
import {
  assertMutatedIdsWithinCaptured,
  finalizeShipmentRowsWriteGuard,
  prepareShipmentRowsWriteGuard,
  shipmentPatchTouchesIdentity,
} from "~/domains/shipment/server/repo/shipment-identity-writer";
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
import { aiRunOwner } from "~/server/ai/policy/call-owner";
import {
  FIELD_SUGGESTION_FEATURE,
  LOCATION_DESCRIPTION_FEATURE,
  RUN_SUMMARY_FEATURE,
} from "~/server/ai/policy/features";
import {
  decideField,
  fieldJson,
  valueKey,
  type FieldValue,
} from "~/server/ai/policy/field-rules";
import { runProduce } from "~/server/ai/produce-ledger";
import { runStructuredFeature } from "~/server/ai/run-feature";
import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import type { Database } from "~/server/db";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withEntityWrite } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  entityAttachment,
  image,
  location,
  product,
  run,
  runStep,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { answer } from "~/server/db/tables/field-provenance";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import { fieldWriteRevision } from "~/server/generic/audit-log/repo/field-write";
import { publishBrandResearchCollision } from "~/server/generic/data-quality/repo/exceptions";
import { formatQueryEmbeddingText } from "~/server/generic/embedding/repo/semantic/hash";
import {
  embedTexts,
  queryEmbeddingSpec,
  semanticEmbeddingsConfigured,
} from "~/server/generic/embedding/service/semantic/embeddings";
import { jsonSnapshot } from "~/server/lib/canonical-json";

import {
  locationDescriptionInput,
  runSummaryInput,
  summarizesRun,
} from "./analysis";
import type { FieldAskInput } from "./field-question";
import {
  fieldAnswer,
  fieldAnswerHash,
  fieldResearchHash,
  type FieldAnswer,
} from "./repo/field-answer";
import { loadInheritedFields } from "./repo/inherited-fields";
import {
  assignmentKind,
  fieldsPlanOf,
  type EntityFieldsPlan,
  type FieldPlan,
  type FieldsRow,
} from "./repo/plan";
import {
  correctedSql,
  PRECEDENT_LIMIT,
  personHeldAtSql,
  type Precedent,
} from "./repo/precedents";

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

const candidateRow = z.object({ id: z.string(), corrected: z.boolean() });

/**
 * A field's precedents: records sharing one of its parent values whose value
 * a person set, corrections first, then newest person-held first.
 */
async function readPrecedents(
  db: Database,
  plan: EntityFieldsPlan,
  field: FieldPlan,
  row: FieldsRow,
): Promise<Precedent[]> {
  const parents = field.parents.filter((key) => !blank(row[key]));
  if (!parents.length) return [];
  const table = plan.table;
  const columns = getTableColumns(table);
  const column = (key: string) => {
    const found = columns[key];
    if (!found) throw new Error(`${plan.tableName} has no column ${key}`);
    return sql`${table}.${sql.identifier(found.name)}`;
  };
  const sameParent = sql.join(
    parents.map((key) => sql`${column(key)} = ${row[key]}`),
    sql` OR `,
  );
  const heldAt = personHeldAtSql(plan.entity, field.key, sql`${table.id}`);
  const corrected = correctedSql(plan.entity, field.key, sql`${table.id}`);
  const candidates = z.array(candidateRow).parse(
    (
      await repositoryQueries(db).execute<Record<string, unknown>>(sql`
        SELECT ${table.id}::text AS id, ${corrected} AS corrected
        FROM ${table}
        WHERE ${table.id} <> ${String(row.id)}::uuid AND (${sameParent})
          ${plan.hasDeletedAt ? sql`AND ${column("deletedAt")} IS NULL` : sql``}
          AND ${column(field.key)} IS NOT NULL AND ${heldAt} IS NOT NULL
        ORDER BY ${corrected} DESC, ${heldAt} DESC, ${table.id}
        LIMIT ${PRECEDENT_LIMIT}`)
    ).rows,
  );
  if (!candidates.length) return [];
  const shown = await repositoryQueries(db)
    .select()
    .from(table)
    .where(
      sql`${table.id} = ANY(${uuidArrayParam(candidates.map((entry) => entry.id))})`,
    );
  const byId = new Map(
    shown.map((entry: FieldsRow) => [String(entry.id), entry]),
  );
  return candidates.flatMap(({ id, corrected: wasCorrected }) => {
    const precedent = byId.get(id);
    if (!precedent || blank(precedent[field.key])) return [];
    const label = plan.label ? precedent[plan.label] : null;
    return [
      {
        label: typeof label === "string" ? label : null,
        value: fieldJson(precedent[field.key]),
        corrected: wasCorrected,
      },
    ];
  });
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

/** A query vector for field preparation, or null when search is unavailable. */
async function readQueryEmbedding(
  db: Database,
  text: string,
): Promise<number[] | null> {
  if (!semanticEmbeddingsConfigured()) return null;
  const input = queryEmbeddingSpec.input.parse({ text, interactive: false });
  const [vector] = await embedTexts([formatQueryEmbeddingText(input.text)], {
    db,
    operation: "queryEmbedding",
    interactive: false,
  });
  return vector ?? null;
}

async function storedAnswer(db: Database, inputHash: string) {
  const [row] = await repositoryQueries(db)
    .select({ output: answer.output })
    .from(answer)
    .where(eq(answer.inputHash, inputHash));
  return row?.output;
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
  const feature = FIELD_SUGGESTION_FEATURE;
  const inputHash = await fieldAnswerHash(
    feature.feature,
    feature.promptVersion,
    input.entity === "product" ? { ...input, basisVersion: 1 } : input,
  );
  const stored = fieldAnswer.safeParse(await storedAnswer(db, inputHash));
  if (stored.success)
    return { kind: "answered", inputHash, output: stored.data };
  // A Member session's research over this basis answers before the model.
  const researchHash = await fieldResearchHash(input);
  const researched = fieldAnswer.safeParse(
    await storedAnswer(db, researchHash),
  );
  if (researched.success)
    return {
      kind: "answered",
      inputHash: researchHash,
      output: researched.data,
    };
  if (ports.produce) {
    const output = fieldAnswer.parse(await ports.produce(input));
    await repositoryQueries(db)
      .insert(answer)
      .values({
        inputHash,
        feature: feature.feature,
        producer: "model",
        promptVersion: feature.promptVersion,
        output: { ...output, basisHash: researchHash },
        runId,
        field: input.field,
        recordKey: recordScopeKey(input.entity, input.recordId),
      })
      .onConflictDoNothing();
    return { kind: "answered", inputHash, output };
  }
  const [prepared] = await prepareFieldQuestions(db, [input], {
    readQueryEmbedding: (_input, text) => readQueryEmbedding(db, text),
  });
  if (!prepared || prepared.incomplete || !prepared.questions.length)
    return { kind: "skipped", reason: "The field question is not ready" };
  const produced = await runProduce(() =>
    produceFieldAnswer(db, { ...input, questions: prepared.questions }, runId),
  );
  if (produced.status === "failed")
    return {
      kind: "skipped",
      reason:
        produced.error instanceof Error
          ? produced.error.message
          : "Cubby could not answer this field",
    };
  const output = fieldAnswer.parse(produced.value.output);
  await repositoryQueries(db)
    .insert(answer)
    .values({
      inputHash,
      feature: feature.feature,
      producer: "model",
      promptVersion: feature.promptVersion,
      output: { ...output, basisHash: researchHash },
      model: produced.value.model ?? null,
      tier: produced.value.tier ?? null,
      costMicros: produced.costMicros,
      runId,
      field: input.field,
      recordKey: recordScopeKey(input.entity, input.recordId),
    })
    .onConflictDoNothing();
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
): Promise<WriteResult> {
  const subject = recordScopeKey(plan.entity, recordId);
  return withEntityWrite(db, plan.entity, async (tx) => {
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
      inputs: [{ kind: "answer", inputHash }],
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
    const preparedShipment =
      plan.entity === "shipment" && shipmentPatchTouchesIdentity(fieldPatch)
        ? await prepareShipmentRowsWriteGuard(tx, {
            op: "update",
            where: eq(plan.table.id, recordId),
            patch: fieldPatch,
          })
        : null;
    if (!(
      preparedShipment?.guarded && preparedShipment.capturedIds.length === 0
    )) {
      const targetWhere = preparedShipment?.guarded
        ? sql`${plan.table.id} = ANY(${uuidArrayParam(preparedShipment.capturedIds)})`
        : eq(plan.table.id, recordId);
      const written = await repositoryQueries(tx)
        .update(plan.table)
        .set(fieldPatch)
        .where(targetWhere)
        .returning({ id: plan.table.id });
      if (preparedShipment?.guarded) {
        assertMutatedIdsWithinCaptured(
          preparedShipment.capturedIds,
          written.map((row) => String(row.id)),
          "Shipment",
        );
      }
    }
    if (preparedShipment && preparedShipment.changedIds.length) {
      await finalizeShipmentRowsWriteGuard(tx, {
        changedIds: preparedShipment.changedIds,
        syncIds: preparedShipment.syncIds,
        validateIds: preparedShipment.validateIds,
        syncTrackingKeys: preparedShipment.trackingKeysChanged,
        validate: true,
      });
    }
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
 * Ask and apply one record's field questions. A field is asked when no person
 * holds it, it has a usable basis, and it is open, ruled out, or a value Cubby
 * may still revise; `offer` fields only answer in the picker, so they are not
 * asked here, and a fill field another record decides by inheritance is
 * answered but never written.
 */
export async function runFieldFillJob(
  db: Database,
  input: FieldFillJobInput,
  ports: FieldFillPorts = {},
): Promise<FieldFillOutcome[]> {
  const plan = fieldsPlanOf(input.entity);
  if (!plan) throw new Error(`${input.entity} has no AI fields`);
  const recordId = z.uuid().parse(input.recordId);
  const runId = input.runId ?? null;
  const row = await readLiveRow(db, plan, recordId);
  if (!row) return [];
  const subject = recordScopeKey(plan.entity, recordId);
  const [decisions, inheritedByRecord, replaced] = await Promise.all([
    readFieldDecisions(db, plan.entity, subject),
    loadInheritedFields(db, plan, [recordId]),
    readReplaced(db, plan, recordId),
  ]);
  const inherited = inheritedByRecord.get(recordId) ?? new Set<string>();
  const wanted = input.fields ? new Set(input.fields) : null;
  const outcomes: FieldFillOutcome[] = [];
  for (const field of plan.fields) {
    if (wanted && !wanted.has(field.key)) continue;
    if (field.mode !== "fill" || field.apply === "offer") continue;
    const current = fieldJson(row[field.key]);
    const currentUndecided = undecidedFieldValue(
      plan.entity,
      field.key,
      row[field.key],
    );
    const vetoed = decisions.vetoes.get(field.key) ?? [];
    const ruledOut = !currentUndecided && vetoed.includes(valueKey(current));
    if (
      heldByPerson(decisions, field.key) ||
      !(currentUndecided || !field.fillOnly || ruledOut) ||
      !field.basis.some((key) => !blank(row[key]))
    )
      continue;
    const askInput: FieldAskInput = {
      entity: plan.entity,
      field: field.key,
      recordId,
      row: Object.fromEntries(
        [...new Set([...field.basis, field.key])].map((key) => [
          key,
          fieldJson(row[key]),
        ]),
      ),
      precedents: field.parents.length
        ? await readPrecedents(db, plan, field, row)
        : [],
    };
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
    const verdict = decideField({
      apply: field.apply,
      fillOnly: field.fillOnly,
      current,
      currentUndecided,
      personHolds: false,
      vetoed,
      replaced: (replaced.get(field.key) ?? []).filter(
        (value) => value !== valueKey(current),
      ),
      proposal: answered.output.proposal,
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
    if (verdict.kind === "keep" || field.apply !== "auto") {
      outcomes.push(
        outcome("kept", verdict.kind === "keep" ? verdict.reason : "Read only"),
      );
      continue;
    }
    if (inherited.has(field.key)) {
      outcomes.push(outcome("kept", "Another record decides this field"));
      continue;
    }
    // A reference names a live record; a value naming a removed record is not written.
    let value: FieldValue | undefined = verdict.value;
    if (field.reference) {
      const reference = field.reference;
      const live = await liveReferences(db, field, verdict.value);
      value = liveReferenceValue(
        verdict.value,
        reference,
        (_entity, ref) => (live.has(ref) ? ref : null),
        field.undecided,
      );
    }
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
    );
    outcomes.push(
      written.kind === "written"
        ? outcome("written", verdict.reason)
        : outcome("skipped", written.reason),
    );
  }
  return outcomes;
}

export type RecordAnalysisJobInput = {
  entity: "location" | "run";
  recordId: string;
};

/** The analysis question for a Location's photos or an ended Run, or null. */
async function analysisQuestion(db: Database, input: RecordAnalysisJobInput) {
  const q = repositoryQueries(db);
  if (input.entity === "location") {
    const [row] = await q
      .select({ name: location.name, deletedAt: location.deletedAt })
      .from(location)
      .where(sql`${location.id} = ${input.recordId}::uuid`);
    if (!row || row.deletedAt) return null;
    const photos = await q
      .select({
        shortcode: image.shortcode,
        key: image.key,
        updatedAt: image.updatedAt,
      })
      .from(entityAttachment)
      .innerJoin(image, eq(image.id, entityAttachment.imageId))
      .where(
        and(
          eq(entityAttachment.entityKind, "location"),
          eq(entityAttachment.entityId, input.recordId),
          isNull(entityAttachment.deletedAt),
          isNull(image.deletedAt),
        ),
      )
      .orderBy(asc(entityAttachment.sortOrder))
      .limit(5);
    if (!photos.length) return null;
    const name = row.name ?? "this location";
    const live = photos.map((photo) => ({
      id: photo.shortcode,
      url: getR2PublicUrl(photo.key),
      updatedAt: photo.updatedAt,
    }));
    const ordered = [...live].sort((a, b) => a.id.localeCompare(b.id));
    return {
      feature: LOCATION_DESCRIPTION_FEATURE,
      input: locationDescriptionInput(name, live),
      request: LOCATION_DESCRIPTION_FEATURE.request(
        ordered.map((photo) => photo.url),
        name,
      ),
      value: (output: unknown) => output,
    };
  }
  const [row] = await q
    .select()
    .from(run)
    .where(sql`${run.id} = ${input.recordId}::uuid`);
  if (!row || !summarizesRun(row)) return null;
  const steps = await q
    .select()
    .from(runStep)
    .where(sql`${runStep.runId} = ${input.recordId}::uuid`);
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
): Promise<{ inputHash: string | null; produced: boolean }> {
  const recordId = z.uuid().parse(input.recordId);
  const question = await analysisQuestion(db, { ...input, recordId });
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
  const produced = await runProduce(() =>
    runStructuredFeature<unknown>(
      // SAFETY: both analysis features answer a structured object.
      feature as Parameters<typeof runStructuredFeature<unknown>>[0],
      question.request,
      {
        ...aiRunOwner(null),
        db,
        operation: feature.feature,
        entity: { entityKind: input.entity, entityId: recordId },
        applicationCache: false,
        onAnswered: (answered) => {
          model = answered;
        },
      },
    ),
  );
  if (produced.status === "failed") throw produced.error;
  await repositoryQueries(db)
    .insert(answer)
    .values({
      inputHash,
      feature: feature.feature,
      producer: "model",
      promptVersion: feature.promptVersion,
      output: jsonSnapshot.parse({
        value: question.value(produced.value),
        model,
      }),
      model,
      tier: feature.tier,
      costMicros: produced.costMicros,
      recordKey: recordScopeKey(input.entity, recordId),
    })
    .onConflictDoNothing();
  return { inputHash, produced: true };
}
