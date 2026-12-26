import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv, withCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { shopSyncWindowReceipt, user } from "~/server/db/retained-tables";
import { externalAccountName } from "~/server/generic/external-account/client";
import type { ExternalAccountRpc } from "~/server/generic/external-account/rpc";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";

import { shopHandlers } from "./shop.server";

const ctx = withTestDb();
afterEach(() => setCfEnv(undefined));

const at = (day: number, min = 0) => new Date(Date.UTC(2026, 11, day, 18, min));
const receipt = (
  ledgerPartyId: LedgerPartyId,
  mode: "incremental" | "backfill" | "tracking",
  completedAt: Date,
  windowTo = at(15),
) => ({
  ledgerPartyId,
  mode,
  windowFrom: at(1),
  windowTo,
  nativeOrders: 1,
  emailOrders: 0,
  standaloneShipments: 0,
  linkedPurchases: 1,
  pagesFetched: 1,
  upstream429Count: 0,
  localDeferralCount: 0,
  completedAt,
});

const stub = (
  accountEmail: string,
  retryAfterMs: number,
  upstream429Count: number,
  localDeferralCount: number,
) => {
  const status = {
    connected: true,
    authMode: "device" as const,
    accountEmail,
    issue: null,
    retryAfterMs,
    device: null,
  };
  return fromPartial<ExternalAccountRpc>({
    status: async () => status,
    pollDevice: async () => status,
    gateState: async () => ({
      provider: "shop",
      connected: true,
      status: "open",
      retryAt: null,
      streak: 0,
      upstream429Count,
      localDeferralCount,
      lastErrorDetail: null,
      updatedAt: null,
    }),
  });
};

it("scopes per-mode Shop receipts and gate counters per member, including on connect", async () => {
  const db = getDb(ctx.db);
  const betaUid = testUserId("synthetic-shop-beta");
  await db.insert(user).values({
    id: betaUid,
    name: "Synthetic Beta",
    email: "beta@example.test",
    emailVerified: true,
  });
  const member = (name: string, userId: typeof ctx.actor.userId) =>
    insertFieldsFixture(ctx.db, "ledgerParty", {
      name,
      kind: "member",
      userId,
    });
  const [alphaParty, betaParty] = await Promise.all([
    member("Synthetic Alpha", ctx.actor.userId),
    member("Synthetic Beta", betaUid),
  ]);

  await db
    .insert(shopSyncWindowReceipt)
    .values([
      receipt(alphaParty.id, "backfill", at(20), at(10)),
      ...Array.from({ length: 35 }, (_, i) =>
        receipt(alphaParty.id, "incremental", at(24, i)),
      ),
    ]);

  const alphaRpc = stub("alpha@example.test", 60_000, 4, 7);
  const betaRpc = stub("beta@example.test", 0, 1, 2);
  const env = fromPartial<Env>({
    EXTERNAL_ACCOUNT: {
      getByName: (name: string) =>
        name === externalAccountName("shop", alphaParty.id)
          ? alphaRpc
          : betaRpc,
    },
  });
  const req = (userId: typeof ctx.actor.userId) => ({
    data: undefined,
    request: {
      principal: systemPrincipal(
        requireActor(createTestRequestContext(ctx.db, { auth: { userId } })),
      ),
      headers: new Headers(),
      signal: new AbortController().signal,
    },
  });

  await withCfEnv(env, async () => {
    const betaConnected = await shopHandlers.operations.pollDevice(
      req(betaUid),
    );
    expect(betaConnected).toMatchObject({
      ok: true,
      data: {
        connected: true,
        syncHealth: {
          upstream429Count: 1,
          localDeferralCount: 2,
          latestIncremental: null,
          latestBackfill: null,
        },
      },
    });

    await db
      .insert(shopSyncWindowReceipt)
      .values([
        receipt(betaParty.id, "backfill", at(2), at(3)),
        receipt(betaParty.id, "incremental", at(5)),
        ...Array.from({ length: 35 }, (_, i) =>
          receipt(betaParty.id, "tracking", at(25, i)),
        ),
      ]);
    const [betaStatus, alphaStatus] = await Promise.all([
      shopHandlers.operations.status(req(betaUid)),
      shopHandlers.operations.status(req(ctx.actor.userId)),
    ]);
    expect(betaStatus).toMatchObject({
      ok: true,
      data: {
        syncHealth: {
          upstream429Count: 1,
          localDeferralCount: 2,
          latestIncremental: { completedAt: at(5).toISOString() },
          latestBackfill: { windowTo: at(3).toISOString() },
        },
      },
    });
    expect(alphaStatus).toMatchObject({
      ok: true,
      data: {
        retryAfterMs: 60_000,
        syncHealth: {
          upstream429Count: 4,
          localDeferralCount: 7,
          latestIncremental: { completedAt: at(24, 34).toISOString() },
          latestBackfill: { windowTo: at(10).toISOString() },
        },
      },
    });
  });
});
