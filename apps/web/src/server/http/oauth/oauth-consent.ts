import type { UserId } from "@cubby/schemas/identifiers";
import type { ConnectedApp } from "@cubby/schemas/oauth";
import { and, count, desc, eq, isNull, lt, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import {
  oauthAccessToken,
  oauthClient,
  oauthConsent,
  oauthRefreshToken,
} from "~/server/db/auth.schema";
import { unwrapDb, withTransaction } from "~/server/db/helpers/core";
import { PURCHASE_AGENT_OAUTH_CLIENT_ID } from "~/server/lib/agent-delegation-token";

/**
 * OAuth clients the user has granted access to — the MCP connectors
 * (claude.ai, Claude Code, …) that authorized against this instance.
 *
 * `@daveyplate/better-auth-ui` has no view for these at the pinned version, so
 * this backs a custom "connected apps" page. It reads the oauth-provider
 * plugin's own tables directly rather than proxying its endpoints, because a
 * real revoke has to touch tokens the plugin's `delete-consent` leaves alone
 * (see {@link revokeConnectedApp}).
 */

/** Newest refresh token per (client, user) — see `ConnectedApp.lastActiveAt`. */
const lastActiveExpr = sql<Date | null>`(
  select max(${oauthRefreshToken.createdAt}) from ${oauthRefreshToken}
  where ${oauthRefreshToken.clientId} = ${oauthConsent.clientId}
    and ${oauthRefreshToken.userId} = ${oauthConsent.userId}
)`.mapWith(oauthRefreshToken.createdAt);

/** The standing permission removed by Disconnect, including access-only grants. */
export async function hasConnectedAppGrant(
  db: Database,
  userId: UserId,
  clientId: string,
): Promise<boolean> {
  const [grant] = await unwrapDb(db)
    .select({ id: oauthConsent.id })
    .from(oauthConsent)
    .innerJoin(oauthClient, eq(oauthClient.clientId, oauthConsent.clientId))
    .where(
      and(
        eq(oauthConsent.clientId, clientId),
        eq(oauthConsent.userId, userId),
        sql`${oauthClient.disabled} is not true`,
      ),
    )
    .limit(1);
  return grant !== undefined;
}

export async function listConnectedApps(
  db: Database,
  userId: UserId,
): Promise<ConnectedApp[]> {
  const rows = await unwrapDb(db)
    .select({
      consentId: oauthConsent.id,
      clientId: oauthConsent.clientId,
      name: oauthClient.name,
      uri: oauthClient.uri,
      scopes: oauthConsent.scopes,
      grantedAt: oauthConsent.createdAt,
      activeTokens: sql<number>`(
        select count(*)::int from ${oauthRefreshToken}
        where ${oauthRefreshToken.clientId} = ${oauthConsent.clientId}
          and ${oauthRefreshToken.userId} = ${oauthConsent.userId}
          and ${oauthRefreshToken.revoked} is null
          and (${oauthRefreshToken.clientId} = ${PURCHASE_AGENT_OAUTH_CLIENT_ID} or ${oauthRefreshToken.expiresAt} is null or ${oauthRefreshToken.expiresAt} > now())
      )`,
      lastActiveAt: lastActiveExpr,
    })
    .from(oauthConsent)
    .leftJoin(oauthClient, eq(oauthClient.clientId, oauthConsent.clientId))
    .where(eq(oauthConsent.userId, userId))
    // Most recently active first: with several attempts from the same client,
    // the live one is the top row and the stale duplicates sink.
    .orderBy(
      sql`${lastActiveExpr} desc nulls last`,
      desc(oauthConsent.createdAt),
    );

  return rows.map((row) => ({
    ...row,
    scopes: row.scopes ?? [],
  }));
}

/**
 * Actually revoke an app's access.
 *
 * The plugin's own `/oauth2/delete-consent` deletes only the consent row, which
 * would leave the client's refresh token live — it could keep minting access
 * tokens indefinitely and the "revoke" button would be a lie. So this drops
 * the member's consent rows for the client and kills every credential in one
 * transaction.
 *
 * Dynamically-registered clients (every MCP connector — they self-register via
 * RFC 7591 and have no owner) are deleted outright once nobody consents to
 * them; a re-connect simply registers a fresh one. Clients with an owner are
 * left in place, since those were created deliberately.
 */
export async function revokeConnectedApp(
  db: Database,
  userId: UserId,
  consentId: string,
): Promise<{ revoked: boolean }> {
  return withTransaction(db, async (tx) => {
    const [consent] = await tx
      .select({ clientId: oauthConsent.clientId })
      .from(oauthConsent)
      .innerJoin(oauthClient, eq(oauthClient.clientId, oauthConsent.clientId))
      .where(
        and(eq(oauthConsent.id, consentId), eq(oauthConsent.userId, userId)),
      )
      .limit(1)
      // One lock covers revokes selected through different consent rows.
      .for("update", { of: oauthClient });

    // Not found, or not this user's — same answer either way, so a guessed id
    // can't distinguish the two.
    if (!consent) return { revoked: false };

    const { clientId } = consent;
    const [removed] = await tx
      .delete(oauthConsent)
      .where(
        and(
          eq(oauthConsent.clientId, clientId),
          eq(oauthConsent.userId, userId),
          // A simultaneous Disconnect may have removed the selected consent
          // while this transaction waited for the client lock.
          sql`exists (select 1 from ${oauthConsent} where ${oauthConsent.id} = ${consentId})`,
        ),
      )
      .returning({ id: oauthConsent.id });
    if (!removed) return { revoked: false };

    // Delete the credentials outright rather than stamping `revoked`. Both stop
    // the client dead (a token that isn't in the table fails lookup), but a
    // surviving row would block the client cleanup below: oauth_refresh_token
    // and oauth_access_token carry plain no-action FKs to oauth_client.clientId,
    // so deleting a client that still has token rows raises a constraint
    // violation and rolls back the whole revoke.
    await tx
      .delete(oauthAccessToken)
      .where(
        and(
          eq(oauthAccessToken.clientId, clientId),
          eq(oauthAccessToken.userId, userId),
        ),
      );
    await tx
      .delete(oauthRefreshToken)
      .where(
        and(
          eq(oauthRefreshToken.clientId, clientId),
          eq(oauthRefreshToken.userId, userId),
        ),
      );
    // Only drop the client once nothing at all references it — another user's
    // consent or leftover tokens would both make the delete fail. Anything left
    // behind is picked up later by pruneOrphanedOAuthClients.
    await tx
      .delete(oauthClient)
      .where(and(eq(oauthClient.clientId, clientId), orphanedClient));

    return { revoked: true };
  });
}

/**
 * Delete self-registered OAuth clients that nobody has consented to and that
 * hold no tokens.
 *
 * Every abandoned connect attempt leaves a client row behind — dynamic client
 * registration happens before the user ever reaches the consent screen, so a
 * few failed attempts pile up quickly. Only unowned (dynamically registered)
 * clients are eligible; a client with an owner was created on purpose.
 * `createdBefore` spares registrations whose connect flow may still be in
 * flight (the scheduled sweep passes it; the Member's manual cleanup does not).
 */
const ORPHAN_PRUNE_CHUNK_SIZE = 1000;

export async function pruneOrphanedOAuthClients(
  db: Database,
  options: { createdBefore?: Date } = {},
): Promise<{ deleted: string[] }> {
  const client = unwrapDb(db);
  const where = options.createdBefore
    ? and(orphanedClient, lt(oauthClient.createdAt, options.createdBefore))
    : orphanedClient;
  const deleted: string[] = [];
  while (true) {
    const result = await client.execute<{ clientId: string }>(sql`
      WITH doomed AS (
        SELECT ${oauthClient.id} AS id
        FROM ${oauthClient}
        WHERE ${where}
        ORDER BY ${oauthClient.createdAt} ASC NULLS FIRST, ${oauthClient.id} ASC
        LIMIT ${ORPHAN_PRUNE_CHUNK_SIZE}
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM ${oauthClient}
      WHERE ${oauthClient.id} IN (SELECT id FROM doomed)
      RETURNING ${oauthClient.clientId} AS "clientId"
    `);
    for (const row of result.rows) deleted.push(row.clientId);
    if (result.rows.length < ORPHAN_PRUNE_CHUNK_SIZE) break;
  }

  return { deleted };
}

export async function countOrphanedOAuthClients(
  db: Database,
): Promise<{ count: number }> {
  const [row] = await unwrapDb(db)
    .select({ count: count() })
    .from(oauthClient)
    .where(orphanedClient);

  return { count: row?.count ?? 0 };
}

/** Unowned, unconsented, and holding no tokens — safe to delete. */
const orphanedClient = and(
  isNull(oauthClient.userId),
  sql`not exists (select 1 from ${oauthConsent} where ${oauthConsent.clientId} = ${oauthClient.clientId})`,
  sql`not exists (select 1 from ${oauthRefreshToken} where ${oauthRefreshToken.clientId} = ${oauthClient.clientId})`,
  sql`not exists (select 1 from ${oauthAccessToken} where ${oauthAccessToken.clientId} = ${oauthClient.clientId})`,
);
