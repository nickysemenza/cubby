import { createLogger } from "@cubby/worker-tracing";
import { scrubErrorMessage } from "@cubby/worker-tracing/scrub-error-message";

import { getWebFetchEgressNamespace } from "~/server/cf-env";
import {
  WEB_FETCH_EGRESS_NAME,
  type WebFetchEgressRpc,
} from "~/server/generic/web-fetch/rpc";

const log = createLogger("web-fetch-egress");

type Remote<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<Awaited<R>>
    : never;
};

/** The egress object as an RPC caller sees it: every method is async. */
export type WebFetchEgressClient = Remote<WebFetchEgressRpc>;

/** The bound egress object, or null where the binding is absent (unit tests). */
export function webFetchEgress(): WebFetchEgressClient | null {
  const namespace = getWebFetchEgressNamespace();
  if (!namespace) return null;
  // SAFETY: the stub exposes exactly the WebFetchEgressRpc methods over RPC;
  // every argument and result is structured-cloneable plain data.
  return namespace.getByName(
    WEB_FETCH_EGRESS_NAME,
  ) as unknown as WebFetchEgressClient;
}

/**
 * Telemetry never decides a fetch: an unreachable egress object reads as no
 * cooldown and an open budget, and a lost attempt record is only logged.
 */
export async function egressCall<T>(
  label: string,
  call: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await call();
  } catch (error) {
    log.warn("web_fetch_egress_failed", {
      call: label,
      error: scrubErrorMessage(
        error instanceof Error ? error.message : String(error),
      ),
    });
    return fallback;
  }
}
