import { AsyncLocalStorage } from "node:async_hooks";

import type { ActorContext } from "@cubby/schemas/context";
import type { RunId } from "@cubby/schemas/identifiers";
import type { GatewayFetchRequest } from "@cubby/shared/ai/gateway-request";
import { sha256Hex } from "@cubby/shared/sha256";
import { z } from "zod";

import type { Database } from "~/server/db/database";

const caller = new AsyncLocalStorage<{ db: Database; actor: ActorContext }>();

export function withAgentSpendContext<T>(
  db: Database,
  actor: ActorContext,
  work: () => T,
) {
  return actor.agentId ? caller.run({ db, actor }, work) : work();
}

export async function checkAgentPaidSend(request: GatewayFetchRequest) {
  const current = caller.getStore();
  if (!current) return;
  const { boundTransaction } = await import("~/server/db/helpers/core");
  if (boundTransaction(current.db))
    throw new Error("A paid call must be quoted outside the database write.");
  const session = current.actor.agentId?.startsWith("member-session:");
  const runId = session
    ? await (
        await import("~/server/domains/run/repo/session-operation")
      ).sessionReceiptRun(current.db, current.actor)
    : current.actor.runId;
  if (!runId) throw new Error("A paid coordinator call requires its Run.");
  await admitAgentPaidSend(
    current.db,
    runId,
    request,
    session ? current.actor : undefined,
  );
}

export const hasAgentSpendContext = () => caller.getStore() !== undefined;

// The catalog prices standard inference. A faster service tier or a separately
// priced modality needs its own enforceable quote before a provider can see it.
const pricedChatOptions = z.looseObject({
  service_tier: z.enum(["default", "standard_only", "flex"]).nullish(),
  speed: z.literal("standard").nullish(),
  prompt_cache_retention: z.literal("in_memory").nullish(),
  modalities: z.tuple([z.literal("text")]).optional(),
  audio: z.never().optional(),
});

export async function admitAgentPaidSend(
  db: Database,
  runId: RunId,
  request: GatewayFetchRequest,
  sessionActor?: ActorContext,
  linkUsage?: (basis: string, logId: string) => Promise<void>,
) {
  const { quoteAiChatRequestUsd, quoteAiDecisionRequestUsd } =
    await import("~/server/ai/pricing");
  const body = await request.query();
  const endpoint = request.endpoint.split("?")[0];
  const provider =
    endpoint === "responses"
      ? "openai"
      : endpoint === "v1/messages"
        ? "anthropic"
        : null;
  const tools = z
    .array(
      z.looseObject({
        type: z.string().optional(),
        input_schema: z.unknown().optional(),
      }),
    )
    .safeParse(body.tools ?? []);
  const localTools =
    tools.success &&
    tools.data.every(
      (t) => t.type === "function" || (!t.type && t.input_schema),
    );
  // A single hosted search has at most one model round before and one after the tool.
  // Price both full contexts and the search fee. Other hosted tools have no verified ceiling.
  const singleSearch =
    provider === "anthropic"
      ? z
          .tuple([
            z.strictObject({
              type: z.literal("web_search_20250305"),
              name: z.literal("web_search"),
              max_uses: z.literal(1),
            }),
          ])
          .safeParse(body.tools).success
      : provider === "openai" &&
        body.max_tool_calls === 1 &&
        z
          .tuple([z.strictObject({ type: z.literal("web_search") })])
          .safeParse(body.tools).success;
  const modelQuote =
    provider &&
    typeof body.model === "string" &&
    pricedChatOptions.safeParse(body).success &&
    (localTools || singleSearch)
      ? await quoteAiChatRequestUsd({ provider, model: body.model })
      : null;
  const quote =
    modelQuote && singleSearch
      ? { ...modelQuote, maxCostUsd: modelQuote.maxCostUsd * 2 + 0.01 }
      : endpoint === "run/typesafe/jev" && !body.model && !body.tools
        ? await quoteAiDecisionRequestUsd({
            provider: "typesafe",
            model: "typesafe/jev",
            questionCount: Object.keys(
              z.record(z.string(), z.unknown()).parse(body.questions),
            ).length,
          })
        : modelQuote;
  const basis = await sha256Hex(JSON.stringify([endpoint, body]));
  const reservation = await (
    await import("~/server/domains/run/repo/paid-send")
  ).reserveAgentPaidSend(
    db,
    runId,
    basis,
    quote,
    (await import("./priced-cohort")).reservePricedCohort,
    sessionActor,
  );
  if (reservation)
    request.linkPaidUsage = async (logId) => {
      try {
        if (linkUsage) await linkUsage(reservation, logId);
        else
          await (
            await import("./priced-cohort")
          ).linkPricedResponse(db, reservation, runId, logId);
      } catch (error) {
        const { createLogger } = await import("@cubby/worker-tracing");
        createLogger("ai/budget").error(
          "Failed to correlate paid response; retained the reserved ceiling",
          { error },
        );
      }
    };
}
