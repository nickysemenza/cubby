import { entityRefKey } from "@cubby/schemas/entity";
/** Field assignments and automatic writes retain separate provenance.
 * The inspector shows the answer matching the current question. */
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type { FieldGuess, FieldOrigin } from "@cubby/schemas/field-authority";
import { undecidedFieldValue } from "@cubby/schemas/field-suggestion-policy";
import { parseEntityRef } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
  recordScopeKey,
} from "~/server/ai/fields/repo/provenance-keys";
import { emptyFieldProposal, valueKey } from "~/server/ai/policy/field-rules";
import type { Database } from "~/server/db/database";
import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { lookupShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  fieldResearchHash,
  fieldPredictionHash,
  fieldQuestionInput,
  independentCategory,
} from "./field-answer";
import { assignmentKind, fieldPlan, type FieldsRow } from "./plan";
import { readStoredRows } from "./stored-field";

const ASSIGNMENT = sqlEnumConstant(decisionChannel, "assignment");
const VETO = sqlEnumConstant(decisionChannel, "veto");

const proposal = z.object({
  value: z.string(),
  label: z.string().nullable(),
  confidence: z.number(),
});
const usedAnswer = z.object({
  id: z.string(),
  inputHash: z.string(),
  model: z.string().nullable(),
  at: z.coerce.date(),
  output: z.object({
    proposal: proposal.extend({ runnerUp: proposal.nullable() }).nullable(),
  }),
});

/**
 * A guess's id: the Ask that produced it, or its `inputHash` once Answers
 * are produced without one (ADR 0036).
 */
const answerId = sql`coalesce(a."askId"::text, a."inputHash")`;

/** The same exact answer keys and precedence as the fill job. Never
 * infer eligibility from creation time or another run for the same field. */
async function readFieldState(
  db: Database,
  entity: ShortcodeEntity,
  recordId: string,
  field: string,
) {
  const plan = fieldPlan(entity, field);
  if (!plan) return null;
  const [assignment, storedRows] = await Promise.all([
    readAssignment(db, entity, recordId, field),
    readStoredRows(
      db,
      plan.entity,
      [recordId],
      [...plan.field.basis, field, "shortcode"],
    ),
  ]);
  const stored = storedRows.get(recordId);
  if (!stored) return null;
  const input = await fieldQuestionInput(
    db,
    plan.entity,
    plan.field,
    recordId,
    stored,
  );
  const [predictionHash, researchHash] = await Promise.all([
    fieldPredictionHash(db, input),
    fieldResearchHash(input),
  ]);
  const result = await repositoryQueries(db).execute<FieldsRow>(sql`
    SELECT ${answerId} AS id, a."inputHash", a."createdAt" AS at, a.model, a.output
    FROM "Answer" a
    WHERE a."inputHash" IN (${predictionHash}, ${researchHash})
      AND a."recordKey" = ${recordScopeKey(entity, recordId)} AND a.field = ${field}
    ORDER BY (a."inputHash" = ${predictionHash}) DESC
    LIMIT 1`);
  const answer = usedAnswer.safeParse(result.rows[0]).data ?? null;
  return {
    entity,
    recordId,
    field,
    plan,
    assignment,
    answer,
    value: stored[field] ?? null,
  };
}

/** The newest Cubby write of `field`, with the field's Answer among its inputs. */
async function readCubbyWrite(
  db: RepositoryQueryInput,
  entity: ShortcodeEntity,
  recordId: string,
  field: string,
) {
  const result = await repositoryQueries(db).execute<FieldsRow>(sql`
    SELECT ${answerId} AS id, a."inputHash", l."createdAt" AS at, a.model, a.output
    FROM "AuditLog" l
    CROSS JOIN LATERAL jsonb_array_elements(l.provenance->${"inputs"}) used
    JOIN "Answer" a ON a."inputHash" = used->>${"inputHash"}
    WHERE l."entityKind" = ${entity} AND l."entityId" = ${recordId}::uuid
      AND l.provenance IS NOT NULL AND l.changes ? ${field}
      AND used->>${"kind"} = ${"answer"} AND a.field = ${field}
    ORDER BY l."createdAt" DESC
    LIMIT 1`);
  return usedAnswer.safeParse(result.rows[0]).data ?? null;
}

const decisionRow = z.object({
  kind: decisionKind,
  at: z.coerce.date(),
  actorKind: decisionActorKind,
  name: z.string().nullable(),
});

