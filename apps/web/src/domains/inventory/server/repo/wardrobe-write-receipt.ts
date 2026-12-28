import type { ActorContext } from "@cubby/schemas/context";
import type {
  EditWardrobeInput,
  UndoWardrobeInput,
} from "@cubby/schemas/wardrobe";
import { and, eq } from "drizzle-orm";

import type { DrizzleTransaction } from "~/server/db";
import { wardrobeWriteReceipt } from "~/server/db/tables/wardrobe-write";
import { jsonSnapshot, sha256CanonicalJson } from "~/server/lib/canonical-json";

import { wardrobeHold } from "./wardrobe-write-state";

export const wardrobeReceiptKey = (actor: ActorContext, requestId: string) =>
  and(
    eq(wardrobeWriteReceipt.userId, actor.userId),
    eq(wardrobeWriteReceipt.requestId, requestId),
  );

export async function beginWardrobeRequest(
  tx: DrizzleTransaction,
  actor: ActorContext,
  input: EditWardrobeInput | UndoWardrobeInput,
) {
  const fingerprint = await sha256CanonicalJson(jsonSnapshot.parse(input));
  const [receipt] = await tx
    .select()
    .from(wardrobeWriteReceipt)
    .where(wardrobeReceiptKey(actor, input.requestId));
  if (receipt && receipt.fingerprint !== fingerprint)
    throw wardrobeHold(
      "That request ID was already used for a different Wardrobe change.",
    );
  return { fingerprint, receipt };
}
