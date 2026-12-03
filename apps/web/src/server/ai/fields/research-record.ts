/**
 * Records a Member session's research as the field's research Answer
 * (ADR 0031). The session reads the field's question (`readResearchBasis`)
 * before researching: a token holding its basis and the exact field Asks
 * Cubby owed then. The write refuses a record whose basis changed since,
 * appends the session's sourced notes once, answers the resulting question and
 * gives up only those Asks, all in one household transaction. A field whose
 * value another record decides is never overridden.
 */
import type { ActorContext } from "@cubby/schemas/context";
import type {
  fieldResearchBasisInput,
  fieldResearchBasisOut,
  fieldResearchInput,
  fieldResearchOut,
} from "@cubby/schemas/field-authority";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { FIELDS_SCOPE, recordScopeKey } from "@cubby/schemas/kernel/capability";
import { askState } from "@cubby/schemas/kernel/machinery";
import { decodeBase64UrlText, encodeBase64Url } from "@cubby/shared/base64";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, desc, eq, getTableColumns, sql } from "drizzle-orm";
import { z } from "zod";

import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import {
  decideField,
  fieldJson,
  valueKey,
} from "~/server/ai/policy/field-rules";
import type { Database } from "~/server/db/database";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { decision } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { product } from "~/server/db/retained-tables";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { currentMemberLedgerParty } from "~/server/domains/ledger-party/repo/current-member-party";
import { assertMemberSessionAssignment } from "~/server/domains/run/repo/member-session";
import { insertOperation } from "~/server/domains/run/repo/run-operation";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { createAppError } from "~/server/errors/app-error";
import { reportResearchDuplicate } from "~/server/generic/data-quality/repo/exceptions";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { recordSubject, VETO_SEPARATOR } from "~/server/kernel/keys";

import { assignmentsInForce } from "./repo/field-decisions";
import {
  fieldsPlanOf,
  type EntityFieldsPlan,
  type FieldPlan,
  type FieldsRow,
} from "./repo/plan";
import {
  fieldResearchAsk,
  fieldResearchQuestion,
  loadInheritedFields,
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
  /** Cubby's field Asks owed when the basis was read. */
  a: z.array(z.string()),
});

const encodeToken = (token: z.output<typeof researchToken>) =>
  encodeBase64Url(JSON.stringify(token));

function decodeToken(basis: string) {
  try {
    return researchToken.parse(JSON.parse(decodeBase64UrlText(basis)));
  } catch {
    throw refused(
      "That is not a research basis; read suggestions_read.research_basis.",
    );
  }
}

