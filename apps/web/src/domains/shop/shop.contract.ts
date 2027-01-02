import {
  ledgerPartyShortcode,
  shortcodeSchema,
} from "@cubby/schemas/identifiers";
import { runStatus } from "@cubby/schemas/run-fields";
import { shopRateLimitSource } from "@cubby/schemas/shop-fields";
import {
  syncActivityBucket,
  syncActivityDay,
} from "@cubby/schemas/sync-activity";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";
import {
  sourcePauseReview,
  sourcePauseReviewRevision,
} from "~/contracts/source-pause-schemas";

const shopDevicePrompt = z.object({
  verificationUrl: z.url({ protocol: /^https$/u }),
  userCode: z.string(),
  expiresAt: z.number(),
  nextPollAt: z.number(),
});

const shopStatus = z.object({
  connected: z.boolean(),
  authMode: z.literal("device").nullable(),
  accountEmail: z.string().nullable(),
  issue: z.string().nullable(),
  retryAfterMs: z.number(),
  device: shopDevicePrompt.nullable(),
});
export type ShopStatus = z.infer<typeof shopStatus>;

const shopSyncWindowSummary = z.object({
  windowFrom: z.iso.datetime(),
  windowTo: z.iso.datetime(),
  completedAt: z.iso.datetime(),
});
export type ShopSyncWindowSummary = z.infer<typeof shopSyncWindowSummary>;

const shopBackfillStatus = z.object({
  run: shortcodeSchema("run"),
  scope: z.enum(["all", "dated"]),
  status: runStatus,
  failureCode: z.string().nullable(),
  issue: z.string().nullable(),
  startedAt: z.iso.datetime().nullable(),
  endedAt: z.iso.datetime().nullable(),
  waitingUntil: z.iso.datetime().nullable(),
  from: z.iso.date().nullable(),
  to: z.iso.date().nullable(),
  pagesFetched: z.int().nonnegative(),
  nativeOrders: z.int().nonnegative(),
  emailOrders: z.int().nonnegative(),
  standaloneShipments: z.int().nonnegative(),
  unresolvedOrders: z.int().nonnegative(),
  oldestPlacedAt: z.iso.datetime().nullable(),
  lastPageAt: z.iso.datetime().nullable(),
  upstream429Count: z.int().nonnegative(),
  localDeferralCount: z.int().nonnegative(),
  /** Pages landed per five minutes; empty until the Run records its first. */
  activity: z.array(syncActivityBucket),
});
export type ShopBackfillStatus = z.infer<typeof shopBackfillStatus>;

const shopSyncHealth = z.object({
  upstream429Count: z.int().nonnegative(),
  localDeferralCount: z.int().nonnegative(),
  /** When Shop last refused for rate limits (HTTP 429 or its `rate_limited` reply); null if never, or before it was recorded. */
  lastUpstream429At: z.iso.datetime().nullable(),
  /** Pages the routine (incremental) sync read per household day. */
  incrementalDays: z.array(syncActivityDay),
  latestIncremental: shopSyncWindowSummary.nullable(),
  latestBackfill: shopSyncWindowSummary.nullable(),
  backfill: shopBackfillStatus.nullable(),
});

const shopConnectionStatus = shopStatus.extend({
  syncHealth: shopSyncHealth.nullable(),
});
export type ShopConnectionStatus = z.infer<typeof shopConnectionStatus>;

const liveRead = {
  exposure: "capability",
  openWorld: true,
  cache: { tags: [] },
  output: z.union([
    z.object({ ok: z.literal(true), data: z.record(z.string(), z.json()) }),
    z.object({
      ok: z.literal(false),
      code: z.literal("shop_rate_limited"),
      source: shopRateLimitSource,
      retryAfterMs: z.int().nonnegative(),
    }),
  ]),
} as const;
const targetMemberInput = z
  .strictObject({ member: ledgerPartyShortcode.optional() })
  .optional();

const shopSourcePauseInput = z.strictObject({
  member: ledgerPartyShortcode.optional(),
});
export type ShopSourcePauseInput = z.infer<typeof shopSourcePauseInput>;

const shopSourcePauseChange = z.discriminatedUnion("intent", [
  shopSourcePauseInput.extend({
    intent: z.literal("pause"),
    revision: sourcePauseReviewRevision,
    reason: z.string().trim().min(1).max(280),
  }),
  shopSourcePauseInput.extend({
    intent: z.literal("resume"),
    revision: sourcePauseReviewRevision,
  }),
]);
export type ShopSourcePauseChange = z.infer<typeof shopSourcePauseChange>;

const shopSourcePauseStatus = sourcePauseReview.extend({
  connection: z.enum(["connected", "disconnected"]),
  paused: z.boolean(),
  pauseReason: z.string().nullable(),
});

const change = (note: string) =>
  mutation({ input: targetMemberInput, output: shopConnectionStatus, note });
