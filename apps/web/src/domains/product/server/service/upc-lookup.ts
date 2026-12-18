import { systemActor } from "@cubby/schemas/context";
import type { ActorContext } from "@cubby/schemas/context";

import {
  getCachedUpcRows,
  isFreshUpcRow,
  isUpcHit,
  PartialUpcBatchLookupError,
  recordUpcLookups,
  searchCachedUpcs,
  toUpcLookup,
  UpcBatchDeferredError,
  UpcLookupUnavailableError,
} from "~/domains/product/server/repo/upc-lookup-cache";
import type {
  SearchResponse,
  UPCLookupResponse,
} from "~/domains/product/upc.contract";
import { env } from "~/env";
import { aiCallOwner } from "~/server/ai/policy/call-owner";
import type { AiRunContext } from "~/server/ai/usage";
import type { DecideOfferComparability } from "~/server/clients/upc/price";
import type { ExternalLookupResult } from "~/server/clients/upc/types";
import { lookupUPCitemdb } from "~/server/clients/upc/upcitemdb";
import type { Database } from "~/server/db";
/**
 * UPC identity lookups served from Postgres `UpcLookupCache`, with upcitemdb
 * as the upstream fallback. Replaces the retired `upc-lookup` Worker.
 *
 * - `lookup`: cached hit, else (unless a fresh checked miss) one upstream call.
 * - `lookupBatch`: the provider function under `readCachedUpcLookups`; reuses
 *   cached hits, then asks upstream for the rest, stopping at the first
 *   transient failure so a rate limit is not hammered. A 429 defers the
 *   remainder (completed UPCs are kept); other failures reject the pass.
 * - `search`: substring search over cached identities (hand-entered and
 *   previously looked-up products).
 */
import { createLogger } from "~/server/observability/log";
import { TraceNames, withTrace } from "~/server/observability/tracing";

const log = createLogger("UPC Lookup");

/** Checked misses are retried after this long (negative-cache TTL). */
const MISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Maximum upstream calls per refresh pass. The free upcitemdb tier allows
 * ~100 lookups/day; larger backlogs resume on the next problem scan.
 */
const BATCH_UPSTREAM_LIMIT = 25;

export type UpcUpstream = (
  upc: string,
  decideComparability: DecideOfferComparability,
) => Promise<ExternalLookupResult>;

const isRateLimited = (error: Error) =>
  "status" in error && error.status === 429;

const toResponse = (
  upc: string,
  result: Extract<ExternalLookupResult, { status: "found" }>,
): UPCLookupResponse => ({
  upc,
  name: result.data.name,
  manufacturer: result.data.manufacturer,
  brand: result.data.brand,
  category: result.data.category,
  description: result.data.description,
  priceDollars: result.data.priceDollars,
  imageUrl: result.data.imageUrl,
  source: result.data.source,
  cached: false,
});

export class UpcLookupService {
  private actorContext: ActorContext = systemActor();
  private decisionUsage: AiRunContext | null = null;

  constructor(
    private readonly db: Database,
    /** Null disables upstream calls (offline dev and E2E): cache reads only. */
    private readonly upstream: UpcUpstream | null,
    private readonly readCacheRows: typeof getCachedUpcRows = getCachedUpcRows,
  ) {}

  /** Bind the authenticated request actor before exposing this request-scoped service. */
  bindActorContext(actor: ActorContext): this {
    this.actorContext = actor;
    this.decisionUsage = null;
    return this;
  }

  private async decideOffer(input: {
    itemTitle: string;
    offerTitle: string;
  }): Promise<"comparable" | "incomparable" | "unknown"> {
    this.decisionUsage ??= {
      db: this.db,
      ...aiCallOwner(this.actorContext),
      operation: "upc.lookup.offer-comparability",
    };
    // Every browser request constructs this service; load AI only for an
    // uncached offer comparison, outside the browser dispatch closure.
    const { decideUpcOfferComparability } =
      // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- AI loads only for an uncached offer comparison, outside the browser dispatch closure.
      await import("~/server/ai/semantic-decisions");
    return decideUpcOfferComparability({
      ...input,
      usage: this.decisionUsage,
    });
  }

