import { userId } from "@cubby/schemas/identifiers";

import { createAppError } from "~/server/errors/app-error";
// Static on purpose: importing auth lazily inside a Worker request left the
// purchase agent's MCP tool calls unanswered (#2536).
import { getAuth } from "~/server/http/auth";
import {
  type AuthenticatedRequestContext,
  createRequestContext,
} from "~/server/http/request-context";

/** The signed-in member behind a browser request, or null without a session. */
export async function sessionRequestContext(
  headers: Headers,
): Promise<AuthenticatedRequestContext | null> {
  const session = await getAuth().api.getSession({ headers });
  if (!session?.user.id) return null;
  return createRequestContext({
    headers,
    actor: {
      userId: userId.parse(session.user.id),
      sessionId: session.session.id,
      channel: "web",
    },
  });
}

export async function requireSessionContext(headers: Headers) {
  const context = await sessionRequestContext(headers);
  if (!context) throw createAppError("UNAUTHORIZED", "Actor context required");
  return context;
}
