/**
 * In-process single-flight with a short, bounded TTL cache, for idempotent
 * reads keyed by everything that shapes their answer (a page fetch's
 * normalized URL and options).
 *
 * - A fresh kept value answers at once, even for an already-aborted caller.
 * - Concurrent callers of one key share a single `load`.
 * - A caller's `signal` only abandons its own wait. The shared load is
 *   aborted once every waiter has left, and a later caller starts afresh.
 * - Rejections and values `cacheable` refuses are never kept.
 * - Kept values expire after `ttlMs`; the least recently used entry is
 *   evicted beyond `maxEntries`.
 *
 * State lives in one isolate, so each Worker isolate keeps its own copy.
 */
export type SingleFlightCache<T> = {
  run(
    key: string,
    load: (signal: AbortSignal) => Promise<T>,
    options?: { signal?: AbortSignal; cache?: boolean },
  ): Promise<T>;
  clear(): void;
};

type Flight<T> = {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
};

const abortReason = (signal: AbortSignal): unknown =>
  signal.reason ?? new DOMException("The wait was aborted", "AbortError");

export function createSingleFlightCache<T>(options: {
  ttlMs: number;
  maxEntries: number;
  cacheable: (value: T) => boolean;
  now?: () => number;
  /**
   * Optional per-request scope token (e.g. Cloudflare Worker execution context).
   * When present, in-flight promises are deduplicated only within the same
   * scope so one cancelled request never strands another request's wait or
   * shares I/O objects across request contexts; plain cached values remain
   * shared across scopes in the isolate.
   */
  flightScope?: () => object | undefined;
}): SingleFlightCache<T> {
  const now = options.now ?? Date.now;
  const fallbackFlights = new Map<string, Flight<T>>();
  const scopedFlights = new WeakMap<object, Map<string, Flight<T>>>();
  const flightsForCurrentScope = (): Map<string, Flight<T>> => {
    const scope = options.flightScope?.();
    if (!scope) return fallbackFlights;
    let map = scopedFlights.get(scope);
    if (!map) {
      map = new Map<string, Flight<T>>();
      scopedFlights.set(scope, map);
    }
    return map;
  };
  // Map order is insertion order: re-inserting on a hit keeps it an LRU.
  const entries = new Map<string, { value: T; expiresAt: number }>();

  const cached = (key: string): { value: T } | null => {
    const entry = entries.get(key);
    if (!entry) return null;
    entries.delete(key);
    if (entry.expiresAt <= now()) return null;
    entries.set(key, entry);
    return entry;
  };

  const keep = (key: string, value: T) => {
    entries.delete(key);
    entries.set(key, { value, expiresAt: now() + options.ttlMs });
    for (const oldest of entries.keys()) {
      if (entries.size <= options.maxEntries) break;
      entries.delete(oldest);
    }
  };

  const start = (
    flights: Map<string, Flight<T>>,
    key: string,
    load: (signal: AbortSignal) => Promise<T>,
    cache: boolean,
  ): Flight<T> => {
    const controller = new AbortController();
    const flight: Flight<T> = {
      controller,
      waiters: 0,
      promise: Promise.resolve()
        .then(() => load(controller.signal))
        .then(
          (value) => {
            if (flights.get(key) === flight) flights.delete(key);
            if (cache && !controller.signal.aborted && options.cacheable(value))
              keep(key, value);
            return value;
          },
          (error: unknown) => {
            if (flights.get(key) === flight) flights.delete(key);
            throw error;
          },
        ),
    };
    // SILENT: a flight every waiter abandoned may still reject; nobody awaits it.
    flight.promise.catch(() => undefined);
    flights.set(key, flight);
    return flight;
  };

  return {
    run(key, load, runOptions = {}) {
      const { signal, cache = true } = runOptions;
      const hit = cache ? cached(key) : null;
      if (hit) return Promise.resolve(hit.value);
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- relays the abort reason unchanged
      if (signal?.aborted) return Promise.reject(abortReason(signal));
      const flights = flightsForCurrentScope();
      const flight = flights.get(key) ?? start(flights, key, load, cache);
      flight.waiters += 1;
      if (!signal)
        return flight.promise.finally(() => {
          flight.waiters -= 1;
        });
      return new Promise<T>((resolve, reject) => {
        let waiting = true;
        const leave = () => {
          if (!waiting) return false;
          waiting = false;
          signal.removeEventListener("abort", onAbort);
          flight.waiters -= 1;
          return true;
        };
        const onAbort = () => {
          if (!leave()) return;
          if (flight.waiters === 0) {
            if (flights.get(key) === flight) flights.delete(key);
            flight.controller.abort(abortReason(signal));
          }
          // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- relays the abort reason unchanged
          reject(abortReason(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        void flight.promise.then(
          (value) => {
            if (leave()) resolve(value);
          },
          (error: unknown) => {
            // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- propagates the original rejection unchanged
            if (leave()) reject(error);
          },
        );
      });
    },
    clear() {
      entries.clear();
      fallbackFlights.clear();
    },
  };
}
