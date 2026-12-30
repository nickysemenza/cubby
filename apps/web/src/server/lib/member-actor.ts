import type { ActorContext } from "@cubby/schemas/context";

const MEMBER_SESSION = "member-session:";

/** The agent id of a credential a member holds: a connected agent or an API key. */
export const memberSessionAgent = (credential: string) =>
  `${MEMBER_SESSION}${credential}`;

/**
 * Whether the member is acting: in the web or native app, through an agent
 * they connected, or with their own API key. All of these have the same
 * permissions. A delegated Run, a Cubby agent and the system never do.
 */
export function isDirectMember(actor: ActorContext) {
  if (actor.runId || actor.generation || actor.channel === "system")
    return false;
  if (!actor.agentId) return true;
  // A connected agent acts only as the client its token was issued to.
  return actor.oauthClientId
    ? actor.agentId === memberSessionAgent(actor.oauthClientId)
    : actor.agentId.startsWith(MEMBER_SESSION);
}
