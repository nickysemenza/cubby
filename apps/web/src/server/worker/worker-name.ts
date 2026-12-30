const CUBBY_WORKER_NAME = "cubby";

/** Name of the Cloudflare Worker handling the current invocation. */
export function resolveWorkerName(
  env?: Pick<Partial<Env>, "CUBBY_WORKER_NAME">,
): string {
  return env?.CUBBY_WORKER_NAME || CUBBY_WORKER_NAME;
}
