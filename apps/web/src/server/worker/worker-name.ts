const CUBBY_WEB_WORKER_NAME = "cubby";
export const CUBBY_BACKGROUND_WORKER_NAME = "cubby-background";

/** Name of the Cloudflare Worker handling the current invocation. */
export function resolveWorkerName(
  env?: Pick<Partial<Env>, "CUBBY_WORKER_NAME">,
): string {
  return env?.CUBBY_WORKER_NAME || CUBBY_WEB_WORKER_NAME;
}

export function isBackgroundWorker(
  env?: Pick<Partial<Env>, "CUBBY_WORKER_NAME">,
): boolean {
  return resolveWorkerName(env) === CUBBY_BACKGROUND_WORKER_NAME;
}
