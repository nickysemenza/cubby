import { createHash } from "node:crypto";

import type { RunId } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { answer } from "~/server/db/tables/field-provenance";
import {
  canonicalJson,
  jsonSnapshot,
  sha256CanonicalJson,
} from "~/server/lib/canonical-json";

export type DirectAnswerOwner = {
  runId?: RunId | null;
  attributedRunId?: RunId | null;
};

type DirectAnswerProducer = typeof answer.$inferInsert.producer;

export type DirectAnswerSpec<I = unknown, O = unknown> = {
  feature: string;
  producer: DirectAnswerProducer;
  promptVersion: string;
  policy: {
    tier?: string | null;
    model?: string | null;
    outputRevision?: string;
    parameters?: unknown;
  };
  input: z.ZodType<I>;
  output: z.ZodType<O>;
};

export type DirectAnswerProduceSpec<
  I = unknown,
  O = unknown,
> = DirectAnswerSpec<I, O> & {
  produce: (
    input: I,
    owner: DirectAnswerOwner,
  ) => Promise<{
    output: O;
    model?: string | null;
    tier?: string | null;
    raw?: string | null;
  }>;
};

export type DirectAnswerEnvelope = {
  feature: string;
  producer: string;
  tier: string | null;
  model: string | null;
  outputRevision: string;
  parameters: z.output<typeof jsonSnapshot>;
  promptVersion: string;
  input: z.output<typeof jsonSnapshot>;
};

const outputRevisions = new WeakMap<object, string>();

function outputRevisionFor<I, O>(spec: DirectAnswerSpec<I, O>): string {
  if (spec.policy.outputRevision) return spec.policy.outputRevision;
  const cached = outputRevisions.get(spec);
  if (cached) return cached;
  const revision = canonicalJson(
    jsonSnapshot.parse(z.toJSONSchema(spec.output)),
  );
  outputRevisions.set(spec, revision);
  return revision;
}

/** Canonical envelope matching historical `Answer.inputHash` keys bit-for-bit. */
export function buildAnswerEnvelope<I, O>(
  spec: DirectAnswerSpec<I, O>,
  input: I,
): DirectAnswerEnvelope {
  return {
    feature: spec.feature,
    producer: spec.producer,
    tier: spec.policy.tier ?? null,
    model: spec.policy.model ?? null,
    outputRevision: outputRevisionFor(spec),
    parameters: jsonSnapshot.parse(spec.policy.parameters ?? null),
    promptVersion: spec.promptVersion,
    input: jsonSnapshot.parse(spec.input.parse(input)),
  };
}

export async function answerInputHashOf(
  envelope: DirectAnswerEnvelope,
): Promise<string> {
  return sha256CanonicalJson(envelope);
}

export function answerRequestIdentityOf(
  envelope: Pick<DirectAnswerEnvelope, "feature" | "input">,
): string {
  return createHash("sha256")
    .update(canonicalJson([envelope.feature, envelope.input]))
    .digest("hex");
}

/** Read metadata for a replay without requesting another producer call. */
export async function readModelAnswer<I, O>(
  db: Database,
  kind: DirectAnswerSpec<I, O>,
  input: I,
) {
  const envelope = buildAnswerEnvelope(kind, input);
  const inputHash = await answerInputHashOf(envelope);
  const [stored] = await repositoryQueries(db)
    .select()
    .from(answer)
    .where(eq(answer.inputHash, inputHash))
    .limit(1);
  return stored
    ? { ...stored, output: kind.output.parse(stored.output) }
    : null;
}

/**
 * Store one Answer. False when its input hash already has one, which stays.
 * Pass a transaction's database to publish the Answer with other writes.
 */
export async function insertAnswer(
  db: Database,
  row: typeof answer.$inferInsert,
): Promise<boolean> {
  const saved = await repositoryQueries(db)
    .insert(answer)
    .values(row)
    .onConflictDoNothing({ target: answer.inputHash })
    .returning({ inputHash: answer.inputHash });
  return saved.length > 0;
}
