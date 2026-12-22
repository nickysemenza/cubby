import { runEntityId } from "@cubby/schemas/identifiers";
import { z } from "zod";

import { PURCHASE_AGENT_TURN_FEATURE } from "~/domains/run/server/repo/run-work-retirement";
import { withDirectAnswer } from "~/server/ai/direct-answer";
import { streamFailed } from "~/server/ai/gateway-request";
import {
  declaredRefusal,
  refusedBeforeSending,
} from "~/server/ai/produce-ledger";
import type { Database } from "~/server/db/database";
import { withInvocationDbReleased } from "~/server/db/request-scope";
import { WorkDeferredError } from "~/server/errors/work-errors";
import { sha256CanonicalJson } from "~/server/lib/canonical-json";
import {
  memoryCheckpoint,
  withModelActivity,
} from "~/server/observability/isolate-activity";

const agentTurnResponse = z.object({
  status: z.number().int(),
  headers: z.record(z.string(), z.string()),
  body: z.string(),
});

/** The host supplies the producer while its durable Pi task is executing. */
const agentTurnAsk = {
  type: "ask" as const,
  feature: PURCHASE_AGENT_TURN_FEATURE,
  label: PURCHASE_AGENT_TURN_FEATURE,
  producer: "model" as const,
  hosted: true,
  promptVersion: "2",
  input: z.object({
    runId: z.uuid(),
    generation: z.string(),
    requestHash: z.string().regex(/^[0-9a-f]{64}$/u),
  }),
  output: agentTurnResponse,
  policy: {},
  maxAttempts: 4,
};

/**
 * A failed model response reaches Pi as it arrived and is never an Answer:
 * `withDirectAnswer` rethrows `outcome.error`, so non-ok provider/refusal
 * responses return unstored to the coordinator's funding ladder while
 * declared capacity and rate-limit waits defer the turn.
 */
class ModelTurnResponseError extends Error {
  override name = "ModelTurnResponseError";
  constructor(readonly response: z.infer<typeof agentTurnResponse>) {
    super(`The model answered HTTP ${response.status}: ${response.body}`);
  }
}

/** The final refusal of paid admission, which Pi does not try again. */
export const turnRefused = (message: string) =>
  new ModelTurnResponseError({
    status: 403,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      error: { type: "cubby_admission_refused", message },
    }),
  });

/** One model turn through its Ask: the committed Answer, or the failed response unstored. */
export async function runAgentTurn(
  db: Database,
  input: {
    runId: string;
    generation: string;
    request: z.JSONType;
    recovery?: "unknown";
  },
  send: () => Promise<Response>,
  fence: () => Promise<void>,
): Promise<Response> {
  const { runId, generation } = input;
  const kind = {
    ...agentTurnAsk,
    produce: async () => {
      // A lost dispatch claim stops the turn before any transport runs.
      await fence().catch((error: unknown) => {
        throw refusedBeforeSending(error);
      });
      // The send and its streamed body can take minutes: hold no pool
      // across them. The Answer and its ledger reopen one afterward.
      let ok: boolean;
      let output: z.infer<typeof agentTurnResponse>;
      try {
        ({ ok, output } = await withInvocationDbReleased(async () => {
          memoryCheckpoint("model.send");
          const response = await send();
          memoryCheckpoint("model.headers", { status: response.status });
          const body = await response.text();
          memoryCheckpoint("model.buffered", {
            responseBytes: Buffer.byteLength(body),
          });
          return {
            ok: response.ok && !streamFailed(body),
            output: {
              status: response.status,
              headers: Object.fromEntries(
                [...response.headers].filter(([key]) => key !== "set-cookie"),
              ),
              body,
            },
          };
        }));
      } catch (error) {
        const recorded = declaredRefusal();
        if (recorded instanceof WorkDeferredError) throw recorded;
        throw error;
      }
      if (ok) return { output };
      const recorded = declaredRefusal();
      // Preserve a transport's declared capacity or rate-limit wait (cause and
      // time) so the coordinator parks instead of burning its retry ladder.
      if (
        recorded instanceof WorkDeferredError &&
        (recorded.reason === "provider_capacity" ||
          recorded.reason === "rate_limit")
      ) {
        throw recorded;
      }
      throw new ModelTurnResponseError(output);
    },
  };
  try {
    const bytes =
      input.request &&
      typeof input.request === "object" &&
      "body" in input.request &&
      typeof input.request.body === "string"
        ? Buffer.byteLength(input.request.body)
        : 0;
    // Hash before calling withDirectAnswer so buildAnswerEnvelope/jsonSnapshot
    // never clones or retains the multi-MB request body across the model fetch.
    const requestHash = await sha256CanonicalJson(input.request);
    const answer = await withModelActivity(bytes, () =>
      withDirectAnswer(
        db,
        kind,
        { runId, generation, requestHash },
        { runId: runEntityId.parse(runId) },
      ),
    );
    memoryCheckpoint("model.answer", {
      answerBytes: Buffer.byteLength(answer.body),
    });
    return new Response(answer.body, {
      status: answer.status,
      headers: answer.headers,
    });
  } catch (error) {
    const failure =
      error instanceof WorkDeferredError && error.reason === "ai_funding_window"
        ? turnRefused(error.message)
        : error;
    // A provider replied. Keep its status and funding fallback without storing
    // a failed response as a durable Answer.
    if (failure instanceof ModelTurnResponseError)
      return new Response(failure.response.body, {
        status: failure.response.status,
        headers: failure.response.headers,
      });
    throw failure;
  }
}
