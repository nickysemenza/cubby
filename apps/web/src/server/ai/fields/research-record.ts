/**
 * Records a Member session's research as the field's research Answer
 * (ADR 0031). The session reads the field's question (`readResearchBasis`)
 * before researching: a token holding its basis. The write refuses a record
 * whose basis changed since, appends the session's sourced notes once and
 * stores the resulting question's Answer, in one transaction; the record's
 * `fields` job then applies it before asking the decision model (ADR 0036).
 * A field whose value another record decides is never overridden.
 */
import type { ActorContext } from "@cubby/schemas/context";
import {
  fieldResearchSource,
  type fieldResearchBasisInput,
  type fieldResearchBasisOut,
  type fieldResearchInput,
  type fieldResearchOut,
} from "@cubby/schemas/field-authority";
import { financeReviewContext } from "@cubby/schemas/field-suggestion-policy";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { eq, getTableColumns } from "drizzle-orm";
import { z } from "zod";

import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { isGarmentDecisionField } from "~/domains/product/server/repo/garment-evidence";
import { verifyMemberSessionRun } from "~/domains/run/server/repo/member-session";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { decodeBase64UrlText, encodeBase64Url } from "~/lib/base64";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import { fieldJson } from "~/server/ai/policy/field-rules";
import type { Database } from "~/server/db/database";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { answer } from "~/server/db/tables/field-provenance";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { createAppError } from "~/server/errors/app-error";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import {
  FIELD_RESEARCH_FEATURE,
  FIELD_RESEARCH_PROMPT_VERSION,
  fieldAnswer,
  fieldQuestionInput,
  fieldResearchHash,
} from "./repo/field-answer";
import { loadInheritedFields } from "./repo/inherited-fields";
import {
  fieldsPlanOf,
  type EntityFieldsPlan,
  type FieldPlan,
  type FieldsRow,
} from "./repo/plan";

const fieldResearchAnswer = fieldAnswer.extend({
  sources: z.array(fieldResearchSource).min(1).max(10),
});
type FieldResearchAnswer = z.infer<typeof fieldResearchAnswer>;

type FieldTarget = z.output<typeof fieldResearchBasisInput>;
type FieldResearch = z.output<typeof fieldResearchInput>;
type ResearchOutcome = z.output<typeof fieldResearchOut>;

/** Appends text to the record's notes through the entity's own writer. */
export type NotesWriter = (tx: Database, notes: string) => Promise<void>;

const refused = (message: string) =>
  createAppError("FIELD_RESEARCH_REFUSED", message);

async function readRow(db: Database, plan: EntityFieldsPlan, id: string) {
  const [row] = await repositoryQueries(db)
    .select()
    .from(plan.table)
    .where(eq(plan.table.id, id))
    .limit(1);
  return row ?? null;
}

/** The field and record, or a refusal naming why research does not apply. */
async function researchTarget(db: Database, target: FieldTarget) {
  const plan = fieldsPlanOf(target.entity);
  const field = plan?.fields.find(
    (candidate) => candidate.key === target.field && candidate.mode === "fill",
  );
  if (!plan || !field || financeReviewContext(target.entity, target.field))
    throw refused(
      `Cubby does not fill ${target.entity}.${target.field}; write it with entity.update and keep the sources in notes.`,
    );
  if (isGarmentDecisionField(plan.entity, field.key))
    throw refused(
      `Cubby fills ${plan.entity}.${field.key} from garment photos. Edit the field directly to record a member decision.`,
    );
  const recordId = await resolveLiveShortcode(db, target.id, plan.entity);
  if (!recordId) throw refused(`${target.id} was not found.`);
  return { plan, field, recordId };
}

const inheritsValue = async (
  db: Database,
  plan: EntityFieldsPlan,
  field: FieldPlan,
  recordId: string,
) =>
  (await loadInheritedFields(db, plan, [recordId]))
    .get(recordId)
    ?.has(field.key) ?? false;

const researchToken = z.object({
  /** The field's research question hash. */
  b: z.string(),
  /** Retired: the field Asks Cubby owed when the basis was read. */
  a: z.array(z.string()).optional(),
});

const encodeToken = (token: z.output<typeof researchToken>) =>
  encodeBase64Url(JSON.stringify(token));

function decodeToken(basis: string) {
  try {
    return researchToken.parse(JSON.parse(decodeBase64UrlText(basis)));
  } catch {
    throw refused(
      "That is not a research basis; read field_authority_read.research_basis.",
    );
  }
}

const basisOf = async (
  db: Database,
  plan: EntityFieldsPlan,
  field: FieldPlan,
  recordId: string,
  row: FieldsRow,
) =>
  fieldResearchHash(await fieldQuestionInput(db, plan, field, recordId, row));

export async function readResearchBasis(
  db: Database,
  target: FieldTarget,
): Promise<z.output<typeof fieldResearchBasisOut>> {
  const { plan, field, recordId } = await researchTarget(db, target);
  const row = await readRow(db, plan, recordId);
  if (!row) throw refused(`${target.id} was not found.`);
  return {
    basis: encodeToken({ b: await basisOf(db, plan, field, recordId, row) }),
    value: fieldJson(row[field.key]),
    inherited: await inheritsValue(db, plan, field, recordId),
  };
}

