import type { UserId } from "@cubby/schemas/identifiers";
import { vi } from "vite-plus/test";

import type { DecisionPort } from "~/server/ai/decision-model";
import type { Database } from "~/server/db";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { createTestRequestContext } from "~/server/testing/request-context";

type DecisionCriteriaInput = Parameters<DecisionPort>[0];

export function pickDecisionPort(
  choose: (
    entries: readonly [string, string][],
    input: DecisionCriteriaInput,
  ) => string | Promise<string>,
  confidence = 0.99,
) {
  return vi.fn<DecisionPort>(async (input) => {
    const entries = Object.entries(input.questions.selection.criteria);
    const choice = await choose(entries, input);
    const remainder = (1 - confidence) / (entries.length - 1);
    return {
      answers: {
        selection: {
          type: "choice",
          choice,
          confidence,
          probabilities: Object.fromEntries(
            entries.map(([key]) => [
              key,
              key === choice ? confidence : remainder,
            ]),
          ),
        },
      },
    };
  });
}

export async function runTestOperation(
  db: Database,
  userId: UserId,
  operation: string,
  input: unknown,
) {
  const session = requireActor(
    createTestRequestContext(db, {
      auth: { userId },
    }),
  );
  const http = createOperationDispatch({
    authenticate: async () =>
      systemPrincipal(session, { channel: "cli", credential: "api-key" }),
  }).handleOperationRequest;
  const response = await http(
    new Request(`https://cubby.example/api/operations/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operation, input }),
    }),
  );
  return response.json();
}
