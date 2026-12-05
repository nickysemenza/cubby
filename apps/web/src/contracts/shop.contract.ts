import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

export const shopDevicePrompt = z.object({
  verificationUrl: z.url({ protocol: /^https$/u }),
  userCode: z.string(),
  expiresAt: z.number(),
  nextPollAt: z.number(),
});

export const shopStatus = z.object({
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
    startDevice: change(),
    pollDevice: change(),
    disconnect: change(),
  },
  { exposure: "view" },
);