/** The value as the column stores it, checked by the entity's own update schema. */
async function storedValue(
  db: Database,
  plan: EntityFieldsPlan,
  field: FieldPlan,
  research: FieldResearch,
) {
  const checked = entityCommandSchema.safeParse({
    action: "update",
    entity: plan.entity,
    id: research.id,
    data: { [field.key]: research.value },
  });
  if (!checked.success)
    throw refused(
      `${String(research.value)} is not a value of ${plan.entity}.${field.key}: ${checked.error.message}`,
    );
  if (!field.reference) return { value: research.value, label: null };
  const code = Array.isArray(research.value) ? null : research.value;
  const id = code
    ? await resolveLiveShortcode(db, code, field.reference)
    : null;
  if (!code || !id)
    throw refused(
      `${String(research.value)} is not a live ${field.reference}.`,
    );
  return { value: id, label: code };
}

/** The notes before this write appended `notes`, when it already did. */
function notesBefore(current: string, notes: string): string | null {
  if (current === notes) return "";
  return current.endsWith(`\n\n${notes}`)
    ? current.slice(0, -(notes.length + 2))
    : null;
}

export async function recordFieldResearch(
  db: Database,
  actor: ActorContext,
  research: FieldResearch,
  writeNotes: NotesWriter,
): Promise<ResearchOutcome> {
  // Agent credentials already verified active membership at authentication.
  if (!actor.agentId && !(await currentMemberLedgerParty(db, actor)))
    throw refused("Field research requires a household member.");
  const token = decodeToken(research.basis);
  const { plan, field, recordId } = await researchTarget(db, research);
  if (research.notes && !getTableColumns(plan.table).notes)
    throw refused(`${plan.entity} records have no notes to append to.`);
  const proposal = await storedValue(db, plan, field, research);
  const sessionId = research.run
    ? await resolveOrThrow(db, "run", research.run)
    : null;
  const outcome = await withTransactionDatabase(db, async (tx) => {
    if (
      sessionId &&
      !(actor.agentId?.startsWith("pi:") && actor.runId === sessionId)
    )
      await verifyMemberSessionRun(tx, actor, sessionId);
    if (await inheritsValue(tx, plan, field, recordId))
      throw refused(
        `${research.id}'s ${field.key} is inherited from another record; research would override it.`,
      );
    const current = await readRow(tx, plan, recordId);
    if (!current) throw refused(`${research.id} was not found.`);
    // A retry of this write finds its own notes already appended.
    const currentNotes = typeof current.notes === "string" ? current.notes : "";
    const before = research.notes
      ? notesBefore(currentNotes, research.notes)
      : null;
    const seenRow =
      before !== null && research.notes
        ? { ...current, notes: before || null }
        : current;
    const appended =
      before !== null &&
      (await basisOf(tx, plan, field, recordId, seenRow)) === token.b;
    if (
      !appended &&
      (await basisOf(tx, plan, field, recordId, current)) !== token.b
    )
      throw refused(
        `${research.id} changed since its research basis was read; read field_authority_read.research_basis again, check the research still holds, and retry.`,
      );
    let row = current;
    if (research.notes && !appended) {
      await writeNotes(
        tx,
        currentNotes.trim()
          ? `${currentNotes}\n\n${research.notes}`
          : research.notes,
      );
      row = (await readRow(tx, plan, recordId)) ?? current;
    }
    const inputHash =
      row === current && !appended
        ? token.b
        : await basisOf(tx, plan, field, recordId, row);
    const output: FieldResearchAnswer = {
      proposal: {
        ...proposal,
        confidence: research.confidence,
        runnerUp: null,
      },
      outcome: "research",
      sources: research.sources,
    };
    const inserted = await repositoryQueries(tx)
      .insert(answer)
      .values({
        inputHash,
        feature: FIELD_RESEARCH_FEATURE,
        producer: "model",
        promptVersion: FIELD_RESEARCH_PROMPT_VERSION,
        output: fieldResearchAnswer.parse(output),
        model: actor.agentId?.startsWith("pi:")
          ? actor.agentId.slice(3)
          : research.model,
        costMicros: 0,
        executor: actor.agentId ?? `member:${actor.userId}`,
        runId: sessionId,
        field: field.key,
        recordKey: recordScopeKey(plan.entity, recordId),
      })
      .onConflictDoNothing()
      .returning({ inputHash: answer.inputHash });
    const status: ResearchOutcome["status"] = inserted.length
      ? "recorded"
      : "already_answered";
    if (sessionId && status === "recorded") {
      const fingerprint = await sha256Hex(
        JSON.stringify({
          entity: plan.entity,
          recordId,
          field: field.key,
          basis: research.basis,
        }),
      );
      await insertOperation(
        getDb(tx),
        {
          runId: sessionId,
          operationId: `field-research:${fingerprint}`,
          kind: "member_session_evidence",
          inputFingerprint: fingerprint,
          state: "completed",
          result: {
            target: {
              entityKind: plan.entity,
              entityId: recordId,
              state: "completed",
            },
            field: field.key,
            basis: research.basis,
          },
        },
        { ifAbsent: true },
      );
    }
    return { status };
  });
  // The record's `fields` job applies the research under ADR 0028's rules.
  // An existing answer may have committed before the earlier send failed.
  await enqueueBackgroundJob({
    version: BACKGROUND_JOB_MESSAGE_VERSION,
    kind: "field_fill",
    entity: plan.entity,
    recordId,
    fields: [field.key],
    ...(sessionId ? { runId: sessionId } : {}),
  });
  return outcome;
}
