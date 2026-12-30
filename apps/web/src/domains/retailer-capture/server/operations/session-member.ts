import { createAppError } from "~/server/errors/app-error";
import { isDirectMember } from "~/server/lib/member-actor";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import type { CaptureMember } from "../repo/grants";

type MemberContext = Pick<
  AuthenticatedOperationContext,
  "actorContext" | "currentParty"
>;

/** The signed-in member a Browser Companion read is scoped to. */
export async function readCaptureMember(
  context: MemberContext,
): Promise<CaptureMember> {
  const party = await context.currentParty();
  if (!party)
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "The Browser Companion belongs to a household member.",
    );
  return { userId: context.actorContext.userId, ledgerPartyId: party.id };
}

/**
 * The member making a Browser Companion write (`isDirectMember`): keys,
 * consent, handoffs and held receipts are never changed by a Run, a Cubby
 * agent or the system.
 */
export async function directCaptureMember(
  context: MemberContext,
): Promise<CaptureMember> {
  const actor = context.actorContext;
  if (!isDirectMember(actor))
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "A household member must make this change directly.",
    );
  return readCaptureMember(context);
}
