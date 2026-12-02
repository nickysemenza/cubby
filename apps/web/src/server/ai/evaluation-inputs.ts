import { AsyncLocalStorage } from "node:async_hooks";

import { capturedFieldInput } from "@cubby/schemas/ai-evaluation";
import { sha256Hex } from "@cubby/shared/sha256";
import { z } from "zod";

import { canonicalJson } from "~/server/kernel/keys";
import { refusedBeforeSending } from "~/server/kernel/produce-ledger";
import { WorkEvidenceObsoleteError } from "~/server/kernel/work-errors";

import type { AiFeature } from "./policy/features";

export const preparedQuestion = z.object({
  feature: z.string(),
  promptVersion: z.string(),
  model: z.string(),
  operation: z.string(),
  policy: z.record(z.string(), z.json()).optional(),
  input: z.json(),
});
const capturedInput = capturedFieldInput;
export type CapturedInput = z.infer<typeof capturedInput>;
export type QueryEmbeddingReader = (query: string) => Promise<number[] | null>;
const scope = new AsyncLocalStorage<{
  prepareOnly: boolean;
  providerFree: boolean;
  /** Set when a provider-free preparation skipped an input it needed. */
  incomplete: boolean;
  queryEmbeddings: Set<string>;
  readQueryEmbedding?: QueryEmbeddingReader;
  inputs: CapturedInput[];
  questions: z.infer<typeof preparedQuestion>[];
  expected?: z.infer<typeof preparedQuestion>[];
}>();

/** Preparation uses the live roster/rendering path, but makes no transport or usage call. */
export const preparingAiInputs = () => scope.getStore()?.prepareOnly === true;

/**
 * True inside a provider-free preparation, which must not make any paid
 * provider call (a cold query embedding included). A caller that needs one
 * returns its no-provider fallback and records that the prepared inputs are
 * incomplete, so they are never treated as equal to a live answer's.
 */
export const preparingWithoutProviders = () =>
  scope.getStore()?.providerFree === true;
export const markPreparationIncomplete = () => {
  const current = scope.getStore();
  if (current?.providerFree) current.incomplete = true;
};

/** A field's scoped reader records the Answer revision before its vector is used. */
export async function readPreparationQueryEmbedding(
  query: string,
  fallback: () => Promise<number[] | null>,
): Promise<number[] | null> {
  const current = scope.getStore();
  current?.queryEmbeddings.add(query);
  return current?.readQueryEmbedding
    ? current.readQueryEmbedding(query)
    : fallback();
}
export async function captureAiInput(
  feature: Pick<AiFeature, "feature" | "promptVersion" | "model"> &
    Partial<Pick<AiFeature, "tier">> & {
      maxTokens?: number;
      effort?: string;
      schema?: z.ZodType;
    },
  operation: string,
  input: unknown,
) {
  const current = scope.getStore();
  if (!current) return;
  if (current.providerFree && current.incomplete && !current.prepareOnly)
    throw refusedBeforeSending(
      new WorkEvidenceObsoleteError(
        "The field's semantic search inputs are incomplete",
      ),
    );
  const question = preparedQuestion.parse({
    ...feature,
    operation,
    policy: {
      tier: feature.tier ?? null,
      maxTokens: feature.maxTokens ?? null,
      effort: feature.effort ?? null,
      outputRevision: feature.schema
        ? z.record(z.string(), z.json()).parse(z.toJSONSchema(feature.schema))
        : "decision-choice.v1",
    },
    input: z.json().parse(input),
  });
  if (current.expected) {
    const index = current.expected.findIndex(
      (expected) => canonicalJson(expected) === canonicalJson(question),
    );
    if (index < 0)
      throw refusedBeforeSending(
        new WorkEvidenceObsoleteError(
          "The prepared field question changed before send",
        ),
      );
    current.expected.splice(index, 1);
  }
  current.questions.push(question);
  current.inputs.push({
    feature: feature.feature,
    promptVersion: feature.promptVersion,
    model: feature.model,
    operation,
    fingerprint: await sha256Hex(JSON.stringify(z.json().parse(input))),
  });
}
export async function withAiInputs<T>(
  prepareOnly: boolean,
  work: () => Promise<T>,
  options: {
    providerFree?: boolean;
    captureToParent?: boolean;
    expected?: readonly z.infer<typeof preparedQuestion>[];
    readQueryEmbedding?: QueryEmbeddingReader;
  } = {},
) {
  const parent = scope.getStore();
  const store = {
    prepareOnly,
    providerFree: options.providerFree === true,
    incomplete: false,
    queryEmbeddings: new Set<string>(),
    readQueryEmbedding:
      options.readQueryEmbedding ?? parent?.readQueryEmbedding,
    inputs: new Array<CapturedInput>(),
    questions: new Array<z.infer<typeof preparedQuestion>>(),
    expected: options.expected ? [...options.expected] : undefined,
  };
  const result = await scope.run(store, work);
  if (parent && options.captureToParent !== false) {
    parent.inputs.push(...store.inputs);
    parent.incomplete ||= store.incomplete;
    for (const query of store.queryEmbeddings)
      parent.queryEmbeddings.add(query);
  }
  return {
    result,
    inputs: store.inputs,
    questions: store.questions,
    incomplete: store.incomplete,
    queryEmbeddings: [...store.queryEmbeddings],
  };
}
