import type { LedgerPartyShortcode, UserId } from "@cubby/schemas/identifiers";
import {
  parseEntityId,
  parseShortcodeFor,
  userId as userIdSchema,
} from "@cubby/schemas/identifiers";
import { ledgerPartyKind } from "@cubby/schemas/ledger-party-fields";
import { and, eq } from "drizzle-orm";

import type { CurrentParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";

export type ResolvedTargetMemberParty = {
  party: CurrentParty;
  userId: UserId | null;
  isSelf: boolean;
};

export type ResolvedTargetMemberLogin = {
  party: CurrentParty;
  userId: UserId;
  isSelf: boolean;
};

export type TargetMemberContext = Pick<
  AuthenticatedRequestContext,
  "db" | "auth" | "actorContext" | "currentParty"
>;

/**
 * Whether the request comes from a direct signed-in human member session
 * (cookie or native bearer session), never an API key, OAuth/MCP connector,
 * Agent, Run or system task.
 */
export function isDirectMemberSession(
  context: Pick<TargetMemberContext, "auth" | "actorContext">,
): boolean {
  if (context.auth.sessionId === null) return false;
  const { runId, agentId, channel } = context.actorContext;
  if (runId || agentId || channel === "system" || channel === "mcp") {
    return false;
  }
  return true;
}

/**
 * Only a direct human member session (never an API key, OAuth/MCP connector,
 * Agent, Run or system task) may inspect or modify another household member's
 * settings.
 */
export function assertDirectMemberSession(
  context: Pick<TargetMemberContext, "auth" | "actorContext">,
) {
  requireMemberControl(context.actorContext);
  if (!isDirectMemberSession(context)) {
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "A household member must make this change directly.",
    );
  }
}

async function loadMemberPartyByShortcode(
  db: Database,
  shortcode: LedgerPartyShortcode,
): Promise<{ party: CurrentParty; userId: UserId | null } | null> {
  const [row] = await getDb(db)
    .select({
      id: ledgerParty.id,
      shortcode: ledgerParty.shortcode,
      name: ledgerParty.name,
      userId: ledgerParty.userId,
    })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.shortcode, shortcode),
        eq(ledgerParty.kind, ledgerPartyKind.enum.member),
        notDeleted(ledgerParty),
      ),
    )
    .limit(1);
  if (!row) return null;
  return {
    party: {
      id: parseEntityId("ledgerParty", row.id),
      shortcode: parseShortcodeFor("ledgerParty", row.shortcode),
      name: row.name,
    },
    userId: row.userId ? userIdSchema.parse(row.userId) : null,
  };
}

/**
 * Resolves the target household member party for settings reads and writes.
 * When `targetMember` is omitted (or names the signed-in member), returns the
 * caller's own party without extra queries. When it names another member in
 * the household, requires a direct linked household-member session.
 */
export async function resolveTargetMemberParty(
  context: TargetMemberContext,
  targetMember?: LedgerPartyShortcode | null,
): Promise<ResolvedTargetMemberParty> {
  const callerParty = await context.currentParty();
  if (!callerParty) {
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      "Link this login to a household member in Settings first.",
    );
  }
  if (!targetMember || targetMember === callerParty.shortcode) {
    return {
      party: callerParty,
      userId: context.actorContext.userId,
      isSelf: true,
    };
  }
  assertDirectMemberSession(context);
  const resolved = await loadMemberPartyByShortcode(context.db, targetMember);
  if (!resolved) {
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      `Household member ${targetMember} was not found.`,
    );
  }
  const isSelf = resolved.userId === context.actorContext.userId;
  return { ...resolved, isSelf };
}

/**
 * Resolves a target household member that must be linked to a Better Auth
 * login (for account, sessions, OAuth apps, API keys, CalDAV, Gmail and
 * Browser Companion settings).
 */
export async function resolveTargetMemberLogin(
  context: TargetMemberContext,
  targetMember?: LedgerPartyShortcode | null,
): Promise<ResolvedTargetMemberLogin> {
  const resolved = await resolveTargetMemberParty(context, targetMember);
  if (!resolved.userId) {
    throw createAppError(
      "HOUSEHOLD_MEMBER_REQUIRED",
      `${resolved.party.name} is not linked to a login yet. Link their login under Settings → Household.`,
    );
  }
  return {
    party: resolved.party,
    userId: resolved.userId,
    isSelf: resolved.isSelf,
  };
}
