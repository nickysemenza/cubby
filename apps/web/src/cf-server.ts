import * as Sentry from "@sentry/cloudflare";

import { registerMediaBlobStorage } from "~/server/generic/blob-storage/repo/media-bucket-storage";
import { workerSentryOptions } from "~/server/observability/worker-sentry";
import { handleEmailInvocation } from "~/server/worker/email";
import { handleHttpRequest } from "~/server/worker/http";
import { handleQueueInvocation } from "~/server/worker/queue";
import { handleScheduledInvocation } from "~/server/worker/scheduled";

export { DurableObjectSql } from "./server/durable-sql-entrypoint";

// These named exports are persistent Cloudflare resource identities.
export { AiResponseCacheDurableObject } from "./server/ai/response-cache-durable-object";
export { ChatGptPlanDurableObject } from "./server/ai/chatgpt/durable-object";
export { ShopAccountDurableObject } from "./server/domains/shop/operations/durable-object";
export { CalendarFeedDurableObject } from "./server/domains/calendar/operations/durable-object";
export { DatabaseFreshnessDurableObject } from "./server/db/freshness/database-freshness-durable-object";
export { ImageProcessingDurableObject } from "./server/domains/image-processing/operations/durable-object";
export { PurchaseImportRunAgent } from "./server/domains/purchase-import/operations/agent-host";
export { UsdaReleaseDurableObject } from "./server/domains/usda-release/operations/durable-object";
export { HouseholdMachineryDurableObject } from "./server/machinery/household/durable-object";
export { ProviderGateDurableObject } from "./server/machinery/provider-gate/durable-object";
export { RunDurableObject } from "./server/machinery/run/durable-object";
export { CronGateDurableObject } from "./server/machinery/cron-gate/durable-object";

registerMediaBlobStorage();

export default Sentry.withSentry(workerSentryOptions, {
  fetch: handleHttpRequest,
  queue: handleQueueInvocation,
  scheduled: handleScheduledInvocation,
  email: handleEmailInvocation,
});

export { AiGatewayEgressDurableObject } from "./server/ai/gateway-egress-durable-object";
