import { shortcodeSchema } from "@cubby/schemas/identifiers";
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
  authMode: z.enum(["cimd", "device"]).nullable(),
  accountEmail: z.string().nullable(),
  issue: z.string().nullable(),
  retryAfterMs: z.number(),
  device: shopDevicePrompt.nullable(),
});
export type ShopStatus = z.infer<typeof shopStatus>;

const change = () => mutation({ input: z.undefined(), output: shopStatus });
export const shopContract = defineContract(
  "shop",
  {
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
  { exposure: "view" },
);
