/** Records a Member session's research as the field's research Answer (ADR 0031). */
import type { ActorContext } from "@cubby/schemas/context";
import type { fieldResearchInput } from "@cubby/schemas/field-authority";
import { FIELDS_SCOPE, recordScopeKey } from "@cubby/schemas/kernel/capability";
import { askState } from "@cubby/schemas/kernel/machinery";
import { eq, sql } from "drizzle-orm";
import type { z } from "zod";

import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import { valueKey } from "~/server/ai/policy/field-rules";
import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { createAppError } from "~/server/errors/app-error";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  fieldsPlanOf,
  type EntityFieldsPlan,
  type FieldsRow,
} from "./repo/plan";
import {
  fieldResearchAsk,
  fieldResearchQuestion,
  type FieldResearchAnswer,
} from "./research";

const refused = (message: string) =>
  createAppError("FIELD_RESEARCH_REFUSED", message);

async function readRow(db: Database, plan: EntityFieldsPlan, id: string) {
  const [row] = await repositoryQueries(db)
    .select()
    .from(plan.table)
    .where(eq(plan.table.id, id))
    .limit(1);
  // SAFETY: a fields table's row by column property name.
  return (row as FieldsRow | undefined) ?? null;
}

type FieldResearch = z.output<typeof fieldResearchInput>;

export async function recordFieldResearch(
  db: Database,
  actor: ActorContext,
  research: FieldResearch,
): Promise<{ recorded: boolean; retiredAsks: number }> {
  if (!actor.oauthClientId || actor.runId)
    throw refused("Only a member's own MCP session records research.");
  const plan = fieldsPlanOf(research.entity);
  const field = plan?.fields.find(
    (candidate) =>
      candidate.key === research.field && candidate.mode === "fill",
  );
  if (!plan || !field)
    throw refused(
      `Cubby does not fill ${research.entity}.${research.field}; write it with entity.update and keep the sources in notes.`,
    );
  const recordId = await resolveLiveShortcode(db, research.id, plan.entity);
  if (!recordId) throw refused(`${research.id} was not found.`);
  const checked = entityCommandSchema.safeParse({
    action: "update",
    entity: plan.entity,
    id: research.id,
    data: { [field.key]: research.value },
  });
  if (!checked.success)
    throw refused(
      `${research.value} is not a value of ${plan.entity}.${field.key}: ${checked.error.message}`,
    );
  let stored = research.value;
  let label: string | null = null;
  if (field.reference) {
    const code = Array.isArray(research.value) ? null : research.value;
    const id = code
      ? await resolveLiveShortcode(db, code, field.reference)
      : null;
    if (!code || !id)
      throw refused(
        `${String(research.value)} is not a live ${field.reference}.`,
      );
    stored = id;
    label = code;
  }
  const row = await readRow(db, plan, recordId);
  if (!row) throw refused(`${research.id} was not found.`);
  const question = fieldResearchQuestion(plan.entity, recordId, field, row);
  const output: FieldResearchAnswer = {
    proposal: {
      value: stored,
      label,
      confidence: research.confidence,
      runnerUp: null,
    },
    outcome: "research",
    sources: research.sources,
  };
  const kernel = await import("~/server/kernel/api");
  const { productionKernel } = await import("~/server/kernel/kernel");
  const scope = {
    kind: FIELDS_SCOPE,
    key: recordScopeKey(plan.entity, recordId),
  };
  const askId = await kernel.queueAsk(db, fieldResearchAsk, question, {
    scopes: [scope],
    record: { entity: plan.entity, id: recordId },
  });
  const claim = await kernel.claimExternalAsk(db, fieldResearchAsk, {
    id: askId,
    executor: `member-session:${actor.oauthClientId}`,
    leaseMs: 60_000,
  });
  // Another session already answered this exact question.
  if (!claim) return { recorded: false, retiredAsks: 0 };
  const settled = await kernel.settleExternalAsk(
    db,
    (await productionKernel()).registry,
    fieldResearchAsk,
    claim,
    { output, model: research.model, costMicros: 0 },
    {
      validate: async (tx) => {
        const current = await readRow(tx, plan, recordId);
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
  const owed = await repositoryQueries(db).execute<{ inputHash: string }>(sql`
    SELECT DISTINCT k."inputHash" FROM "AskScope" s JOIN "Ask" k ON k.id = s."askId"
    WHERE s."scopeKind" = ${scope.kind} AND s."scopeKey" = ${scope.key}
      AND k.feature = ${FIELD_SUGGESTION_FEATURE.feature}
      AND k.input->${"input"}->>${"field"} = ${field.key}
      AND k."cancelledAt" IS NULL AND k.state IN (${sqlEnumConstant(askState, "queued")}, ${sqlEnumConstant(askState, "unknown")})`);
  if (owed.rows.length)
    await kernel.householdWrite(db, (tx) =>
      kernel.decide(
        tx,
        actor,
        owed.rows.map((ask) => ({
          channel: "assignment" as const,
          kind: "set" as const,
          subject: kernel.askSubject(ask.inputHash),
          field: kernel.ASK_OUTCOME_FIELD,
          value: "abandoned",
        })),
      ),
    );
  return { recorded: true, retiredAsks: owed.rows.length };
}
