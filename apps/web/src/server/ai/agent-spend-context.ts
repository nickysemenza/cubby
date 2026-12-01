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

export async function admitAgentPaidSend(
  db: Database,
  runId: RunId,
  request: GatewayFetchRequest,
  sessionActor?: ActorContext,
) {
  const [{ quoteAiChatRequestUsd }, { admitPaid }] = await Promise.all([
    import("~/server/ai/pricing"),
    import("~/server/ai/funding-wait"),
  ]);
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
  const quote =
    provider && typeof body.model === "string" && localTools
      ? await quoteAiChatRequestUsd({ provider, model: body.model })
      : null;
  const basis = await sha256Hex(JSON.stringify([provider, body]));
  return (
    await import("~/server/domains/run/repo/paid-send")
  ).reserveAgentPaidSend(
    db,
    runId,
    basis,
    quote,
    (tx) => admitPaid(tx, { runId }),
    sessionActor,
  );
}
