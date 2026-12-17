import { runEntityId } from "@cubby/schemas/identifiers";
import { z } from "zod";

import { readRun } from "~/domains/run/server/repo/ai-work-state";
import { pendingFundingResumeAt } from "~/domains/run/server/repo/execution-context";
import { PURCHASE_AGENT_TURN_FEATURE } from "~/domains/run/server/repo/run-work-retirement";
import { fundingResumeAt } from "~/server/ai/budget-window";
import { withDirectAnswer } from "~/server/ai/direct-answer";
import { gatewayProviderStop } from "~/server/ai/gateway-egress-client";
import {
  declaredRefusal,
  refusedBeforeSending,
} from "~/server/ai/produce-ledger";
import type { Database } from "~/server/db/database";
import { withInvocationDbReleased } from "~/server/db/request-scope";
import { WorkDeferredError } from "~/server/errors/work-errors";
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
  promptVersion: "1",
  input: z.object({
    runId: z.uuid(),
    generation: z.string(),
    request: z.json(),
  }),
  output: agentTurnResponse,
  policy: {},
  maxAttempts: 4,
};

/** The error types Cubby's agent transport answers with before sending. */
const CUBBY_LOCAL_REFUSAL =
  /"(?:type|code)"\s*:\s*"(?:cubby_admission_refused|cubby_plan_budget_reached|cubby_credit_refused|cubby_transport_failed|subscription_unavailable)"/u;

/** Pre-send funding refusal types emitted before any provider charge. */
const CUBBY_FUNDING_REFUSAL =
  /"(?:type|code)"\s*:\s*"(?:cubby_plan_budget_reached|cubby_credit_refused|subscription_unavailable)"/u;

const CREDIT_REFUSED_UNTIL = /refused until (\d{4}-\d{2}-\d{2}T[^;\s"]+)/u;

function creditRefusalUntil(body: string): Date | null {
  const match = CREDIT_REFUSED_UNTIL.exec(body);
  if (!match?.[1]) return null;
  const parsed = Date.parse(match[1]);
  return Number.isFinite(parsed) && parsed > Date.now()
    ? new Date(parsed)
    : null;
}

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
            ok: response.ok,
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
      const failure = new ModelTurnResponseError(output);
      const recorded = declaredRefusal();
      // Preserve a transport's declared capacity or rate-limit wait (cause and
      // time) so the Ask keeps its wait and the coordinator parks instead of
      // burning its retry ladder.
      if (
        recorded instanceof WorkDeferredError &&
        (recorded.reason === "provider_capacity" ||
          recorded.reason === "rate_limit")
      ) {
        throw recorded;
      }
      if (
        recorded instanceof WorkDeferredError &&
        recorded.reason === "ai_funding_window"
      ) {
        // Keep the transport's funding wait in the produce ledger while
        // returning the provider refusal response to the funding ladder.
        throw failure;
      }
      const providerStop = gatewayProviderStop(output.status, output.body);
      const runFunding =
        output.status === 400 ||
        output.status === 402 ||
        output.status === 403 ||
        output.status === 429
          ? await fundingDeferral(db, runId)
          : null;
      if (
        CUBBY_FUNDING_REFUSAL.test(output.body) ||
        providerStop?.kind === "funding" ||
        runFunding !== null
      ) {
        const until =
          runFunding?.until ??
          creditRefusalUntil(output.body) ??
          providerStop?.until ??
          fundingResumeAt();
        const fundingWait =
          runFunding ??
          new WorkDeferredError(
            "Model turn waits for funding",
            until,
            "ai_funding_window",
          );
        refusedBeforeSending(failure, fundingWait);
        throw failure;
      }
      // Cubby's own refusals answer before any transport; the transports
      // record what they sent, so the ledger proves which ones were unsent.
      if (CUBBY_LOCAL_REFUSAL.test(output.body) && !recorded)
        refusedBeforeSending(failure, failure);
      throw failure;
    },
  };
  try {
    const bytes =
      request &&
      typeof request === "object" &&
      "body" in request &&
      typeof request.body === "string"
        ? Buffer.byteLength(request.body)
        : 0;
    const answer = await withModelActivity(bytes, () =>
      withDirectAnswer(
        db,
        kind,
        { runId, generation, request },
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
  } catch (failure) {
    // A provider replied. Keep its status and funding fallback even when the
    // send ledger cannot prove that the request incurred no charge.
    if (failure instanceof ModelTurnResponseError)
      return new Response(failure.response.body, {
        status: failure.response.status,
        headers: failure.response.headers,
      });
    if (
      failure instanceof WorkDeferredError &&
      failure.reason === "ai_funding_window"
    )
      return Response.json(
        {
          error: { type: "cubby_admission_refused", message: failure.message },
        },
        { status: 403 },
      );
    throw failure;
  }
}
