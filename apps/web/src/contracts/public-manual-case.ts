import { productShortcode, runShortcode } from "@cubby/schemas/identifiers";
import { z } from "zod";

import { publicManualIdentity } from "~/lib/public-manual-pickup";

export const publicManualStatuses = ["pending", "candidate", "manual"] as const;

/** Member-only continuation. Never include runner credentials or lease material. */
export const publicManualCase = publicManualIdentity.extend({
  run: runShortcode,
  product: productShortcode,
  productName: z.string(),
  status: z.enum(publicManualStatuses),
  evidenceUrl: z.url({ protocol: /^https$/ }).nullable(),
  historical: z.boolean(),
  hasPdf: z.boolean(),
});
