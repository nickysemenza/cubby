import type { z } from "zod";

import type { Database } from "~/server/db/database";

/** Any JSON value a page cursor stores. */
export type PageJson = z.infer<ReturnType<typeof z.json>>;

/**
 * What a bounded background page needs from its runner (ADR 0036): a deadline,
 * cancellation, lease renewal and a fenced transaction. Both the direct queue
 * runner and the retiring kernel pass claim satisfy it.
 */
export type DirectPageClaim = {
  readonly deadline: Date;
  readonly signal: AbortSignal;
  /** Set when retries are exhausted; the page shrinks to one record. */
  readonly retryingExhausted?: boolean;
  renew(): Promise<boolean>;
  fence(tx: Database): Promise<void>;
  fenced<T>(work: (tx: Database) => Promise<T>): Promise<T>;
};

/** One page's outcome: the next cursor and its prepared publication. */
export type DirectPageResult = {
  cursor: PageJson | null;
  done: boolean;
  /** Omit to continue now; a date waits until then. */
  availableAt?: Date | null;
  /** Report skipped items while checkpointing the successful page. */
  itemError?: Error;
  /** Publish prepared output in the same fenced transaction as the cursor. */
  publish?(tx: Database): Promise<void>;
  /** Refund preparation bookkeeping when a transient publication failure retains the cursor. */
  onPublicationRetry?(error: unknown): Promise<void>;
};
