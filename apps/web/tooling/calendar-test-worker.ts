import { CalendarFeedDurableObject } from "~/server/domains/calendar/operations/durable-object";

export { CalendarFeedDurableObject };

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
    const object = env.CALENDAR_FEED.getByName(new URL(request.url).hostname);
    return await object.fetch(request);
  },
};

export { DatabaseFreshnessDurableObject } from "~/server/db/freshness/database-freshness-durable-object";
export { AiResponseCacheDurableObject } from "~/server/ai/response-cache-durable-object";
export { ChatGptPlanDurableObject } from "~/server/ai/chatgpt/durable-object";
export { ShopAccountDurableObject } from "~/server/domains/shop/operations/durable-object";
export { UsdaReleaseDurableObject } from "~/server/domains/usda-release/operations/durable-object";

export { AiGatewayEgressDurableObject } from "~/server/ai/gateway-egress-durable-object";
export { PurchaseImportRunAgent } from "~/server/domains/purchase-import/operations/agent-host";

export { DurableObjectSql } from "~/server/durable-sql-entrypoint";
export { ImageProcessingDurableObject } from "~/server/domains/image-processing/operations/durable-object";
export { HouseholdMachineryDurableObject } from "~/server/machinery/household/durable-object";
export { ProviderGateDurableObject } from "~/server/machinery/provider-gate/durable-object";
export { RunDurableObject } from "~/server/machinery/run/durable-object";
