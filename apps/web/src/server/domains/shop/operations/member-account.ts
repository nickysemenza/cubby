import { requireMemberControl } from "~/server/domains/run/repo/agent-capabilities";
import { createAppError } from "~/server/errors/app-error";
import { externalAccountStub } from "~/server/generic/external-account/client";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";

export async function memberShopAccount(context: AuthenticatedRequestContext) {
  requireMemberControl(context.actorContext);
  const party = await context.currentParty();
  if (!party)
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "Link this login to a household member in Settings first.",
    );
  const account = externalAccountStub("shop", party.id);
  if (!account) throw new Error("Shop storage is unavailable.");
  return account;
}
