import { userId } from "@cubby/schemas/identifiers";
import {
  AGENT_AUTHORIZATION_REQUIRED,
  AGENT_AUTHORIZATION_WAIT,
} from "@cubby/schemas/import-run-agent";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { setMemberLoginParty } from "~/domains/ledger-party/server/repo/member-login-write";
import { startPhotoInventoryRun } from "~/domains/photo-import/server/repo/run/photo-run";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { runHandlers } from "~/domains/run/server/operations/run.server";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { readBackgroundWork } from "~/domains/work/server/repo/background-work-read";
import { readKernelDiagnostics } from "~/domains/work/server/repo/kernel-diagnostics";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import {
  oauthClient,
  oauthConsent,
  oauthRefreshToken,
  session,
} from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { ledgerParty, run as runTable } from "~/server/db/schema";
import { systemPrincipal } from "~/server/http/authenticate";
import { listConnectedApps } from "~/server/http/oauth/oauth-consent";
import { requireActor } from "~/server/http/request-context";
import { PURCHASE_AGENT_OAUTH_CLIENT_ID } from "~/server/lib/purchase-agent-delegation";
import { createTestRequestContext } from "~/server/testing/request-context";

import { findActivePurchaseAgentGrant } from "./agent-auth";
import {
  loadAgentMcpAuth,
  pauseRunForAuthorization,
  resumeAuthorizedRuns,
} from "./run-control";
import { loadRunDetail } from "./run-detail";

const LONG_AGO = new Date("2026-01-01T00:00:00.000Z");

