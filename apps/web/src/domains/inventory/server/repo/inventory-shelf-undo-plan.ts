import { inventoryShelfCare } from "@cubby/schemas/inventory-shelf";
import { z } from "zod";

import { inventoryShelfCorrectionInverse } from "./inventory-shelf-correction";
import { inventoryShelfReminderInverse } from "./inventory-shelf-write-reminder";

export const inventoryShelfUndoPlan = z.object({
  memberId: z.uuid(),
  stockId: z.uuid(),
  productId: z.uuid(),
  productRevision: z.string(),
  versions: z.array(z.tuple([z.uuid(), z.string()])),
  changeKind: z.enum(["tags", "notes", "reminder", "correction", "discard"]),
  noOp: z.literal(true).optional(),
  care: inventoryShelfCare.nullable(),
  reminders: z.array(inventoryShelfReminderInverse),
  correction: inventoryShelfCorrectionInverse.nullable(),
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
