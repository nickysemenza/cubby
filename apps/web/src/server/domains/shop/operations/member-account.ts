import { getShopAccountNamespace } from "~/server/cf-env";
import { requireMemberControl } from "~/server/domains/run/repo/agent-capabilities";
import { createAppError } from "~/server/errors/app-error";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";

export async function memberShopAccount(context: AuthenticatedRequestContext) {
  requireMemberControl(context.actorContext);
  const party = await context.currentParty();
  if (!party)
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "Link this login to a household member in Settings first.",
    );
  const namespace = getShopAccountNamespace();
  if (!namespace) throw new Error("Shop storage is unavailable.");
  return namespace.getByName(party.id);
}
