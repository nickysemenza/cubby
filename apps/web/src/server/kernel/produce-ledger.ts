import { AsyncLocalStorage } from "node:async_hooks";

import type { UnparsedError } from "~/lib/error-utils";

/**
 * What one producer call did on the wire (ADR 0029 section 8). The kernel
 * opens one ledger around every `produce`; the transport records whether a
 * request left or the provider definitely rejected it, its admission hooks
 * record a refusal that sent nothing, and usage accounting records each
 * call's charged cost.
 */
type Ledger = {
  transmitted: boolean;
  refusal: UnparsedError | undefined;
  rejection: UnparsedError | undefined;
  costs: Promise<number | null>[];
};

const ledgers = new AsyncLocalStorage<Ledger>();

/** A producer's transport calls share its one Ask claim, without a nested claim. */
export const insideProduce = (): boolean => ledgers.getStore() !== undefined;

/** A request left, or may have left, the transport. */
export function markTransmitted(): void {
  const ledger = ledgers.getStore();
  if (ledger) ledger.transmitted = true;
}

/**
 * Declare that a request was refused before the provider did paid work: a
 * pre-request admission hook refused it, or the provider answered with a
 * classified funding or configuration stop. `wait` is what the kernel settles
 * the Ask with; the error itself is returned unchanged for the caller to throw.
 */
export function refusedBeforeSending<E extends UnparsedError>(
  error: E,
  wait: UnparsedError = error,
): E {
  const ledger = ledgers.getStore();
  if (ledger) ledger.refusal = wait;
  return error;
}

/**
 * The provider answered with a client error that proves it produced no
 * billable completion: it refused the request as malformed, unauthorized,
 * unknown, too large or unprocessable before running the model.
 */
class ProviderRejectedError extends Error {
  override name = "ProviderRejectedError";
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`The provider rejected the request (HTTP ${status}): ${body}`);
  }
}

/**
 * Rejections of the request's own content (malformed, too large, an
 * unsupported or unreadable attachment such as a password-protected PDF).
 * The same input is rejected again, so retrying it spends nothing useful.
 */
const REJECTED_CONTENT = new Set([400, 413, 415, 422]);

/** A definite rejection that the same input would meet again. */
export const rejectsContent = (error: UnparsedError | null): boolean =>
  error instanceof ProviderRejectedError && REJECTED_CONTENT.has(error.status);

/** {@link rejectsContent} for a stored raw error's causes (`rawError`): the rejection's message. */
export const storedContentRejection = (
  causes: readonly { name?: string; status?: number; message?: string }[],
): string | null =>
  causes.find(
    (cause) =>
      cause.name === "ProviderRejectedError" &&
      cause.status !== undefined &&
      REJECTED_CONTENT.has(cause.status),
  )?.message ?? null;

/**
 * Client errors a provider returns before running the model. Any other 4xx
 * (a timeout, conflict, rate limit or a gateway's client-disconnect 499) can
 * follow an accepted request upstream.
 */
const REJECTED_BEFORE_RUNNING = new Set([
  400, 401, 403, 404, 405, 413, 415, 422,
]);

/**
 * Record a provider response the transport received. A status in
 * {@link REJECTED_BEFORE_RUNNING} is a definite rejection; every other
 * response may have been billed. A classified funding or configuration stop is declared with
 * {@link refusedBeforeSending} instead.
 */
export function recordProviderResponse(status: number, body: string): void {
  const ledger = ledgers.getStore();
  if (!ledger) return;
  if (REJECTED_BEFORE_RUNNING.has(status))
    ledger.rejection ??= new ProviderRejectedError(status, body);
  else ledger.transmitted = true;
}

/** The charged cost in dollars of one usage row the call wrote; null when unknown. */
export function recordProducedCost(cost: Promise<number | null>): void {
  ledgers.getStore()?.costs.push(cost.catch(() => null));
}

export type ProduceOutcome<T> =
  | { status: "produced"; value: T; costMicros: number | null }
  | {
      status: "failed";
      error: UnparsedError;
      /** The refusal that proves nothing was sent, or null. */
      unsent: UnparsedError | null;
      /** The provider rejection that proves no billable completion, or null. */
      rejected: UnparsedError | null;
    };

/**
 * Run one producer call under its ledger. Its cost is the sum of the charged
 * costs it recorded, unknown when it recorded none or any is unknown. When
 * no request may have done paid work during the whole call, a failure is
 * proven rejected when the provider definitely rejected a request, and
 * otherwise unsent when a refusal was declared.
 */
export async function runProduce<T>(
  work: () => Promise<T>,
): Promise<ProduceOutcome<T>> {
  const ledger: Ledger = {
    transmitted: false,
    refusal: undefined,
    rejection: undefined,
    costs: [],
  };
  try {
    const value = await ledgers.run(ledger, work);
    const costs = await Promise.all(ledger.costs);
    const known = costs.length > 0 && costs.every((cost) => cost !== null);
    return {
      status: "produced",
      value,
      costMicros: known
        ? Math.round(costs.reduce((sum, cost) => sum + cost!, 0) * 1_000_000)
        : null,
    };
  } catch (error) {
    const rejected = ledger.transmitted ? null : (ledger.rejection ?? null);
    return {
      status: "failed",
      error,
      rejected,
      unsent: ledger.transmitted || rejected ? null : (ledger.refusal ?? null),
    };
  }
}
