import type { RunId } from "@cubby/schemas/identifiers";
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
  correctionHashOf,
  insertAnswer,
  readNewestAnswer,
} from "~/server/ai/repo/model-answer";
import type { Database } from "~/server/db/database";

export type { DirectAnswerOwner, DirectAnswerSpec };

const declaredFieldSchema = z.object({ field: z.string() });
const declaredRevisionSchema = z.object({ revision: z.json() });

/**
 * Direct replacement for `kernel/api.withAsk` (ADR 0036):
 * 1. Returns the newest `Answer` stored for `inputHash` while it is still usable.
 * 2. Otherwise runs `spec.produce` inside `runProduce(...)`.
 * 3. Persists the resulting `Answer` row directly in Postgres with zero `Ask`/`AskScope` rows,
 *    or returns the one a concurrent call stored first. A forced answer, or one asked because the
 *    stored answer is no longer usable, is appended and supersedes it.
 */
export async function withDirectAnswer<I, O>(
  db: Database,
  spec: DirectAnswerProduceSpec<I, O>,
  input: I,
  options?: {
    runId?: RunId | null;
    record?: { entity: string; id: string };
    field?: string | null;
    /** Ask again; the new answer supersedes the stored one. */
    force?: boolean;
    /** Whether a stored answer is still usable, beyond matching `spec.output`. */
    accepts?: (output: O) => boolean;
  },
): Promise<O> {
  const envelope = buildAnswerEnvelope(spec, input);
  const inputHash = await answerInputHashOf(envelope);
  const usable = (stored: { output: unknown } | undefined) => {
    const parsed = stored ? spec.output.safeParse(stored.output) : null;
    return parsed?.success && (options?.accepts?.(parsed.data) ?? true)
      ? { output: parsed.data }
      : null;
  };
  const existing = await readNewestAnswer(db, inputHash);
  const replay = options?.force ? null : usable(existing);
  if (replay) return replay.output;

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
  const row = {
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
  };
  // An answer that is asked again stays stored; the new one supersedes it.
  let superseded = existing;
  for (;;) {
    const saved = await insertAnswer(db, {
      ...row,
      inputHash: superseded
        ? correctionHashOf(superseded.inputHash)
        : inputHash,
    });
    if (saved) return parsedOutput;
    // A concurrent call won the insert. Every caller returns the stored output,
    // unless this caller cannot use it: then its own answer supersedes that one.
    superseded = await readNewestAnswer(db, inputHash);
    const winner = usable(superseded);
    if (winner) return winner.output;
  }
}
