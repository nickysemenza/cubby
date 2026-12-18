import { z } from "zod";

import type { GatewayQuery } from "~/server/ai/gateway-request";
import { externalOAuthMember } from "~/server/lib/external-oauth-member";

import { getChatGptPlanNamespace } from "../../cf-env";
import type { ChatGptPlanOutcome, ChatGptPlanRpc } from "./rpc";
import { chatGptInferenceDeadline, chatGptResponseLifetime } from "./rpc";

const inferenceBody = z.looseObject({ model: z.string().min(1) });

/** Keep the original object (and its rotating credentials) in place. A member
 * with a saved disconnect or reauthorization issue keeps that explicit state. */
export async function resolveChatGptPlan(
  namespace: Env["CHATGPT_PLAN"],
  ledgerPartyId?: string | null,
): Promise<ChatGptPlanRpc> {
  if (ledgerPartyId) {
    const member = namespace.getByName(ledgerPartyId);
    if (await member.hasConnection()) return member;
  }
  return namespace.getByName("household");
}

async function chatGptPlan() {
  const namespace = getChatGptPlanNamespace();
  return namespace
    ? resolveChatGptPlan(namespace, await externalOAuthMember())
    : undefined;
}

export interface ChatGptCallOptions {
  signal?: AbortSignal;
  requestTimeoutMs?: number;
  /**
   * Called once the connected plan is chosen, before inference starts, so a
   * failure without any response still belongs to the ChatGPT plan.
   */
  onSelected?: () => void;
  beforeSend?: () => Promise<void>;
}

export async function chatGptInference(
  body: GatewayQuery,
  options?: ChatGptCallOptions,
): Promise<Response | null> {
  const plan = await chatGptPlan();
  return plan ? connectedChatGptInference(plan, body, options) : null;
}

/**
 * Null when the plan is disconnected or needs reauthorization. Other failures throw:
 * generic callers preserve it. Explicit budgeted research may route a definitive
 * quota refusal through its admitted paid transport before consuming output.
 */
export async function connectedChatGptInference(
  plan: ChatGptPlanRpc,
  body: GatewayQuery,
  options: ChatGptCallOptions = {},
): Promise<Response | null> {
  const status = await plan.status();
  if (!status.connected || status.needsReauthorization) return null;
  await options.beforeSend?.();
  options.onSelected?.();
  try {
    return await inferChatGptPlan(plan, body, options);
  } catch (error) {
    // Refresh may discover removed permission or a rejected registration only
    // after selection. Advance the ladder once that state has been persisted.
    if ((await plan.status()).needsReauthorization) return null;
    throw error;
  }
}

export async function inferChatGptPlan(
  plan: ChatGptPlanRpc,
  body: GatewayQuery,
  options: { signal?: AbortSignal; requestTimeoutMs?: number } = {},
): Promise<Response> {
  options.signal?.throwIfAborted();
  const requestId = crypto.randomUUID();
  const timeoutMs = chatGptInferenceDeadline(options.requestTimeoutMs);
  const controller = new AbortController();
  const relayAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", relayAbort, { once: true });
  const timer = setTimeout(
    () =>
      controller.abort(new Error("ChatGPT inference exceeded its deadline")),
    timeoutMs,
  );
  let rejectAbort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- relays the abort reason unchanged
    rejectAbort = () => reject(controller.signal.reason);
  });
  const cancel = () => {
    rejectAbort();
    void plan.cancel(requestId).catch(() => {
      // SILENT: local cancellation already fails the caller; the owner's
      // bounded deadline also stops inference if this cancel RPC is lost.
    });
  };
  controller.signal.addEventListener("abort", cancel, { once: true });
  const finish = () => {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", relayAbort);
    controller.signal.removeEventListener("abort", cancel);
  };
  try {
    const pending = plan.infer(body, inferenceBody.parse(body).model, {
      requestId,
      timeoutMs,
    });
    // A remote admission that finishes after caller cancellation must not leave
    // its returned stream running after the caller has stopped waiting.
    void pending
      .then(async (response) => {
        if (controller.signal.aborted) await response.body?.cancel();
      })
      .catch(() => {
        // SILENT: Promise.race below preserves the admission failure, and a
        // late response belongs to an already cancelled caller.
      });
    const response = await Promise.race([pending, aborted]);
    return chatGptResponseLifetime(response, controller.signal, finish, () => {
      controller.abort(new Error("ChatGPT inference stream cancelled"));
    });
  } catch (error) {
    finish();
    throw error;
  }
}

/** The household plan's availability; null where this runtime has no plan storage. */
export async function chatGptPlanAvailability(nowMs: number) {
  const plan = await chatGptPlan();
  return plan ? plan.availability(nowMs) : null;
}

/** Feeds the plan's availability; a runtime without plan storage has none to feed. */
export async function noteChatGptPlanOutcome(outcome: ChatGptPlanOutcome) {
  await (await chatGptPlan())?.noteOutcome(outcome);
}

export async function requireChatGptPlan(
  ledgerPartyId?: string | null,
  authorize = false,
): Promise<ChatGptPlanRpc> {
  const namespace = getChatGptPlanNamespace();
  if (!namespace)
    throw new Error("ChatGPT plan storage is unavailable in this runtime");
  return authorize && ledgerPartyId
    ? namespace.getByName(ledgerPartyId)
    : resolveChatGptPlan(namespace, ledgerPartyId);
}
