import { and, desc, eq, gt, ne } from "drizzle-orm";

import { accountContract } from "~/domains/account/account.contract";
import {
  assertDirectMember,
  resolveTargetMemberLogin,
} from "~/domains/ledger-party/server/repo/target-member";
import {
  hasGmailReadonlyScope,
  hasGoogleCalendarReadonlyScope,
} from "~/lib/google-auth";
import { account, apikey, session, user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { createAppError } from "~/server/errors/app-error";
import { getAuth } from "~/server/http/auth";
import { forgetDoorbellSessions } from "~/server/http/doorbell-session-cache";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

const HTTP_API_KEY_CONFIG_ID = "http-api";

export const accountHandlers = implementOperationDomain(accountContract, {
  memberSettings: async (context, input) => {
    const target = await resolveTargetMemberLogin(context, input?.member);
    const db = getDb(context.db);
    const [[authUser], authAccounts] = await Promise.all([
      db
        .select({
          id: user.id,
          name: user.name,
          email: user.email,
          image: user.image,
        })
        .from(user)
        .where(eq(user.id, target.userId))
        .limit(1),
      db
        .select({
          id: account.id,
          providerId: account.providerId,
          scope: account.scope,
          createdAt: account.createdAt,
        })
        .from(account)
        .where(eq(account.userId, target.userId)),
    ]);
    if (!authUser) {
      throw createAppError("CONSTRAINT_VIOLATION", "Member login not found.");
    }
    const hasPassword = authAccounts.some(
      (row) => row.providerId === "credential",
    );
    const googleRow = authAccounts.find((row) => row.providerId === "google");
    const scopes = (googleRow?.scope ?? "").split(/[,\s]+/u).filter(Boolean);
    return {
      profile: {
        userId: authUser.id,
        name: authUser.name,
        email: authUser.email,
        image: authUser.image,
        ledgerPartyShortcode: target.party.shortcode,
        ledgerPartyName: target.party.name,
        isSelf: target.isSelf,
      },
      hasPassword,
      google: googleRow
        ? {
            accountId: googleRow.id,
            createdAt: googleRow.createdAt,
            gmail: hasGmailReadonlyScope(scopes),
            calendar: hasGoogleCalendarReadonlyScope(scopes),
          }
        : null,
    };
  },

  updateProfileName: async (context, input) => {
    assertDirectMember(context.actorContext);
    const target = await resolveTargetMemberLogin(context, input.member);
    const [updated] = await getDb(context.db)
      .update(user)
      .set({ name: input.name, updatedAt: new Date() })
      .where(eq(user.id, target.userId))
      .returning({
        id: user.id,
        name: user.name,
        email: user.email,
        image: user.image,
      });
    if (!updated) {
      throw createAppError("CONSTRAINT_VIOLATION", "Member login not found.");
    }
    return {
      userId: updated.id,
      name: updated.name,
      email: updated.email,
      image: updated.image,
      ledgerPartyShortcode: target.party.shortcode,
      ledgerPartyName: target.party.name,
      isSelf: target.isSelf,
    };
  },

  listSessions: async (context, input) => {
    const target = await resolveTargetMemberLogin(context, input?.member);
    const now = new Date();
    const rows = await getDb(context.db)
      .select({
        id: session.id,
        ipAddress: session.ipAddress,
        userAgent: session.userAgent,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        expiresAt: session.expiresAt,
      })
      .from(session)
      .where(and(eq(session.userId, target.userId), gt(session.expiresAt, now)))
      .orderBy(desc(session.updatedAt));
    return rows.map((row) => ({
      ...row,
      isCurrent: target.isSelf && row.id === context.auth.sessionId,
    }));
  },

  revokeSession: async (context, input) => {
    assertDirectMember(context.actorContext);
    const target = await resolveTargetMemberLogin(context, input.member);
    const deleted = await getDb(context.db)
      .delete(session)
      .where(
        and(eq(session.id, input.sessionId), eq(session.userId, target.userId)),
      )
      .returning({ id: session.id });
    if (deleted.length === 0) return { revoked: false };
    await forgetDoorbellSessions({ sessionId: input.sessionId });
    return { revoked: true };
  },

  revokeOtherSessions: async (context, input) => {
    assertDirectMember(context.actorContext);
    const target = await resolveTargetMemberLogin(context, input?.member);
    // An API key or agent has no session to keep, so "other" would mean all.
    if (target.isSelf && !context.auth.sessionId)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This would sign you out everywhere. Revoke sessions one at a time instead.",
      );
    const predicate =
      target.isSelf && context.auth.sessionId
        ? and(
            eq(session.userId, target.userId),
            ne(session.id, context.auth.sessionId),
          )
        : eq(session.userId, target.userId);
    const deleted = await getDb(context.db)
      .delete(session)
      .where(predicate)
      .returning({ id: session.id });
    await Promise.all(
      deleted.map((row) => forgetDoorbellSessions({ sessionId: row.id })),
    );
    return { revokedCount: deleted.length };
  },

  listApiKeys: async (context, input) => {
    const target = await resolveTargetMemberLogin(context, input?.member);
    return getDb(context.db)
      .select({
        id: apikey.id,
        name: apikey.name,
        start: apikey.start,
        prefix: apikey.prefix,
        createdAt: apikey.createdAt,
        lastRequest: apikey.lastRequest,
        expiresAt: apikey.expiresAt,
      })
      .from(apikey)
      .where(
        and(
          eq(apikey.referenceId, target.userId),
          eq(apikey.configId, HTTP_API_KEY_CONFIG_ID),
        ),
      )
      .orderBy(desc(apikey.createdAt));
  },

  createApiKey: async (context, input) => {
    assertDirectMember(context.actorContext);
    const target = await resolveTargetMemberLogin(context, input.member);
    const created = await getAuth().api.createApiKey({
      body: {
        name: input.name,
        userId: target.userId,
        configId: HTTP_API_KEY_CONFIG_ID,
      },
    });
    return {
      id: created.id,
      name: created.name ?? null,
      start: created.start ?? null,
      prefix: created.prefix ?? null,
      createdAt: created.createdAt,
      lastRequest: created.lastRequest ?? null,
      expiresAt: created.expiresAt ?? null,
      key: created.key,
    };
  },

  deleteApiKey: async (context, input) => {
    assertDirectMember(context.actorContext);
    const target = await resolveTargetMemberLogin(context, input.member);
    const deleted = await getDb(context.db)
      .delete(apikey)
      .where(
        and(
          eq(apikey.id, input.keyId),
          eq(apikey.referenceId, target.userId),
          eq(apikey.configId, HTTP_API_KEY_CONFIG_ID),
        ),
      )
      .returning({ id: apikey.id });
    return { deleted: deleted.length > 0 };
  },
});
