import type { DurableObjectState } from "@cloudflare/workers-types";
import type { ChatGptAuthorization } from "@cubby/schemas/chatgpt";
import type { GatewayQuery } from "@cubby/shared/ai/gateway-request";

import { SqlDurableObject } from "~/server/durable-sql-object";

import {
  ChatGptInferenceRequests,
  type ChatGptInferenceOptions,
  type ChatGptPlanOutcome,
} from "./rpc";
import { ChatGptSession } from "./session";

export class ChatGptPlanDurableObject extends SqlDurableObject {
  private readonly session: ChatGptSession;
  private readonly requests: ChatGptInferenceRequests;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.session = new ChatGptSession({
      get: (key) => ctx.storage.get(key),
      put: (key, value) => ctx.storage.put(key, value),
      delete: (key) => ctx.storage.delete(key),
    });
    this.requests = new ChatGptInferenceRequests(
      (body, model, signal, deadlineAt) =>
        this.session.infer(body, model, signal, deadlineAt),
    );
  }

  async hasConnection() {
    return (await this.ctx.storage.get("connection")) !== undefined;
  }
  status() {
    return this.session.status();
  }
  dismissWelcome() {
    return this.session.dismissWelcome();
  }
  authorizationHost() {
    return this.session.authorizationHost();
  }
  // `connect` is reserved by the Durable Object stub's socket API.
  authorizePlan(input: ChatGptAuthorization) {
    return this.session.connect(input);
  }
  models() {
    return this.session.models();
  }
  disconnect() {
    return this.session.disconnect();
  }
  infer(body: GatewayQuery, model: string, options: ChatGptInferenceOptions) {
    return this.requests.infer(body, model, options);
  }
  async cancel(requestId: string) {
    this.requests.cancel(requestId);
  }
  noteOutcome(input: ChatGptPlanOutcome) {
    return this.session.noteOutcome(input);
  }
  availability(nowMs?: number) {
    return this.session.availability(nowMs);
  }
}
