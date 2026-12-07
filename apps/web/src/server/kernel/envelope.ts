/**
 * The canonical input envelope of section 1: feature, producer, requested
 * tier or model policy, output-schema revision, producer parameters,
 * `promptVersion` and the declared input. `inputHash` is its SHA-256 over
 * canonical JSON, so a funding-route substitution keeps the hash and a
 * deliberate tier change does not.
 */
import { createHash } from "node:crypto";

import { z } from "zod";

import type { AskKind } from "./define";
import { canonicalJson, hashCanonical } from "./keys";
import { KernelContractError } from "./reads";

const outputRevisions = new WeakMap<AskKind, string>();

function outputRevision(kind: AskKind): string {
  if (kind.policy.outputRevision) return kind.policy.outputRevision;
  const cached = outputRevisions.get(kind);
  if (cached) return cached;
  let revision: string;
  try {
    revision = canonicalJson(z.toJSONSchema(kind.output));
  } catch (error) {
    throw new KernelContractError(
      `Ask ${kind.feature} has an output schema with no JSON Schema form; declare policy.outputRevision`,
      { cause: error },
    );
  }
  outputRevisions.set(kind, revision);
  return revision;
}

export type AskEnvelope = {
  feature: string;
  producer: string;
  tier: string | null;
  model: string | null;
  outputRevision: string;
  parameters: unknown;
  promptVersion: string;
  input: unknown;
};

/** The envelope of one declared input; the input is parsed first. */
export function askEnvelope(kind: AskKind, input: unknown): AskEnvelope {
  return {
    feature: kind.feature,
    producer: kind.producer,
    tier: kind.policy.tier ?? null,
    model: kind.policy.model ?? null,
    outputRevision: outputRevision(kind),
    parameters: kind.policy.parameters ?? null,
    promptVersion: kind.promptVersion,
    input: kind.input.parse(input),
  };
}

/** Synchronous identity for in-memory lookups; the hash is its digest. */
export const envelopeText = (envelope: AskEnvelope) => canonicalJson(envelope);
export const inputHashOf = (envelope: AskEnvelope) => hashCanonical(envelope);

const requestIdentities = new WeakMap<object, string>();

/**
 * The request an Answer serves regardless of producer policy: SHA-256 of
 * canonical `[feature, input]`. `Answer.requestIdentity` stores it so scope
 * history can match a retained Answer after its Ask is pruned.
 */
export function requestIdentityOf(
  envelope: Pick<AskEnvelope, "feature" | "input">,
): string {
  const cached = requestIdentities.get(envelope);
  if (cached) return cached;
  const identity = createHash("sha256")
    .update(canonicalJson([envelope.feature, envelope.input]))
    .digest("hex");
  requestIdentities.set(envelope, identity);
  return identity;
}

const storedEnvelope = z.looseObject({
  feature: z.string().optional(),
  input: z.unknown(),
  outputRevision: z.string().optional(),
});

const declaredField = z.object({ field: z.string() });
const declaredRevision = z.object({ revision: z.json() });

/**
 * The `Answer` columns that let readers use it without its Ask: scope history
 * matches `requestIdentity` and `outputRevision`, field provenance reads
 * `field`, and recipe flow history reads `revision`. A stored input with no
 * envelope shape keeps a null revision, which scope history never retains.
 */
export function answerRequestColumns(feature: string, storedInput: unknown) {
  const envelope = storedEnvelope.safeParse(storedInput);
  if (!envelope.success)
    return {
      requestIdentity: requestIdentityOf({ feature, input: storedInput }),
      outputRevision: null,
      field: null,
      revision: null,
    };
  const input = envelope.data.input;
  return {
    requestIdentity: requestIdentityOf({
      feature: envelope.data.feature ?? feature,
      input: envelope.data.input,
    }),
    outputRevision: envelope.data.outputRevision ?? null,
    field: declaredField.safeParse(input).data?.field ?? null,
    revision: declaredRevision.safeParse(input).data?.revision ?? null,
  };
}
