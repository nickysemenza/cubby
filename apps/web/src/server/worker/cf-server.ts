import * as Sentry from "@sentry/cloudflare";

import { registerMediaBlobStorage } from "~/server/generic/blob-storage/repo/media-bucket-storage";
import {
  registerWorkerSentryLogObserver,
  workerSentryOptions,
} from "~/server/observability/worker-sentry";
import { withStoreSecrets } from "~/server/store-secrets";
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
export { ImageProcessingDurableObject } from "~/domains/image-processing/server/operations/durable-object";
export { PurchaseImportRunAgent } from "~/domains/purchase-import/server/operations/agent-host";
export { PurchaseRunServices } from "~/domains/purchase-import/server/operations/run-service-entrypoint";
export { UsdaReleaseDurableObject } from "~/domains/usda-release/server/operations/durable-object";
export { CronGateDurableObject } from "~/server/machinery/cron-gate/durable-object";

registerMediaBlobStorage();
registerWorkerSentryLogObserver();

export default Sentry.withSentry(workerSentryOptions, {
  fetch: async (request, bindings, ctx) => {
    if (new URL(request.url).pathname === "/__internal/copy-secrets") {
      const { copyWorkerSecrets } =
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- a one-time route keeps its database code out of every isolate's entry.
        await import("~/server/worker/copy-secrets");
      return copyWorkerSecrets(request, bindings);
    }
    return handleHttpRequest(request, await withStoreSecrets(bindings), ctx);
  },
  queue: async (batch, env, ctx) =>
    handleQueueInvocation(batch, await withStoreSecrets(env), ctx),
  scheduled: async (controller, env) =>
    handleScheduledInvocation(controller, await withStoreSecrets(env)),
});

export { AiGatewayEgressDurableObject } from "~/server/ai/gateway-egress-durable-object";
