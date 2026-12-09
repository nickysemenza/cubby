import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { emailClassificationObservation } from "~/server/db/schema";
import { getDb } from "~/server/db/helpers/core";
import { publishEmailLinkDecision } from "~/server/domains/email/repo/email-link-write";
import { emailReviewsRead } from "~/server/domains/email/repo/email-decision-sql";
import { appendEmailReview } from "~/server/domains/email/repo/email-review-write";

type EmailLinkDecision = Omit<
  Parameters<typeof publishEmailLinkDecision>[1],
  "proposedBy"
> & {
  proposedBy?: Parameters<typeof publishEmailLinkDecision>[1]["proposedBy"];
};

/** Retained Email reviews of one recorded metadata kind. */
export async function listEmailReviewsByKind(db: Database, kind: string) {
  return getDb(db)
    .select()
    .from(emailReviewsRead)
    .where(
      sql`${emailReviewsRead.metadata} @> ${JSON.stringify({ kind })}::jsonb`,
    );
}

/** Seed a real shared Email link decision for integration-test setup. */
export async function seedEmailLinkDecision(
  db: Database,
  input: EmailLinkDecision,
) {
  const proposedBy = input.proposedBy ?? null;
  const authority =
    proposedBy === null || proposedBy === "member" ? "member" : "automatic";
  return publishEmailLinkDecision(db, { ...input, proposedBy }, authority);
}

/** A member's label on a retained prediction. */
export async function seedEmailClassificationFeedback(
  db: Database,
  input: {
    predictionId: string;
    classification: "related" | "unrelated" | "uncertain";
    reason: string | null;
    actorUserId: string | null;
    authority?: "member" | "automatic";
  },
) {
  const [prediction] = await getDb(db)
    .select()
    .from(emailClassificationObservation)
    .where(eq(emailClassificationObservation.id, input.predictionId))
    .limit(1);
  if (!prediction) throw new Error("Frozen Email prediction not found");
  const authority = input.authority ?? "member";
  return appendEmailReview(db, {
    family: "email_relevance",
    subjectId: prediction.id,
    emailId: prediction.emailId,
    originalId: null,
    checksum: prediction.checksum,
    classification: input.classification,
    operationId: `email-classification-review:${input.predictionId}:${randomUUID()}`,
    verdict:
      input.classification === "uncertain"
        ? "uncertain"
        : input.classification === prediction.classification
          ? "correct"
          : "wrong",
    correction: { present: true, value: input.classification },
    reason: input.reason,
    intent: "apply",
    authority,
    actorUserId: input.actorUserId,
    subject: {
      kind: "email_relevance",
      entity: "email",
      recordId: prediction.emailId,
      checksum: prediction.checksum,
      observationId: prediction.id,
    },
    metadata: {
      kind: "email_classification_review",
      predictionId: input.predictionId,
    },
  });
}

/** Seed a retained field Answer and the reconciler gap presented to a member. */
export async function seedFieldSuggestion(
  db: Database,
  projection: {
    entity: string;
    recordId: string;
    field: string;
    suggestedValue?: unknown;
    currentValue?: unknown;
    confidence?: number;
    model?: string;
    costMicros?: number;
    runId?: string | null;
    createdAt?: Date;
    kind?: string;
    status?: string;
    data?: unknown;
    runnerUpValue?: string | null;
    runnerUpConfidence?: number | null;
  },
  _served = true,
) {
  const { answer } = await import("~/server/db/tables/field-provenance");
  const { FIELD_SUGGESTION_FEATURE } =
    await import("~/server/ai/policy/features");
  const { resolveOrThrow } =
    await import("~/server/generic/shortcode/repo/shortcode-resolver");
  const { fieldReviewPlan } = await import("~/server/ai/fields/repo/plan");
  const plan = fieldReviewPlan(projection.entity, projection.field);
  const stored = async (value: string) =>
    plan?.field.reference
      ? await resolveOrThrow(db, plan.field.reference, value)
      : value;
  const proposal =
    projection.suggestedValue == null
      ? null
      : {
          value: Array.isArray(projection.suggestedValue)
            ? projection.suggestedValue
            : await stored(String(projection.suggestedValue)),
          label: null,
          confidence: projection.confidence ?? 0.8,
          runnerUp: projection.runnerUpValue
            ? {
                value: await stored(projection.runnerUpValue),
                label: null,
                confidence: projection.runnerUpConfidence ?? 0,
              }
            : null,
        };
  const subject = `${projection.entity}:${projection.recordId}`;
  // The field Answer a `fields` job would store (ADR 0036), written directly.
  const [row] = await getDb(db)
    .insert(answer)
    .values({
      inputHash: `synthetic:${randomUUID()}`,
      feature: FIELD_SUGGESTION_FEATURE.feature,
      producer: "model",
      promptVersion: "synthetic",
      output: { proposal, outcome: proposal ? "pick" : "none" },
      model: projection.model ?? "synthetic",
      costMicros: projection.costMicros,
      runId: projection.runId ?? null,
      field: projection.field,
      recordKey: subject,
    })
    .returning({ id: answer.inputHash, inputHash: answer.inputHash });
  if (!row) throw new Error("Synthetic Answer missing");
  const used = [{ kind: "answer", inputHash: row.inputHash }];
  const gaps =
    proposal && plan
      ? [
          {
            kind: "decision",
            input: "Review field",
            actor: "you",
            since: null,
            until: null,
            inputHash: row.inputHash,
            actions: [
              {
                channel: "assignment",
                kind: "set",
                subject,
                field: projection.field,
                value: proposal.value,
                label: "Use this value",
              },
            ],
          },
        ]
      : [];
  await getDb(db)
    .execute(sql`INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, inputs, gaps)
    VALUES ('fields', ${subject}, 1, 'synthetic', ${"needs_you"}, ${JSON.stringify(used)}::jsonb, ${JSON.stringify(gaps)}::jsonb)
    ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET inputs="ScopeState".inputs || excluded.inputs, gaps="ScopeState".gaps || excluded.gaps`);
  await getDb(db).execute(
    sql`DELETE FROM "ScopeDirty" WHERE "scopeKind"=${"fields"} AND "scopeKey"=${subject}`,
  );
  return {
    ...projection,
    id: row.id,
    fingerprint: row.id,
    family: "field" as const,
  };
}
