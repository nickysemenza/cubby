import type { RunId } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { retainedAnswerRaw } from "~/server/ai/policy/answer-raw";
import { runProduce } from "~/server/ai/produce-ledger";
import {
  answerInputHashOf,
  answerRequestIdentityOf,
  buildAnswerEnvelope,
  type DirectAnswerOwner,
  type DirectAnswerProduceSpec,
  type DirectAnswerSpec,
  insertAnswer,
} from "~/server/ai/repo/model-answer";
import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { answer } from "~/server/db/tables/field-provenance";

export type { DirectAnswerOwner, DirectAnswerSpec };

const declaredFieldSchema = z.object({ field: z.string() });
const declaredRevisionSchema = z.object({ revision: z.json() });

/**
 * Direct replacement for `kernel/api.withAsk` (ADR 0036):
 * 1. Returns a cached `Answer` if `inputHash` is already stored.
 * 2. Otherwise runs `spec.produce` inside `runProduce(...)`.
 * 3. Persists the resulting `Answer` row directly in Postgres with zero `Ask`/`AskScope` rows,
 *    or returns the one a concurrent call stored first.
 */
export async function withDirectAnswer<I, O>(
  db: Database,
  spec: DirectAnswerProduceSpec<I, O>,
  input: I,
  options?: {
    runId?: RunId | null;
    record?: { entity: string; id: string };
    field?: string | null;
  },
): Promise<O> {
  const envelope = buildAnswerEnvelope(spec, input);
  const inputHash = await answerInputHashOf(envelope);
  const readStored = async () => {
    const [stored] = await repositoryQueries(db)
      .select({ output: answer.output })
      .from(answer)
      .where(eq(answer.inputHash, inputHash))
      .limit(1);
    return stored ? { output: spec.output.parse(stored.output) } : null;
  };
  const existing = await readStored();
  if (existing) return existing.output;

  const parsedInput = spec.input.parse(input);
  const outcome = await runProduce(() =>
    spec.produce(parsedInput, {
      runId: options?.runId ?? null,
      attributedRunId: options?.runId ?? null,
    }),
  );
  if (outcome.status === "failed") {
    throw outcome.error;
  }

  const parsedOutput = spec.output.parse(outcome.value.output);
  const recordKey = options?.record
    ? `${options.record.entity}:${options.record.id}`
    : null;
  const field =
    options?.field ??
    declaredFieldSchema.safeParse(envelope.input).data?.field ??
    null;
  const revision =
    declaredRevisionSchema.safeParse(envelope.input).data?.revision ?? null;

  // Re-resolve the query handle after `produce`: a long model send may have
  // released and closed the background pool via `withInvocationDbReleased`.
  const saved = await insertAnswer(db, {
    inputHash,
    feature: spec.feature,
    producer: spec.producer,
    promptVersion: spec.promptVersion,
    requestIdentity: answerRequestIdentityOf(envelope),
    outputRevision: envelope.outputRevision,
    recordKey,
    field,
    revision,
    output: z.json().parse(parsedOutput),
    model: outcome.value.model ?? spec.policy.model ?? null,
    tier: outcome.value.tier ?? spec.policy.tier ?? null,
    costMicros: outcome.costMicros,
    raw: retainedAnswerRaw(spec.feature, outcome.value.raw ?? null),
  });
  // A concurrent call can win the insert. Every caller returns the stored output.
  if (!saved) return (await readStored())?.output ?? parsedOutput;

  return parsedOutput;
}
