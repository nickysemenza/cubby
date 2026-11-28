/**
 * Records a Member session's research as the field's research Answer
 * (ADR 0031). The session reads the field's question (`readResearchBasis`)
 * before researching; the write refuses a record whose question changed since,
 * appends the session's sourced notes, answers the resulting question and
 * gives up Cubby's own Asks for the question it saw or answered, all in one
 * household transaction. A field whose value another record decides is never
 * overridden.
 */
import type { ActorContext } from "@cubby/schemas/context";
import type {
  fieldResearchBasisInput,
  fieldResearchBasisOut,
  fieldResearchInput,
  fieldResearchOut,
} from "@cubby/schemas/field-authority";
import { FIELDS_SCOPE, recordScopeKey } from "@cubby/schemas/kernel/capability";
import { askState } from "@cubby/schemas/kernel/machinery";
import { eq, getTableColumns, sql } from "drizzle-orm";
import { z } from "zod";

import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import { fieldJson, valueKey } from "~/server/ai/policy/field-rules";
import {
  effectiveSourceSql,
  inheritedFieldOfColumn,
} from "~/server/db/computed/effective-field";
import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { createAppError } from "~/server/errors/app-error";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  fieldsPlanOf,
  type EntityFieldsPlan,
  type FieldPlan,
  type FieldsRow,
} from "./repo/plan";
import {
  fieldResearchAsk,
  fieldResearchQuestion,
  type FieldResearchAnswer,
} from "./research";

type FieldTarget = z.output<typeof fieldResearchBasisInput>;
type FieldResearch = z.output<typeof fieldResearchInput>;
type ResearchOutcome = z.output<typeof fieldResearchOut>;

/** Appends text to the record's notes through the entity's own writer. */
export type NotesWriter = (tx: Database, notes: string) => Promise<void>;

const refused = (message: string) =>
  createAppError("FIELD_RESEARCH_REFUSED", message);

const OWED = sql`(${sqlEnumConstant(askState, "queued")}, ${sqlEnumConstant(askState, "unknown")})`;

async function readRow(db: Database, plan: EntityFieldsPlan, id: string) {
  const [row] = await repositoryQueries(db)
    .select()
    .from(plan.table)
    .where(eq(plan.table.id, id))
    .limit(1);
  // SAFETY: a fields table's row by column property name.
  return (row as FieldsRow | undefined) ?? null;
}

/** The field and record, or a refusal naming why research does not apply. */
async function researchTarget(db: Database, target: FieldTarget) {
  const plan = fieldsPlanOf(target.entity);
  const field = plan?.fields.find(
    (candidate) => candidate.key === target.field && candidate.mode === "fill",
  );
  if (!plan || !field)
    throw refused(
      `Cubby does not fill ${target.entity}.${target.field}; write it with entity.update and keep the sources in notes.`,
    );
  const recordId = await resolveLiveShortcode(db, target.id, plan.entity);
  if (!recordId) throw refused(`${target.id} was not found.`);
  return { plan, field, recordId };
}

/** Whether another record's value decides the field (resolution.inherit). */
async function inheritsValue(
  db: Database,
  plan: EntityFieldsPlan,
  field: FieldPlan,
  recordId: string,
): Promise<boolean> {
  const column = getTableColumns(plan.table)[field.key];
  if (!column || !inheritedFieldOfColumn(plan.entity, column.name))
    return false;
  const result = await repositoryQueries(db).execute<{
    position: number | null;
  }>(
    sql`SELECT (${effectiveSourceSql(plan.entity, field.key, {
      id: sql`${recordId}::uuid`,
    })}->>'position')::int AS position`,
  );
  return (result.rows[0]?.position ?? 0) > 0;
}

const basisOf = async (
  plan: EntityFieldsPlan,
  field: FieldPlan,
  recordId: string,
  row: FieldsRow,
) =>
  (await import("~/server/kernel/api")).hashCanonical(
    fieldResearchQuestion(plan.entity, recordId, field, row),
  );

