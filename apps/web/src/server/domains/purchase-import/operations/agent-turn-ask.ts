import { runEntityId } from "@cubby/schemas/identifiers";
import { z } from "zod";

import type { Database } from "~/server/db/database";
import {
  hostedTurnCanPublish,
  PURCHASE_AGENT_TURN_FEATURE,
} from "~/server/domains/run/repo/run-work-retirement";
import { AskUnknownError, defineAsk, withAsk } from "~/server/kernel/api";
import { refusedBeforeSending } from "~/server/kernel/produce-ledger";
import { WorkDeferredError } from "~/server/kernel/work-errors";

const agentTurnResponse = z.object({
  status: z.number().int(),
  headers: z.record(z.string(), z.string()),
  body: z.string(),
});

/** The host supplies the producer while its durable Pi task is executing. */
export const agentTurnAsk = defineAsk({
  feature: PURCHASE_AGENT_TURN_FEATURE,
  producer: "model",
  hosted: true,
  canPublish: hostedTurnCanPublish,
  promptVersion: "1",
  input: z.object({
    runId: z.uuid(),
    generation: z.string(),
    request: z.json(),
  }),
  output: agentTurnResponse,
  // A retained turn pins one attempt, but Pi can move to paid on funding refusal.
  retryUsageFeature: () => "purchase_import_agent",
});

/** The error types Cubby's agent transport answers with before sending. */
const CUBBY_LOCAL_REFUSAL =
  /"(?:type|code)"\s*:\s*"(?:cubby_admission_refused|cubby_plan_budget_reached|cubby_credit_refused|cubby_transport_failed|subscription_unavailable)"/u;

/**
 * A failed model response reaches Pi as it arrived and is never an Answer:
 * the transport's produce ledger settles the Ask queued when it proves nothing
 * was sent or the provider definitely rejected it, and `unknown` otherwise.
 */
class ModelTurnResponseError extends Error {
  override name = "ModelTurnResponseError";
  constructor(readonly response: z.infer<typeof agentTurnResponse>) {
    super(`The model answered HTTP ${response.status}: ${response.body}`);
  }
}

/** The funding wait of a Run its funding limit paused, or null. */
async function fundingDeferral(
  db: Database,
  runId: string,
): Promise<WorkDeferredError | null> {
  const { pendingFundingResumeAt } =
    await import("~/server/domains/run/repo/execution-context");
  const { readRun } = await import("~/server/domains/run/repo/ai-work-state");
  const owner = await readRun(db, runEntityId.parse(runId));
  const until =
    owner?.status === "paused_auth" && owner.failureCode === "execution_limit"
      ? await pendingFundingResumeAt(db, runId)
      : null;
  return until
    ? new WorkDeferredError(
        "Model turn waits for funding",
        until,
        "ai_funding_window",
      )
    : null;
}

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
  const { runId, generation, request } = input;
  const kind = {
    ...agentTurnAsk,
    produce: async () => {
      // A lost dispatch claim stops the turn before any transport runs.
      await fence().catch((error: unknown) => {
        throw refusedBeforeSending(error);
      });
      const response = await send();
      const output = {
        status: response.status,
        headers: Object.fromEntries(
          [...response.headers].filter(([key]) => key !== "set-cookie"),
        ),
        body: await response.text(),
      };
      if (response.ok) return { output };
      const failure = new ModelTurnResponseError(output);
      const deferral =
        response.status === 403 || response.status === 429
          ? await fundingDeferral(db, runId)
          : null;
      // Cubby's own refusals answer before any transport; the transports
      // record what they sent, so the ledger proves which ones were unsent.
      // A funding refusal settles the Ask as a funding wait.
      if (CUBBY_LOCAL_REFUSAL.test(output.body))
        refusedBeforeSending(failure, deferral ?? failure);
      throw deferral ?? failure;
    },
  };
  try {
    const answer = await withAsk(
      db,
      kind,
      { runId, generation, request },
      {
        runId,
        pass: { name: "run.execute", key: runId },
        initialOutcome: input.recovery,
        waitForUnknown: true,
      },
    );
    return new Response(answer.body, {
      status: answer.status,
      headers: answer.headers,
    });
  } catch (failure) {
    // A provider replied. Keep its status and funding fallback even when the
    // send ledger cannot prove that the request incurred no charge.
    const error = failure instanceof AskUnknownError ? failure.cause : failure;
    if (error instanceof ModelTurnResponseError)
      return new Response(error.response.body, {
        status: error.response.status,
        headers: error.response.headers,
      });
    if (
      error instanceof WorkDeferredError &&
      error.reason === "ai_funding_window"
    )
      return Response.json(
        {
          error: { type: "cubby_admission_refused", message: error.message },
        },
        { status: 403 },
      );
    throw failure;
  }
}
