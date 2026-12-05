import { shortcodeSchema } from "@cubby/schemas/identifiers";
import { shopRateLimitSource } from "@cubby/schemas/shop-fields";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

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
const change = () => mutation({ input: z.undefined(), output: shopStatus });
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
      input: z.undefined(),
      output: shopStatus,
      cache: { profile: "live-status" },
    }),
    syncNow: mutation({
      input: z.object({
        mode: z.enum(["incremental", "backfill"]).default("incremental"),
        from: z.iso.date().optional(),
      }),
      output: z.object({ run: shortcodeSchema("run") }),
    }),
    startDevice: change(),
    pollDevice: change(),
    disconnect: change(),
  },
  { exposure: "view", mcpToolGroup: "shop_read" },
);