/** The newest assignment row on the field, in force or a release. */
async function readAssignment(
  db: RepositoryQueryInput,
  entity: ShortcodeEntity,
  recordId: string,
  field: string,
) {
  const result = await repositoryQueries(db).execute<FieldsRow>(sql`
    SELECT d.kind, d.at, d."actorKind", u.name
    FROM "Decision" d LEFT JOIN "user" u ON u.id = d."actorId"
    WHERE d.channel = ${ASSIGNMENT} AND d.subject = ${recordScopeKey(entity, recordId)}
      AND d.slot = ${field}
    ORDER BY d.at DESC, d.id DESC
    LIMIT 1`);
  const row = decisionRow.safeParse(result.rows[0]).data;
  return row ? { ...row, kind: assignmentKind(entity, field, row.kind) } : null;
}

/** A reference value as the picker names it: its public shortcode. */
async function publicValue(
  db: RepositoryQueryInput,
  reference: ShortcodeEntity | null,
  value: string,
): Promise<string> {
  if (!reference) return value;
  const codes = await lookupShortcodes(db, [parseEntityRef(reference, value)]);
  return codes.get(entityRefKey(reference, value)) ?? value;
}

/** Independent category answers remain inspectable under an override. */
export async function readFieldGuess(
  db: Database,
  entity: ShortcodeEntity,
  recordId: string,
  field: string,
): Promise<FieldGuess | null> {
  const state = await readFieldState(db, entity, recordId, field);
  return state ? visibleGuess(db, state) : null;
}

async function visibleGuess(
  db: RepositoryQueryInput,
  state: NonNullable<Awaited<ReturnType<typeof readFieldState>>>,
): Promise<FieldGuess | null> {
  const { entity, recordId, field, assignment, answer, value, plan } = state;
  const independent = independentCategory(entity, field);
  if (!independent && assignment && assignment.kind !== "release") return null;
  const guess = answer?.output.proposal;
  if (
    !guess ||
    emptyFieldProposal(guess.value) ||
    (!independent && String(value ?? "") === guess.value)
  )
    return null;
  const vetoes = await repositoryQueries(db).execute<{ value: unknown }>(sql`
    SELECT DISTINCT ON (d.slot) d.value FROM "Decision" d
    WHERE d.channel = ${VETO} AND d.subject = ${recordScopeKey(entity, recordId)}
      AND d.field = ${field}
    ORDER BY d.slot, d.at DESC, d.id DESC`);
  const wasVetoed = (value: string) =>
    vetoes.rows.some((row) => valueKey(row.value) === value);
  if (wasVetoed(guess.value)) return null;
  const reference = plan.field.reference;
  return {
    suggestionId: answer.id,
    fingerprint: answer.inputHash,
    predictedAt: answer.at.toISOString(),
    ...(answer.model ? { model: answer.model } : {}),
    value: await publicValue(db, reference, guess.value),
    confidence: guess.confidence,
    runnerUp:
      guess.runnerUp &&
      !emptyFieldProposal(guess.runnerUp.value) &&
      !wasVetoed(guess.runnerUp.value)
        ? {
            value: await publicValue(db, reference, guess.runnerUp.value),
            confidence: guess.runnerUp.confidence,
          }
        : null,
  };
}

/** Who holds the field, who decided it, and Cubby's guess, for Why this value. */
export async function describeFieldOrigin(
  db: Database,
  entity: ShortcodeEntity,
  recordId: string,
  field: string,
): Promise<FieldOrigin | null> {
  const state = await readFieldState(db, entity, recordId, field);
  if (!state) return null;
  const { assignment, answer, value, plan } = state;
  const base = {
    apply: plan.field.apply,
    fillOnly: plan.field.fillOnly,
    guess: await visibleGuess(db, state),
  };
  if (assignment && assignment.kind !== "release")
    return {
      ...base,
      holder: "person",
      at: assignment.at.toISOString(),
      confidence: null,
      keptAt:
        answer?.output.proposal &&
        answer.output.proposal.value === String(value ?? "") &&
        answer.at < assignment.at
          ? assignment.at.toISOString()
          : null,
      writer: {
        kind:
          assignment.actorKind === "system"
            ? "import"
            : assignment.actorKind === "agent"
              ? "agent"
              : "member",
        name: assignment.actorKind === "member" ? assignment.name : null,
      },
      released: false,
    };
  const open = undecidedFieldValue(entity, field, value);
  if (!open && independentCategory(entity, field))
    return {
      ...base,
      holder: "person",
      at: null,
      confidence: null,
      keptAt: null,
      writer: null,
      released: false,
    };
  const written = open
    ? null
    : await readCubbyWrite(db, entity, recordId, field);
  const cubbyAnswer =
    written?.output.proposal &&
    written.output.proposal.value === String(value ?? "")
      ? written
      : null;
  return {
    ...base,
    holder: open ? "open" : "cubby",
    at: cubbyAnswer ? cubbyAnswer.at.toISOString() : null,
    confidence: cubbyAnswer?.output.proposal?.confidence ?? null,
    keptAt: null,
    writer: open ? null : { kind: "cubby", name: null },
    released: assignment?.kind === "release",
  };
}