describe("purchase agent permission", () => {
  const ctx = withTestDb();

  const authorizedMember = async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic agent member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const run = await startPhotoInventoryRun(ctx.db, {
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
    });
    return { party, runId: run.id };
  };
  /** Every reader's two routes to the permission, which must always agree. */
  const allowed = async (
    runId: Awaited<ReturnType<typeof authorizedMember>>["runId"],
  ) => {
    const grant = await findActivePurchaseAgentGrant(ctx.db, ctx.actor.userId);
    const { grantId } = await loadAgentMcpAuth(ctx.db, runId);
    expect(grantId).toBe(grant?.id ?? null);
    return grant !== null;
  };
  const readRun = async (id: typeof runTable.$inferSelect.id) => {
    const [row] = await getDb(ctx.db)
      .select({
        status: runTable.status,
        failureCode: runTable.failureCode,
        dispatchError: runTable.dispatchError,
      })
      .from(runTable)
      .where(eq(runTable.id, id));
    return row;
  };

  it("outlasts its token's expiry and the session it was granted in", async () => {
    const { runId } = await authorizedMember();
    const db = getDb(ctx.db);
    await db.update(oauthRefreshToken).set({ expiresAt: LONG_AGO });
    await db.update(session).set({ expiresAt: LONG_AGO });
    expect(await allowed(runId)).toBe(true);

    await db.delete(session);
    const [token] = await db.select().from(oauthRefreshToken);
    expect(token?.sessionId).toBeNull();
    expect(await allowed(runId)).toBe(true);
    // A delegation names its grant, so it must be the member's own.
    expect(
      await findActivePurchaseAgentGrant(
        ctx.db,
        ctx.actor.userId,
        "another-grant",
      ),
    ).toBeNull();
  });

  it("ends every permission on Disconnect and says why the Runs stopped", async () => {
    const { runId } = await authorizedMember();
    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    await getDb(ctx.db).update(oauthRefreshToken).set({ expiresAt: LONG_AGO });
    const discovery = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_discovery",
      trigger: "manual",
      status: "running",
    });

    const principal = systemPrincipal(
      requireActor(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      ),
    );
    await expect(
      runHandlers.operations.disconnectAgent({
        data: undefined,
        request: {
          principal,
          headers: new Headers(),
          signal: new AbortController().signal,
        },
      }),
    ).resolves.toMatchObject({ ok: true, data: { authorized: false } });

    expect(await allowed(runId)).toBe(false);
    expect(await readRun(runId)).toEqual({
      status: "paused_auth",
      failureCode: AGENT_AUTHORIZATION_REQUIRED,
      dispatchError: AGENT_AUTHORIZATION_WAIT,
    });
    // Discovery reads a pause without a code as stopped by its member.
    expect(await readRun(discovery)).toMatchObject({ failureCode: null });

    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    expect(await allowed(runId)).toBe(true);
    await resumeAuthorizedRuns(ctx.db, ctx.actor.userId);
    expect(await readRun(runId)).toEqual({
      status: "running",
      failureCode: null,
      dispatchError: null,
    });
  });

  it("ends when the login stops being a household member", async () => {
    const { party, runId } = await authorizedMember();
    await setMemberLoginParty(ctx.db, ctx.actor.userId, null, ctx.actor);
    expect(await allowed(runId)).toBe(false);

    const db = getDb(ctx.db);
    const setParty = (values: Partial<typeof ledgerParty.$inferInsert>) =>
      db.update(ledgerParty).set(values).where(eq(ledgerParty.id, party.id));
    await setParty({ userId: ctx.actor.userId });
    expect(await allowed(runId)).toBe(true);
    await setParty({ deletedAt: new Date() });
    expect(
      await findActivePurchaseAgentGrant(ctx.db, ctx.actor.userId),
    ).toBeNull();
    await expect(loadAgentMcpAuth(ctx.db, runId)).rejects.toThrow(
      /ownership is unavailable/,
    );
  });

  it("leaves other clients' lifetimes alone", async () => {
    const { runId } = await authorizedMember();
    const db = getDb(ctx.db);
    const other = "synthetic-other-client";
    await db.insert(oauthClient).values({
      id: other,
      clientId: other,
      name: other,
      redirectUris: ["https://example.com/callback"],
    });
    await db.insert(oauthConsent).values(
      [other, PURCHASE_AGENT_OAUTH_CLIENT_ID].map((clientId) => ({
        id: `${clientId}-consent`,
        clientId,
        userId: ctx.actor.userId,
        scopes: ["offline_access"],
        createdAt: LONG_AGO,
      })),
    );
    await db.insert(oauthRefreshToken).values({
      id: "synthetic-other-token",
      token: "synthetic-other-token",
      clientId: other,
      userId: ctx.actor.userId,
      scopes: ["offline_access"],
      createdAt: new Date(),
    });
    await db.update(oauthRefreshToken).set({ expiresAt: LONG_AGO });

    const apps = await listConnectedApps(ctx.db, ctx.actor.userId);
    expect(
      Object.fromEntries(apps.map((app) => [app.clientId, app.activeTokens])),
    ).toEqual({ [other]: 0, [PURCHASE_AGENT_OAUTH_CLIENT_ID]: 1 });

    // Another client's live token never stands in for the agent's permission.
    await db
      .update(oauthRefreshToken)
      .set({ revoked: new Date() })
      .where(eq(oauthRefreshToken.clientId, PURCHASE_AGENT_OAUTH_CLIENT_ID));
    await db.update(oauthRefreshToken).set({ expiresAt: null });
    expect(await allowed(runId)).toBe(false);
  });

  it("shows a Run paused for permission to its member as background work", async () => {
    const { runId } = await authorizedMember();
    await pauseRunForAuthorization(ctx.db, runId);
    expect(await readRun(runId)).toMatchObject({
      status: "paused_auth",
      failureCode: AGENT_AUTHORIZATION_REQUIRED,
    });
    const { groups } = await readBackgroundWork(ctx.db, ctx.actor, {});
    expect(groups.map((group) => group.reason)).toEqual([
      AGENT_AUTHORIZATION_WAIT,
    ]);
  });

  it("offers to authorize only to the member who controls the Run", async () => {
    const { runId } = await authorizedMember();
    await pauseRunForAuthorization(ctx.db, runId);
    const [row] = await getDb(ctx.db)
      .select({ shortcode: runTable.shortcode })
      .from(runTable)
      .where(eq(runTable.id, runId));
    const controls = async (viewerUserId: string) => {
      const detail = await loadRunDetail(
        ctx.db,
        row!.shortcode,
        undefined,
        undefined,
        { ...ctx.actor, userId: userId.parse(viewerUserId) },
      );
      expect(detail.health.waitingOn?.detail).toBe(AGENT_AUTHORIZATION_WAIT);
      return detail.controlledByViewer;
    };
    expect(await controls(ctx.actor.userId)).toBe(true);
    expect(await controls("synthetic-other-member")).toBe(false);

    const { failures } = await readKernelDiagnostics(ctx.db, ctx.actor);
    expect(
      failures.filter(({ record }) => record?.id === row!.shortcode),
    ).toMatchObject([
      { failureClass: AGENT_AUTHORIZATION_REQUIRED, controlledByViewer: true },
    ]);
  });
});
