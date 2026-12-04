import { z } from "zod";

export const derivedRefreshReceipt = z.object({
  mode: z.literal("background"),
});
