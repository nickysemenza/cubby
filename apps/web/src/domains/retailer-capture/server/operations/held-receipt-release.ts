import type { ReleaseHeldReceiptOut } from "@cubby/schemas/browser-companion";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";

import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { createAppError } from "~/server/errors/app-error";
import { purchase } from "~/server/generated/entity-table-definitions.gen";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { releaseHeldReceipt } from "../repo/held-receipts";
import { directCaptureMember } from "./session-member";

/**
 * Release one Browser Companion receipt the member's capture held for review.
 * Only the member does this, directly; a browser key never releases its own
 * hold. Not found when the observation is not the member's held receipt.
 */
export async function releaseMemberHeldReceipt(
  context: AuthenticatedOperationContext,
  observationId: string,
): Promise<ReleaseHeldReceiptOut> {
  const member = await directCaptureMember(context);
  const out = await releaseHeldReceipt(
    context.db,
    context.actorContext,
    member,
    observationId,
  );
  if (!out.released)
    throw createAppError(
      "HELD_RECEIPT_NOT_FOUND",
      "No held receipt of yours with that id.",
    );
  const [row] = out.purchaseId
    ? await repositoryQueries(context.db)
        .select({ shortcode: purchase.shortcode })
        .from(purchase)
        .where(eq(purchase.id, parseEntityId("purchase", out.purchaseId)))
    : [];
  return {
    released: true,
    purchaseShortcode: row
      ? parseShortcodeFor("purchase", row.shortcode)
      : null,
  };
}