/** Cubby's field-suggestion Asks for the field still queued or unknown. */
async function owedAsks(
  db: Database,
  plan: EntityFieldsPlan,
  field: FieldPlan,
  recordId: string,
) {
  const result = await repositoryQueries(db).execute<{ inputHash: string }>(sql`
    SELECT DISTINCT k."inputHash" FROM "AskScope" s JOIN "Ask" k ON k.id = s."askId"
    WHERE s."scopeKind" = ${FIELDS_SCOPE}
      AND s."scopeKey" = ${recordScopeKey(plan.entity, recordId)}
      AND k.feature = ${FIELD_SUGGESTION_FEATURE.feature}
      AND k.input->${"input"}->>${"field"} = ${field.key}
      AND k."cancelledAt" IS NULL AND k.state IN ${OWED}
    ORDER BY k."inputHash"`);
  return result.rows.map((row) => row.inputHash);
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
    basis: encodeToken({
      b: await basisOf(plan, field, recordId, row),
      a: await owedAsks(db, plan, field, recordId),
    }),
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
  const kernel = await import("~/server/kernel/api");
  const { productionKernel } = await import("~/server/kernel/kernel");
  const registry = (await productionKernel()).registry;
  const executor = actor.agentId ?? `member:${actor.userId}`;
  const sessionId = research.run
    ? await resolveOrThrow(db, "run", research.run)
    : null;
  return kernel.householdWrite(db, async (tx) => {
    if (
      sessionId &&
      !(actor.agentId?.startsWith("pi:") && actor.runId === sessionId)
    )
      await assertMemberSessionAssignment(
        tx,
        actor,
        sessionId,
        plan.entity,
        recordId,
      );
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
      (await basisOf(plan, field, recordId, seenRow)) === token.b;
    if (
      !appended &&
      (await basisOf(plan, field, recordId, current)) !== token.b
    )
      throw refused(
        `${research.id} changed since its research basis was read; read suggestions_read.research_basis again, check the research still holds, and retry.`,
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
      scopes: [
        { kind: FIELDS_SCOPE, key: recordScopeKey(plan.entity, recordId) },
      ],
      record: { entity: plan.entity, id: recordId },
    });
    const held = await researchClaim(tx, askId);
    // An interrupted session's lapsed claim is released without spending an
    // attempt: research places no paid call, so taking it over is safe.
    if (held.lapsed && held.token && held.executor)
      await kernel.releaseExternalAsk(tx, {
        id: askId,
        token: held.token,
        executor: held.executor,
      });
    const claim = held.answered
      ? null
      : await kernel.claimExternalAsk(tx, fieldResearchAsk, {
          id: askId,
          executor,
          leaseMs: 60_000,
        });
    let status: ResearchOutcome["status"];
    if (claim) {
      const settled = await kernel.settleExternalAsk(
        tx,
        registry,
        fieldResearchAsk,
        claim,
        {
          output,
          model: actor.agentId?.startsWith("pi:")
            ? actor.agentId.slice(3)
            : research.model,
          costMicros: 0,
        },
        {
          validate: async (inner) => {
            const latest = await readRow(inner, plan, recordId);
            return (
              latest !== null &&
              valueKey(
                fieldResearchQuestion(plan.entity, recordId, field, latest),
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
      const after = await researchClaim(tx, askId);
      if (after.answered) status = "already_answered";
      else if (after.live) status = "in_progress";
      else
        throw refused(
          `The research question for ${research.id} cannot be answered (${after.state}${after.cancelled ? ", given up" : ""}).`,
        );
    }
    if (status === "in_progress") return { status, retiredAsks: 0 };
    // Exactly the Asks Cubby owed when the session read its basis; any newer
    // question stays the Worker's. A replay completes the same set.
    const seenAsks = new Set(token.a);
    const retired = (await owedAsks(tx, plan, field, recordId)).filter((hash) =>
      seenAsks.has(hash),
    );
    if (retired.length)
      await kernel.decide(
        tx,
        actor,
        retired.map((hash) => ({
          channel: "assignment" as const,
          kind: "set" as const,
          subject: kernel.askSubject(hash),
          field: kernel.ASK_OUTCOME_FIELD,
          value: "abandoned",
        })),
      );
    if (
      plan.entity === "product" &&
      field.key === "brandId" &&
      row.brandId === null &&
      typeof row.name === "string"
    ) {
      const queries = repositoryQueries(tx);
      const saved =
        status === "recorded"
          ? output
          : (
              await queries.execute<{ output: FieldResearchAnswer }>(sql`
          SELECT a.output FROM "Answer" a
          JOIN "Ask" k ON k."inputHash" = a."inputHash"
          WHERE k.id = ${askId}::uuid`)
            ).rows[0]?.output;
      const brand = saved?.proposal?.value;
      if (saved && typeof brand === "string") {
        const [held, [veto]] = await Promise.all([
          assignmentsInForce(tx, plan.entity, recordId, [field.key]),
          queries
            .select({ kind: decision.kind })
            .from(decision)
            .where(
              and(
                eq(decision.channel, "veto"),
                eq(decision.subject, recordSubject(plan.entity, recordId)),
                eq(
                  decision.slot,
                  field.key +
                    VETO_SEPARATOR +
                    (await kernel.hashCanonical(brand)),
                ),
              ),
            )
            .orderBy(desc(decision.at), desc(decision.id))
            .limit(1),
        ]);
        const verdict = decideField({
          apply: field.apply,
          fillOnly: field.fillOnly,
          current: null,
          currentUndecided: true,
          personHolds: held.has(field.key),
          vetoed: veto?.kind === "veto" ? [brand] : [],
          replaced: [],
          proposal: saved.proposal,
        });
        if (verdict.kind === "write") {
          const [peer] = await queries
            .select({ shortcode: product.shortcode })
            .from(product)
            .where(
              and(
                eq(product.name, row.name),
                eq(product.brandId, parseEntityId("vendor", brand)),
                notDeleted(product),
              ),
            )
            .limit(1);
          if (peer) {
            const {
              rows: [observed],
            } = await queries.execute<{ at: string }>(
              sql`SELECT clock_timestamp()::text AS at`,
            );
            if (!observed)
              throw new Error("Research could not read the database clock.");
            await reportResearchDuplicate(tx, actor, {
              record: research.id,
              candidate: peer.shortcode,
              note: "The researched brand would give these Products the same name and brand.",
              checkedAt: new Date(observed.at).toISOString(),
              run: research.run,
            });
          }
        }
      }
    }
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
    return { status, retiredAsks: retired.length };
  });
}

const claimState = z.object({
  state: z.string(),
  token: z.string().nullable(),
  executor: z.string().nullable(),
  cancelled: z.boolean(),
  answered: z.boolean(),
  live: z.boolean(),
  lapsed: z.boolean(),
});

/** The research Ask's claim: answered, held under a live lease, or lapsed. */
async function researchClaim(db: Database, askId: string) {
  const result = await repositoryQueries(db).execute<
    z.input<typeof claimState>
  >(sql`
    SELECT k.state, k."claimToken"::text AS token, k.executor,
      k."cancelledAt" IS NOT NULL AS cancelled,
      EXISTS (SELECT 1 FROM "Answer" a WHERE a."inputHash" = k."inputHash") AS answered,
      coalesce(k."claimDeadline" > clock_timestamp(), false) AS live,
      k."claimToken" IS NOT NULL AND NOT coalesce(k."claimDeadline" > clock_timestamp(), false) AS lapsed
    FROM "Ask" k WHERE k.id = ${askId}::uuid`);
  return claimState.parse(result.rows[0]);
}
