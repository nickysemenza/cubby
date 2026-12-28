import * as Sentry from "@sentry/cloudflare";
import { WorkerEntrypoint } from "cloudflare:workers";

import { workerSentryOptions } from "~/server/observability/worker-sentry";

import {
  executeRunServiceCall,
  prepareRepairServices,
} from "./run-service-executor";
import type { RunServiceRpc } from "./run-service-rpc";

/** The Worker entrypoint around {@link executeRunServiceCall}, reached over `ctx.exports`. */
class PurchaseRunServicesEntrypoint
  extends WorkerEntrypoint<Env>
  implements RunServiceRpc
{
  prepareRepair() {
    return prepareRepairServices();
  }

  call(...args: Parameters<RunServiceRpc["call"]>) {
    return executeRunServiceCall(this.env, this.ctx, ...args);
  }
}

export const PurchaseRunServices = Sentry.withSentry(
  (env: Env) => ({
    ...workerSentryOptions(env),
    initialScope: { tags: { service: "purchase-agent" } },
  }),
  PurchaseRunServicesEntrypoint,
);
