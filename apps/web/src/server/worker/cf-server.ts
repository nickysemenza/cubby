import * as Sentry from "@sentry/cloudflare";

import { registerMediaBlobStorage } from "~/server/generic/blob-storage/repo/media-bucket-storage";
import {
  registerWorkerSentryLogObserver,
  workerSentryOptions,
} from "~/server/observability/worker-sentry";
import { handleHttpRequest } from "~/server/worker/http";
import { handleQueueInvocation } from "~/server/worker/queue";
import { handleScheduledInvocation } from "~/server/worker/scheduled";

export { DurableObjectSql } from "~/server/durable-sql-entrypoint";

// These named exports are persistent Cloudflare resource identities.
export { AiResponseCacheDurableObject } from "~/server/ai/response-cache-durable-object";
export { WebFetchEgressDurableObject } from "~/server/generic/web-fetch/web-fetch-egress-durable-object";
export { ChatGptPlanDurableObject } from "~/server/ai/chatgpt/durable-object";
export { ExternalAccountDurableObject } from "~/server/worker/external-account-durable-object";
export { CalendarFeedDurableObject } from "~/domains/calendar/server/operations/durable-object";
export { DatabaseFreshnessDurableObject } from "~/server/db/freshness/database-freshness-durable-object";
export { ImageProcessingDurableObject } from "~/server/domains/image-processing/operations/durable-object";
export { PurchaseImportRunAgent } from "~/server/domains/purchase-import/operations/agent-host";
export { UsdaReleaseDurableObject } from "~/server/domains/usda-release/operations/durable-object";
export { CronGateDurableObject } from "~/server/machinery/cron-gate/durable-object";

registerMediaBlobStorage();
registerWorkerSentryLogObserver();

export default Sentry.withSentry(workerSentryOptions, {
  fetch: handleHttpRequest,
  queue: handleQueueInvocation,
  scheduled: handleScheduledInvocation,
});

export { AiGatewayEgressDurableObject } from "~/server/ai/gateway-egress-durable-object";
