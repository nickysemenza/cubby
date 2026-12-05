import type { shopRateLimitSource } from "@cubby/schemas/shop-fields";
import type { z } from "zod";

export type ShopOrderSearch = {
  query?: string;
  filters?: {
    status?: "all" | "in_progress";
    date?: { from?: string; to?: string };
  };
  pagination?: { cursor?: string; limit?: number };
};
export type ShopPendingFetchHost = "pass" | "run";
export type ShopPendingFetchInput = {
  runId: string;
  generation: number;
  mode: "incremental" | "backfill";
  request: ShopOrderSearch;
  readyAt: number;
  host?: ShopPendingFetchHost;
};
export type ShopRecord = Record<string, z.JSONType>;
export type ShopOrders = ShopRecord & {
  orders?: ShopRecord[];
  shipments?: ShopRecord[];
};
export type ShopRead<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      code: "shop_rate_limited";
      source: z.infer<typeof shopRateLimitSource>;
      retryAfterMs: number;
      detail?: string;
    }
  | {
      ok: false;
      code: "upstream_response_rejected";
      detail?: string;
    };