export async function readResearchBasis(
  db: Database,
  target: FieldTarget,
): Promise<z.output<typeof fieldResearchBasisOut>> {
  const { plan, field, recordId } = await researchTarget(db, target);
  const row = await readRow(db, plan, recordId);
  if (!row) throw refused(`${target.id} was not found.`);
  return {
    basis: await basisOf(plan, field, recordId, row),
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

const owedAsk = z.object({
  inputHash: z.string(),
  row: z.record(z.string(), z.json()).nullable(),
});

type BasisRow = NonNullable<z.output<typeof owedAsk>["row"]>;

const matchesBasis = (questionRow: BasisRow, askRow: BasisRow) =>
  Object.entries(questionRow).every(
    ([key, value]) => valueKey(askRow[key] ?? null) === valueKey(value),
  );

export async function recordFieldResearch(
  db: Database,
  actor: ActorContext,
  research: FieldResearch,
  writeNotes: NotesWriter,
): Promise<ResearchOutcome> {
  if (!actor.oauthClientId || actor.runId)
    throw refused("Only a member's own MCP session records research.");
  const { plan, field, recordId } = await researchTarget(db, research);
  if (await inheritsValue(db, plan, field, recordId))
    throw refused(
      `${research.id}'s ${field.key} is inherited from another record; research would override it.`,
    );
  if (research.notes && !getTableColumns(plan.table).notes)
    throw refused(`${plan.entity} records have no notes to append to.`);
  const proposal = await storedValue(db, plan, field, research);
  const kernel = await import("~/server/kernel/api");
  const { productionKernel } = await import("~/server/kernel/kernel");
  const registry = (await productionKernel()).registry;
  const scope = {
    kind: FIELDS_SCOPE,
    key: recordScopeKey(plan.entity, recordId),
  };
  return kernel.householdWrite(db, async (tx) => {
    const seenRow = await readRow(tx, plan, recordId);
    if (!seenRow) throw refused(`${research.id} was not found.`);
    if ((await basisOf(plan, field, recordId, seenRow)) !== research.basis)
      throw refused(
        `${research.id} changed since its research basis was read; read suggestions_read.research_basis again, check the research still holds, and retry.`,
      );
    const seen = fieldResearchQuestion(plan.entity, recordId, field, seenRow);
    let row = seenRow;
    if (research.notes) {
      const current = typeof seenRow.notes === "string" ? seenRow.notes : "";
      await writeNotes(
        tx,
        current.trim() ? `${current}\n\n${research.notes}` : research.notes,
      );
      row = (await readRow(tx, plan, recordId)) ?? seenRow;
    }
    const question = fieldResearchQuestion(plan.entity, recordId, field, row);
    const output: FieldResearchAnswer = {
      proposal: {
        ...proposal,
        confidence: research.confidence,
        runnerUp: null,
      },
      outcome: "research",
      sources: research.sources,
    };
    const askId = await kernel.queueAsk(tx, fieldResearchAsk, question, {
      scopes: [scope],
      record: { entity: plan.entity, id: recordId },
    });
    // A lapsed claim from an interrupted session is replay-safe to take over.
    const claim = await kernel.claimExternalAsk(tx, fieldResearchAsk, {
      id: askId,
      executor: `member-session:${actor.oauthClientId}`,
      leaseMs: 60_000,
      reclaimExpired: true,
    });
    let status: ResearchOutcome["status"];
    if (claim) {
      const settled = await kernel.settleExternalAsk(
        tx,
        registry,
        fieldResearchAsk,
        claim,
        { output, model: research.model, costMicros: 0 },
        {
          validate: async (inner) => {
            const current = await readRow(inner, plan, recordId);
            return (
              current !== null &&
              valueKey(
                fieldResearchQuestion(plan.entity, recordId, field, current),
              ) === valueKey(question)
            );
          },
          evidence: async () => [],
        },
      );
      if (settled.status === "refused")
        throw refused(
          `${research.id} changed while the research was recorded; read it again and retry.`,
        );
      status = settled.status === "replayed" ? "already_answered" : "recorded";
    } else {
      const answered = await repositoryQueries(tx).execute<{ one: number }>(sql`
        SELECT 1 AS one FROM "Answer" a JOIN "Ask" k ON k."inputHash" = a."inputHash"
        WHERE k.id = ${askId}::uuid`);
      status = answered.rows.length ? "already_answered" : "in_progress";
    }
    if (status === "in_progress") return { status, retiredAsks: 0 };
    // Only Cubby's Asks for the question the session saw or answered; a
    // newer question stays the Worker's. A replay completes the same set.
    const owed = await repositoryQueries(tx).execute<
      z.input<typeof owedAsk>
    >(sql`
      SELECT DISTINCT k."inputHash", k.input->${"input"}->${"row"} AS row
      FROM "AskScope" s JOIN "Ask" k ON k.id = s."askId"
      WHERE s."scopeKind" = ${scope.kind} AND s."scopeKey" = ${scope.key}
        AND k.feature = ${FIELD_SUGGESTION_FEATURE.feature}
        AND k.input->${"input"}->>${"field"} = ${field.key}
        AND k."cancelledAt" IS NULL AND k.state IN ${OWED}`);
    const retired = z
      .array(owedAsk)
      .parse(owed.rows)
      .filter(
        (ask) =>
          ask.row &&
          (matchesBasis(seen.row, ask.row) ||
            matchesBasis(question.row, ask.row)),
      );
    if (retired.length)
      await kernel.decide(
        tx,
        actor,
        retired.map((ask) => ({
          channel: "assignment" as const,
          kind: "set" as const,
          subject: kernel.askSubject(ask.inputHash),
          field: kernel.ASK_OUTCOME_FIELD,
          value: "abandoned",
        })),
      );
    return { status, retiredAsks: retired.length };
  });
}
