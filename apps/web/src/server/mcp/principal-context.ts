import { AsyncLocalStorage } from "node:async_hooks";

import type { ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { Principal } from "~/server/http/authenticate";

const mcpPrincipalStorage = new AsyncLocalStorage<Principal>();

const principalShape = z.looseObject({
  channel: z.string(),
  context: z.looseObject({
    db: z.custom((value) => value !== undefined),
    actorContext: z.looseObject({
      userId: z.string().min(1),
    }),
  }),
});

export function isMcpPrincipal(value: unknown): value is Principal {
  return principalShape.safeParse(value).success;
}

/**
 * Bind the authenticated MCP principal for the duration of one request so
 * SDK extensions (`EventsExtension.check`, `TasksExtension` store methods,
 * `ResourceTemplate` handlers, and `completion/complete`) reach the request's
 * scoped Postgres `db` and actor identity without module-level globals.
 */
export function withMcpPrincipal<T>(principal: Principal, fn: () => T): T {
  return mcpPrincipalStorage.run(principal, fn);
}

/** Read the authenticated MCP principal from `extra` or the active request scope. */
function readMcpPrincipal(extra?: ServerContext): Principal | undefined {
  const fromExtra: unknown = extra?.http?.authInfo?.extra?.principal;
  if (isMcpPrincipal(fromExtra)) return fromExtra;
  return mcpPrincipalStorage.getStore();
}

/** Require a direct member principal (refuses unauthenticated and delegated run tokens). */
export function readDirectMemberPrincipal(
  extra?: ServerContext,
): Principal | undefined {
  const principal = readMcpPrincipal(extra);
  if (!principal || principal.delegation) return undefined;
  return principal;
}
