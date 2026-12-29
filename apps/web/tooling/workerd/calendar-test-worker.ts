import { WorkerEntrypoint } from "cloudflare:workers";

import { importRunAgentIdentity } from "@cubby/schemas/import-run-agent";
import { fromPartial } from "@total-typescript/shoehorn";

import { CalendarFeedDurableObject } from "~/domains/calendar/server/operations/durable-object";

import type { RunServiceCall } from "~/domains/purchase-import/server/operations/run-service-rpc";

export { CalendarFeedDurableObject };

export class RunServiceWireTest extends WorkerEntrypoint<Env> {
  async call(
    ...[_turn, method, args, caller]: Parameters<RunServiceCall>
  ): ReturnType<RunServiceCall> {
    const held = await caller.holds();
    if (method === "mcpFetch") {
      const { body } = args[0] as { body: ArrayBuffer };
      return {
        ok: true,
        value: new Response(body, {
          status: 201,
          headers: { "x-held": String(held) },
        }),
      };
    }
    return { ok: true, value: { held, canceled: await caller.canceled() } };
  }
}

/**
 * The Worker pool exercises the production Durable Object class through its
 * normal HTTP entrypoint. Production routing has unrelated application
 * bindings, so this deliberately narrow entrypoint keeps calendar tests
 * hermetic while preserving the actual DO runtime and SQLite storage.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname === "/chatgpt/authorize") {
      try {
        const plan = env.CHATGPT_PLAN.getByName(new URL(request.url).hostname);
        return Response.json(await plan.authorizePlan(await request.json()));
      } catch (error) {
        return Response.json({ error: String(error) }, { status: 400 });
      }
    }
    if (new URL(request.url).pathname === "/dispatch-and-exit") {
      const runId = new URL(request.url).hostname;
      const stub = env.PURCHASE_IMPORT_RUN.getByName(
        importRunAgentIdentity(runId, "mail_import"),
      );
      await stub.dispatch(
        fromPartial({}),
        {
          mode: "run_actor",
          token: "dispatch",
          generation: "synthetic-generation",
          sendBefore: Date.now() + 60_000,
        },
        async () => ({ ok: true, value: "caller still alive" }),
      );
      return new Response(null, { status: 204 });
    }
    const object = env.CALENDAR_FEED.getByName(new URL(request.url).hostname);
    return await object.fetch(request);
  },
};

export { DatabaseFreshnessDurableObject } from "~/server/db/freshness/database-freshness-durable-object";
export { AiResponseCacheDurableObject } from "~/server/ai/response-cache-durable-object";
export { ChatGptPlanDurableObject } from "~/server/ai/chatgpt/durable-object";
export { ExternalAccountDurableObject } from "~/server/worker/external-account-durable-object";
export { UsdaReleaseDurableObject } from "~/domains/usda-release/server/operations/durable-object";

export { AiGatewayEgressDurableObject } from "~/server/ai/gateway-egress-durable-object";
export { PurchaseImportRunAgent } from "~/domains/purchase-import/server/operations/agent-host";
export { PurchaseRunServices } from "~/domains/purchase-import/server/operations/run-service-entrypoint";

export { DurableObjectSql } from "~/server/durable-sql-entrypoint";
export { ImageProcessingDurableObject } from "~/domains/image-processing/server/operations/durable-object";
export { CronGateDurableObject } from "~/server/machinery/cron-gate/durable-object";
export { WebFetchEgressDurableObject } from "~/server/generic/web-fetch/web-fetch-egress-durable-object";
