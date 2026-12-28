import { wardrobeCare } from "@cubby/schemas/wardrobe";
import { z } from "zod";

import { wardrobeCorrectionInverse } from "./wardrobe-correction";
import { wardrobeReminderInverse } from "./wardrobe-write-reminder";

export const wardrobeUndoPlan = z.object({
  memberId: z.uuid(),
  stockId: z.uuid(),
  productId: z.uuid(),
  productRevision: z.string(),
  versions: z.array(z.tuple([z.uuid(), z.string()])),
  care: wardrobeCare.nullable(),
  reminder: wardrobeReminderInverse.nullable(),
  correction: wardrobeCorrectionInverse.nullable(),
  exit: z
    .object({
      code: z.string(),
      revision: z.string(),
      amount: z.number(),
    })
    .nullable(),
  originalOwner: z.object({
    mode: z.enum(["inherit", "explicit"]),
    id: z.uuid().nullable(),
  }),
});
