import { AsyncLocalStorage } from "node:async_hooks";

/** The preceding batch items must settle before a prepared write publishes. */
export const orderedPublication = new AsyncLocalStorage<Promise<void>>();