export const shopContract = defineContract(
  "shop",
  {
    searchLiveOrders: query({
      ...liveRead,
      description:
        "Read a page of the calling member's live Shop orders and standalone shipments.",
      input: z.strictObject({
        query: z.string().max(200).optional(),
        filters: z
          .object({
            status: z.enum(["in_progress", "all"]).optional(),
            date: z
              .object({
                from: z.iso.date().optional(),
                to: z.iso.date().optional(),
              })
              .optional(),
          })
          .optional(),
        pageSize: z.int().min(1).max(10).default(5),
        cursor: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Pass Shop's opaque pagination cursor unchanged with the same query and filters.",
          ),
      }),
    }),
    getLiveOrder: query({
      ...liveRead,
      description:
        "Read one live Shop order or shipment by the external ID returned by search_live_orders for this member.",
      input: z.object({ id: z.string().min(1).max(128) }),
    }),
    orderPayload: query({
      exposure: "capability",
      description:
        "Read a materialized shopOrder's raw Shop payload plus its linked shipments, expenses, and variant-mapped products.",
      input: z.object({ id: shortcodeSchema("shopOrder") }),
      output: z.object({
        rawPayload: z.record(z.string(), z.json()),
        shipments: z.array(
          z.object({
            id: shortcodeSchema("shipment"),
            trackingNumber: z.string().nullable(),
          }),
        ),
        expenses: z.array(
          z.object({
            id: shortcodeSchema("expense"),
            name: z.string(),
            productId: shortcodeSchema("product").nullable(),
            productName: z.string().nullable(),
          }),
        ),
        conflictingVariantIds: z.array(z.string()),
        variantProducts: z.array(
          z.object({
            variantId: z.string(),
            productId: shortcodeSchema("product"),
            productName: z.string(),
          }),
        ),
      }),
      cache: { tags: [["shopOrder"], ["shipment"], ["expense"], ["product"]] },
    }),
    status: query({
      exposure: "capability",
      description:
        "Read a household member's Shop connection state and member-scoped sync health (member is optional and direct-session only; omitted defaults to the calling member): connected, account email, current issue, rate-limit retryAfterMs, rate-limit counters, latest incremental and dated backfill windows, and active/paused/completed backfill progress including oldest order seen.",
      input: targetMemberInput,
      output: shopConnectionStatus,
      cache: { profile: "live-status" },
    }),
    sourcePauseReview: query({
      exposure: "capability",
      description:
        "Review which scheduled scans Pause affects for this Shop account and get the revision required to pause or resume it.",
      input: shopSourcePauseInput,
      output: shopSourcePauseStatus,
      cache: { profile: "live-status", tags: [] },
    }),
    setSourcePause: mutation({
      exposure: "capability",
      description:
        "Pause or resume new scheduled Shop scans using a fresh source_pause_review revision. Existing scans and retry deadlines are preserved.",
      input: shopSourcePauseChange,
      output: shopSourcePauseStatus,
    }),
    syncNow: mutation({
      exposure: "capability",
      openWorld: true,
      description:
        "Start or join a shop_sync Run for incremental sync, full-history backfill (mode backfill without from), or dated historical backfill (mode backfill with from) for a connected member's Shop account (member is optional and direct-session only; omitted defaults to the calling member). Returns the Run shortcode.",
      command: {
        label: "Sync Shop now",
        confirmation: null,
        success: "Shop sync started",
        runIdsPath: "run",
      },
      input: z.object({
        mode: z.enum(["incremental", "backfill"]).default("incremental"),
        from: z.iso.date().optional(),
        member: ledgerPartyShortcode.optional(),
      }),
      output: z.object({ run: shortcodeSchema("run") }),
    }),
    linkPurchase: mutation({
      exposure: "capability",
      description:
        "Link a materialized ShopOrder to a live Purchase, or pass null to unlink it.",
      input: z.strictObject({
        id: shortcodeSchema("shopOrder"),
        purchaseId: shortcodeSchema("purchase").nullable(),
      }),
      output: z.object({
        id: shortcodeSchema("shopOrder"),
        linkedPurchaseId: shortcodeSchema("purchase").nullable(),
      }),
    }),
    clearRateLimit: change(
      "Settings shortcut to clear the member's Shop rate-limit gate; MCP uses maintenance.clearProviderGate",
    ),
    startDevice: mutation({
      input: z.undefined(),
      output: shopConnectionStatus,
      note: "Interactive Shop OAuth device login flow; caller's own account only",
    }),
    pollDevice: mutation({
      input: z.undefined(),
      output: shopConnectionStatus,
      note: "Interactive Shop OAuth device login flow; caller's own account only",
    }),
    disconnect: change("Member account disconnect; browser/native only"),
  },
  { exposure: "view", mcpToolGroup: "shop_read" },
);
