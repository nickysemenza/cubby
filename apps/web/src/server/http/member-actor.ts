import type { ActorContext } from "@cubby/schemas/context";

export const memberSessionAgent = (client: string) =>
  `member-session:${client}`;

/** OAuth attributes a direct member request to the client. A delegated Run
 * or an in-process Pi must never inherit that client's member controls. */
export function isDirectMember(actor: ActorContext) {
  if (actor.runId || actor.generation || actor.channel === "system")
    return false;
  if (!actor.agentId) return true;
  return (
    actor.channel === "mcp" &&
    actor.agentId === memberSessionAgent(actor.oauthClientId ?? actor.userId)
  );
}
