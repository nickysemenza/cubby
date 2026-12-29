import type { ActorContext } from "@cubby/schemas/context";
import type {
  EditInventoryShelfInput,
  UndoInventoryShelfInput,
} from "@cubby/schemas/inventory-shelf";
import { and, eq } from "drizzle-orm";

import type { DrizzleTransaction } from "~/server/db";
import { inventoryShelfWriteReceipt } from "~/server/db/tables/inventory-shelf-write";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import { inventoryShelfHold } from "./inventory-shelf-write-state";

export const inventoryShelfReceiptKey = (
  actor: ActorContext,
  requestId: string,
) =>
  and(
    eq(inventoryShelfWriteReceipt.userId, actor.userId),
    eq(inventoryShelfWriteReceipt.requestId, requestId),
  );

export async function beginInventoryShelfRequest(
  tx: DrizzleTransaction,
  actor: ActorContext,
  input: EditInventoryShelfInput | UndoInventoryShelfInput,
) {
  const fingerprint = await sha256CanonicalJson(jsonSnapshot.parse(input));
  const [receipt] = await tx
    .select()
    .from(inventoryShelfWriteReceipt)
    .where(inventoryShelfReceiptKey(actor, input.requestId));
  if (receipt && receipt.fingerprint !== fingerprint)
    throw inventoryShelfHold(
      "That request ID was already used for a different inventory change.",
    );
  return { fingerprint, receipt };
}
