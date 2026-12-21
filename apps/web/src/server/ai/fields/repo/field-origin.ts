/** Field assignments and automatic writes retain separate provenance.
 * The inspector shows the answer matching the current question. */
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import type { FieldGuess, FieldOrigin } from "@cubby/schemas/field-authority";
import { undecidedFieldValue } from "@cubby/schemas/field-suggestion-policy";
import { entityIdSchema, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import {
  decisionActorKind,
  decisionChannel,
  decisionKind,
  FIELDS_SCOPE,
  recordScopeKey,
} from "~/server/ai/fields/repo/provenance-keys";
import { emptyFieldProposal, valueKey } from "~/server/ai/policy/field-rules";
import type { Database } from "~/server/db/database";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import type { ShortcodeTable } from "~/server/generic/shortcode/repo/shortcode-tables";

import {
  fieldPredictionHash,
  readFieldAnswer,
  fieldQuestionInput,
  independentPrediction,
} from "./field-answer";
import {
  classificationColumnsFor,
  createRowClassificationGate,
} from "./field-classification";
import { assignmentKind, fieldPlan, type FieldsRow } from "./plan";
import { readStoredRows } from "./stored-field";

const ASSIGNMENT = sqlEnumConstant(decisionChannel, "assignment");
const VETO = sqlEnumConstant(decisionChannel, "veto");

const proposal = z.object({
  value: z.string(),
  label: z.string().nullable(),
  confidence: z.number().min(0).max(1),
});
const usedAnswer = z.object({
  id: z.string(),
  inputHash: z.string(),
  model: z.string().nullable(),
  run: z.string().nullable(),
  at: z.coerce.date(),
  output: z.object({
    proposal: proposal
      .extend({
        confidence: proposal.shape.confidence.nullable(),
        runnerUp: proposal.nullable(),
      })
      .nullable(),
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
  if (!plan || plan.field.mode !== "fill") return null;
  const [assignment, storedRows] = await Promise.all([
    readAssignment(db, entity, recordId, field),
    readStoredRows(
      db,
      plan.entity,
      [recordId],
      [
        ...new Set([
          ...plan.field.basis,
          ...classificationColumnsFor(entity, field),
          field,
          "shortcode",
          ...(plan.entity.hasDeletedAt ? ["deletedAt"] : []),
        ]),
      ],
    ),
  ]);
  const stored = storedRows.get(recordId);
  if (!stored || (plan.entity.hasDeletedAt && stored.deletedAt)) return null;
  const input = await fieldQuestionInput(
    db,
    plan.entity,
    plan.field,
    recordId,
    stored,
  );
  const storedAnswer = await readFieldAnswer(
    db,
    input,
    await fieldPredictionHash(db, input),
  );
  const answer = usedAnswer.safeParse(storedAnswer).data ?? null;
  return {
    entity,
    recordId,
    field,
    plan,
    assignment,
    answer,
    stored,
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
  const scopeKey = recordScopeKey(entity, recordId);
  const result = await repositoryQueries(db).execute<FieldsRow>(sql`
    SELECT ${answerId} AS id, a."inputHash", l."createdAt" AS at, a.model, a.output
    FROM "AuditLog" l
    CROSS JOIN LATERAL jsonb_array_elements(l.provenance->${"inputs"}) used
    JOIN "Answer" a ON a."inputHash" = used->>${"inputHash"}
    WHERE l."entityKind" = ${entity} AND l."entityId" = ${recordId}::uuid
      AND l.action = ${"update"}
      AND l.provenance IS NOT NULL AND l.changes ? ${field}
      AND l.provenance->${"scope"}->>${"kind"} = ${FIELDS_SCOPE}
      AND l.provenance->${"scope"}->>${"key"} = ${scopeKey}
      AND jsonb_typeof(l.provenance->${"inputs"}) = ${"array"}
      AND used->>${"kind"} = ${"answer"}
      AND a."recordKey" = ${scopeKey} AND a.field = ${field}
    ORDER BY l."createdAt" DESC, l.id DESC
    LIMIT 1`);
  return usedAnswer.safeParse(result.rows[0]).data ?? null;
}

const decisionRow = z.object({
  kind: decisionKind,
  at: z.coerce.date(),
  actorKind: decisionActorKind,
  name: z.string().nullable(),
  proposalHash: z.string().nullable(),
});

/** The newest assignment row on the field, in force or a release. */
async function readAssignment(
  db: RepositoryQueryInput,
  entity: ShortcodeEntity,
  recordId: string,
  field: string,
) {
  const result = await repositoryQueries(db).execute<FieldsRow>(sql`
    SELECT d.kind, d.at, d."actorKind", u.name, d."proposalHash"
    FROM "Decision" d LEFT JOIN "user" u ON u.id = d."actorId"
    WHERE d.channel = ${ASSIGNMENT} AND d.subject = ${recordScopeKey(entity, recordId)}
      AND d.slot = ${field}
    ORDER BY d.at DESC, d.id DESC
    LIMIT 1`);
  const row = decisionRow.safeParse(result.rows[0]).data;
  return row ? { ...row, kind: assignmentKind(entity, field, row.kind) } : null;
}

/** Live public shortcodes for reference answers; deleted or missing ids stay absent. */
async function livePublicShortcodes(
  db: RepositoryQueryInput,
  reference: ShortcodeEntity,
  values: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const schema = entityIdSchema(reference);
  const ids = [
    ...new Set(
      values.flatMap((value) => {
        const parsed = schema.safeParse(value);
        return parsed.success ? [parsed.data] : [];
      }),
    ),
  ];
  if (!ids.length) return new Map();
  const table: ShortcodeTable = SHORTCODE_TABLE[reference];
  const rows = await repositoryQueries(db)
    .select({ id: table.id, shortcode: table.shortcode })
    .from(table)
    .where(and(inArray(table.id, ids), notDeleted(table)));
  return new Map(
    rows.map((row) => [
      String(row.id),
      parseShortcodeFor(reference, String(row.shortcode)),
    ]),
  );
}

/** The live record each saved reference id now stands for, following merges. */
export async function survivingIds(
  db: RepositoryQueryInput,
  reference: ShortcodeEntity,
  values: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const schema = entityIdSchema(reference);
  const ids = [
    ...new Set(values.filter((value) => schema.safeParse(value).success)),
  ];
  if (!ids.length) return new Map();
  const rows = await repositoryQueries(db).execute<FieldsRow>(sql`
    SELECT id::text AS id, COALESCE("mergedIntoId", id)::text AS survivor
    FROM "Entity" WHERE id = ANY(${uuidArrayParam(ids)})`);
  return new Map(
    rows.rows.map((row) => [String(row.id), String(row.survivor)]),
  );
}

/** Independent answers remain inspectable under an override. */
export async function readFieldGuess(
  db: Database,
  entity: ShortcodeEntity,
  recordId: string,
  field: string,
): Promise<FieldGuess | null> {
  const state = await readFieldState(db, entity, recordId, field);
  return state ? visibleGuess(db, state) : null;
}

const vetoRow = z.object({
  kind: decisionKind,
  value: z.unknown(),
});

async function visibleGuess(
  db: Database,
  state: NonNullable<Awaited<ReturnType<typeof readFieldState>>>,
): Promise<FieldGuess | null> {
  const { entity, recordId, field, assignment, answer, stored, value, plan } =
    state;
  const independent = independentPrediction(entity, field);
  if (!independent && assignment && assignment.kind !== "release") return null;
  if (
    !independent &&
    plan.field.apply !== "auto" &&
    !undecidedFieldValue(entity, field, value)
  )
    return null;
  const guess = answer?.output.proposal;
  if (
    !guess ||
    emptyFieldProposal(guess.value) ||
    undecidedFieldValue(entity, field, guess.value) ||
    (!independent && String(value ?? "") === guess.value)
  )
    return null;
  if (!(await createRowClassificationGate(db, entity, stored)(field)))
    return null;
  const vetoes = await repositoryQueries(db).execute<FieldsRow>(sql`
    SELECT DISTINCT ON (d.slot) d.kind, d.value FROM "Decision" d
    WHERE d.channel = ${VETO} AND d.subject = ${recordScopeKey(entity, recordId)}
      AND d.field = ${field}
    ORDER BY d.slot, d.at DESC, d.id DESC`);
  const vetoedKeys = vetoes.rows.flatMap((raw) => {
    const row = vetoRow.safeParse(raw).data;
    return row?.kind === "veto" ? [valueKey(row.value)] : [];
  });
  const reference = plan.field.reference;
  // Merging a vetoed record must not bring its value back under another id.
  const survivors =
    reference && vetoedKeys.length
      ? await survivingIds(db, reference, [
          ...vetoedKeys,
          guess.value,
          ...(guess.runnerUp ? [guess.runnerUp.value] : []),
        ])
      : null;
  const canonical = (candidate: string) =>
    survivors?.get(candidate) ?? candidate;
  const vetoedValues = new Set(vetoedKeys.map(canonical));
  const wasVetoed = (candidate: string) =>
    vetoedValues.has(canonical(candidate));
  if (wasVetoed(guess.value)) return null;
  const candidateRunnerUp =
    guess.runnerUp &&
    !emptyFieldProposal(guess.runnerUp.value) &&
    !undecidedFieldValue(entity, field, guess.runnerUp.value) &&
    !wasVetoed(guess.runnerUp.value) &&
    guess.runnerUp.value !== guess.value
      ? guess.runnerUp
      : null;
  const liveCodes = reference
    ? await livePublicShortcodes(db, reference, [
        guess.value,
        ...(candidateRunnerUp ? [candidateRunnerUp.value] : []),
      ])
    : null;
  const resolvedValue = reference ? liveCodes?.get(guess.value) : guess.value;
  if (!resolvedValue) return null;
  const resolvedRunnerUp = candidateRunnerUp
    ? reference
      ? liveCodes?.get(candidateRunnerUp.value)
      : candidateRunnerUp.value
    : null;
  return {
    suggestionId: answer.id,
    fingerprint: answer.inputHash,
    predictedAt: answer.at.toISOString(),
    ...(answer.run ? { run: parseShortcodeFor("run", answer.run) } : {}),
    ...(answer.model ? { model: answer.model } : {}),
    value: resolvedValue,
    // Installed clients still decode a required number. Only the wire
    // representation uses the conservative floor for an unscored pick.
    confidence: guess.confidence ?? 0,
    ...(guess.confidence === null ? { unscored: true } : {}),
    runnerUp:
      candidateRunnerUp &&
      resolvedRunnerUp &&
      resolvedRunnerUp !== resolvedValue
        ? {
            value: resolvedRunnerUp,
            confidence: candidateRunnerUp.confidence,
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
        assignment.actorKind === "member" &&
        !independentPrediction(entity, field) &&
        (plan.field.apply === "auto" || assignment.proposalHash !== null) &&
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
  if (!open && independentPrediction(entity, field))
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
  if (!open && !cubbyAnswer && plan.field.apply !== "auto")
    return {
      ...base,
      holder: "person",
      at: null,
      confidence: null,
      keptAt: null,
      writer: null,
      released: false,
    };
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