  async lookup(upc: string): Promise<UPCLookupResponse | null> {
    return withTrace(TraceNames.api("upc-lookup", "lookup"), async () => {
      const [row] = await this.readCacheRows(this.db, [upc]);
      if (row && isUpcHit(row)) return toUpcLookup(row);
      const freshMiss =
        row?.status === "ready" &&
        Date.now() - row.fetchedAt.getTime() < MISS_TTL_MS;
      if (freshMiss || !this.upstream) return null;

      const result = await this.lookupUpstream(upc, this.upstream);
      if (result.status === "error") throw result.error;
      const checkedAt = new Date();
      if (result.status === "not_found") {
        await recordUpcLookups(this.db, [upc], new Map(), checkedAt);
        return null;
      }
      const hit = toResponse(upc, result);
      await recordUpcLookups(this.db, [upc], new Map([[upc, hit]]), checkedAt);
      return hit;
    });
  }

  private async lookupUpstream(upc: string, upstream: UpcUpstream) {
    // One UPC owns independent offer judgments; the outer UPC loop keeps
    // its upstream quota and stop-on-rate-limit boundary.
    const { settleDecisionWorkItems } =
      // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- AI loads only for an uncached offer comparison, outside the browser dispatch closure.
      await import("~/server/ai/decision-model");
    const [settled] = await settleDecisionWorkItems([upc], (code) =>
      upstream(code, (input) => this.decideOffer(input)),
    );
    if (!settled) throw new Error("UPC lookup omitted its result");
    if (settled.status === "rejected") throw settled.reason;
    return settled.value;
  }

  /**
   * Hits for the requested UPCs; UPCs with no data are absent. A provider
   * failure rejects the whole refresh. Reaching the per-pass budget or a
   * provider rate limit publishes only completed UPCs and leaves the rest for
   * the next pass.
   */
  async lookupBatch(upcs: string[]): Promise<Map<string, UPCLookupResponse>> {
    const result = new Map<string, UPCLookupResponse>();
    if (upcs.length === 0) return result;
    return withTrace(TraceNames.api("upc-lookup", "lookupBatch"), async () => {
      const unique = [...new Set(upcs)];
      const cachedRows = await this.readCacheRows(this.db, unique);
      const cachedByUpc = new Map(cachedRows.map((row) => [row.upc, row]));
      const checkedAt = new Date();
      for (const row of cachedRows) {
        if (isFreshUpcRow(row, checkedAt) && isUpcHit(row))
          result.set(row.upc, toUpcLookup(row));
      }
      const upstream = this.upstream;
      const pending = unique.filter((upc) => {
        const row = cachedByUpc.get(upc);
        return row == null || !isFreshUpcRow(row, checkedAt);
      });
      if (!upstream) {
        if (pending.length > 0) throw new UpcLookupUnavailableError();
        return result;
      }

      const attempted = pending.slice(0, BATCH_UPSTREAM_LIMIT);
      for (const [index, upc] of attempted.entries()) {
        const outcome = await this.lookupUpstream(upc, upstream);
        if (outcome.status === "found") {
          result.set(upc, toResponse(upc, outcome));
        } else if (outcome.status === "error") {
          // A rate limit (upcitemdb's burst `TOO_FAST` or daily quota) is a
          // budget stop, not an outage: persist what this pass already spent
          // quota on, or every rescan re-buys the same UPCs and trips it again.
          if (isRateLimited(outcome.error)) {
            log.warn(
              `Rate limited; deferring ${pending.length - index} UPCs: ${outcome.error.message}`,
            );
            throw new UpcBatchDeferredError(
              outcome.error,
              attempted.slice(0, index),
              result,
              pending.slice(index),
            );
          }
          throw new PartialUpcBatchLookupError(outcome.error, [
            upc,
            ...pending.slice(index + 1),
          ]);
        }
      }
      const deferredUpcs = pending.slice(attempted.length);
      if (deferredUpcs.length > 0) {
        log.warn(`Batch left ${deferredUpcs.length} UPCs unresolved`);
        throw new UpcBatchDeferredError(
          new Error("UPC provider batch limit reached"),
          attempted,
          result,
          deferredUpcs,
        );
      }
      return result;
    });
  }

  async search(query: string, limit = 20): Promise<SearchResponse> {
    const { rows, total } = await searchCachedUpcs(this.db, query, limit);
    return {
      products: rows.map((row) => {
        const { cached: _cached, ...product } = toUpcLookup(row);
        return product;
      }),
      total,
    };
  }
}

export type UpcLookupPort = Pick<UpcLookupService, "lookup" | "lookupBatch">;

export const createUpcLookupService = (db: Database): UpcLookupService =>
  new UpcLookupService(
    db,
    env.UPC_UPSTREAM_DISABLED === "true"
      ? null
      : (upc, decideComparability) =>
          lookupUPCitemdb(upc, {
            fetch,
            timeoutSignal: AbortSignal.timeout,
            decideOfferComparability: decideComparability,
          }),
  );
