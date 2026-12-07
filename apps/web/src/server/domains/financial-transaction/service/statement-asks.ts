import { z } from "zod";

import {
  modelAskFor,
  modelOutput,
  structuredModelInput,
  type ModelInput,
  type ModelOutput,
} from "~/server/ai/model-asks";
import {
  STATEMENT_TRANSACTION_KIND_FEATURE,
  STATEMENT_HISTORY_FEATURE,
  STATEMENT_COUNTERPARTY_FEATURE,
} from "~/server/ai/policy/features";
import type { AiDecisionFeature } from "~/server/ai/policy/features";

/** Freeze a choice prompt and its transport parameters before hashing the Ask. */
function choiceRequest(
  feature: AiDecisionFeature & {
    prompt: (subject: string) => { subject: string; rules: string };
    choices: readonly string[];
  },
  input: string,
): ModelInput {
  const prompt = feature.prompt(input);
  return {
    kind: "choice",
    model: feature.model,
    subject: prompt.subject,
    rules: prompt.rules,
    choices: [...feature.choices],
    allowNone: false,
  };
}
function choiceAnswer(
  output: unknown,
  choices: readonly string[],
): string | null {
  const envelope = modelOutput.safeParse(output);
  const result = z
    .object({
      selectedIndex: z.number().int().nonnegative().nullable(),
      confidence: z.string(),
    })
    .safeParse(envelope.success ? envelope.data.value : null);
  return result.success &&
    result.data.confidence === "high" &&
    result.data.selectedIndex !== null
    ? (choices[result.data.selectedIndex] ?? null)
    : null;
}

/** The immutable bank facts sent by the history Pass and read by its reconciler. */
function historyClassificationInput(
  row: {
    rawDescription: string | null;
    merchant: string | null;
    sourceCategory: string | null;
    statementDate: string;
    providerStatus: string | null;
    providerAmount: bigint;
  },
  accountKind: string,
  amountMinor = -row.providerAmount,
) {
  return structuredModelInput(
    STATEMENT_HISTORY_FEATURE,
    STATEMENT_HISTORY_FEATURE.request(
      JSON.stringify({
        descriptor: row.rawDescription,
        merchant: row.merchant,
        category: row.sourceCategory,
        date: row.statementDate,
        status: row.providerStatus,
        amount: Number(amountMinor) / 100,
        accountKind,
      }),
    ),
  );
}

/** The bank ledger's Asks; Purchase money reuses its choice transport. */
export const statementAsks = {
  historyAsk: modelAskFor(STATEMENT_HISTORY_FEATURE),
  historyInput: historyClassificationInput,
  historyAnswer: (output: ModelOutput) =>
    STATEMENT_HISTORY_FEATURE.schema.parse(output.value),
  statementKindAsk: modelAskFor(STATEMENT_TRANSACTION_KIND_FEATURE),
  counterpartyAsk: modelAskFor(STATEMENT_COUNTERPARTY_FEATURE),
  choiceRequest,
  choiceAnswer,
};
