import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { withCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { observabilitySnapshot } from "~/server/db/observability-schema";
import { shopSyncWindowReceipt, user } from "~/server/db/retained-tables";
import { run } from "~/server/db/schema";
import { externalAccountName } from "~/server/generic/external-account/client";
import type { ExternalAccountRpc } from "~/server/generic/external-account/rpc";

import {
  SHOP_HISTORY_ALLOWANCE_KEY,
  claimShopHistoryPageAttempt,
  readShopHistoryAllowanceState,
  recordShopHistoryRefusal,
} from "./history-allowance";

const ctx = withTestDb();
const at = (day: number, hour = 18, minute = 0) =>
  new Date(Date.UTC(2026, 11, day, hour, minute));

async function members() {
  const betaUser = testUserId("shop-history-beta");
  await getDb(ctx.db).insert(user).values({
    id: betaUser,
    name: "Synthetic Beta",
    email: "shop-history-beta@example.test",
  });
  const alpha = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic Alpha",
    kind: "member",
    userId: ctx.actor.userId,
  });
  const beta = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic Beta",
    kind: "member",
    userId: betaUser,
  });
  return { alpha: alpha.id, beta: beta.id };
}

async function freshRun(
  party: LedgerPartyId,
  mode: "incremental" | "tracking",
  endedAt: Date | null,
) {
  return insertFieldsFixture(ctx.db, "run", {
    ledgerPartyId: party,
    purpose: "shop_sync",
    status: endedAt ? "completed" : "running",
    trigger: "scheduled",
    actorUserId: ctx.actor.userId,
    actorName: "Synthetic member",
    actorEmail: "shop-history@example.test",
    input: { kind: "shop_sync", mode },
    endedAt,
  });
}

async function completeFreshRuns(party: LedgerPartyId, endedAt: Date) {
  await freshRun(party, "incremental", endedAt);
  await freshRun(party, "tracking", endedAt);
}

it("waits for both modes from every connected account and for running checks to finish", async () => {
  const { alpha, beta } = await members();
  const claim = () =>
    claimShopHistoryPageAttempt(ctx.db, alpha, {
      now: at(2),
      connectedParties: [alpha, beta],
    });
  await completeFreshRuns(alpha, at(2, 17));
  await completeFreshRuns(beta, at(2, 7, 59));
  await freshRun(beta, "incremental", at(2, 8));
  await expect(claim()).resolves.toMatchObject({
    allowed: false,
    reason: "awaiting_fresh_orders",
    attempts: 0,
  });

  await freshRun(beta, "tracking", at(2, 8));
  const running = await freshRun(beta, "incremental", null);
  await expect(claim()).resolves.toMatchObject({
    allowed: false,
    reason: "awaiting_fresh_orders",
    attempts: 0,
  });

  await getDb(ctx.db)
    .update(run)
    .set({ status: "failed", endedAt: at(2, 17) })
    .where(eq(run.id, running.id));
  await expect(claim()).resolves.toMatchObject({
    allowed: true,
    attemptNumber: 1,
  });
});

it("excludes disconnected accounts even when they have an unfinished sync", async () => {
  const { alpha, beta } = await members();
  await completeFreshRuns(alpha, at(2, 17));
  await freshRun(beta, "tracking", null);
  const getByName = (name: string) =>
    fromPartial<ExternalAccountRpc>({
      status: async () => ({
        connected: name === externalAccountName("shop", alpha),
        authMode: "device",
        accountEmail: null,
        issue: null,
        retryAfterMs: 0,
        device: null,
      }),
    });
  await withCfEnv(
    fromPartial<Env>({ EXTERNAL_ACCOUNT: { getByName } }),
    async () => {
      await expect(
        claimShopHistoryPageAttempt(ctx.db, alpha, { now: at(2) }),
      ).resolves.toMatchObject({ allowed: true, attemptNumber: 1 });
    },
  );
});

it("counts concurrent claims immediately and gives each account its own two attempts", async () => {
  const { alpha, beta } = await members();
  for (const party of [alpha, beta]) await completeFreshRuns(party, at(2, 17));
  const claim = (party: LedgerPartyId) =>
    claimShopHistoryPageAttempt(ctx.db, party, {
      now: at(2),
      connectedParties: [alpha, beta],
    });
  const results = await Promise.all([claim(alpha), claim(alpha), claim(alpha)]);
  expect(
    results
      .flatMap((result) => (result.allowed ? [result.attemptNumber] : []))
      .sort((left, right) => left - right),
  ).toEqual([1, 2]);
  expect(results).toContainEqual(
    expect.objectContaining({
      allowed: false,
      reason: "daily_limit_reached",
      attempts: 2,
      dailyCap: 2,
    }),
  );
  await expect(claim(beta)).resolves.toMatchObject({
    allowed: true,
    attemptNumber: 1,
  });
  await expect(claim(beta)).resolves.toMatchObject({
    allowed: true,
    attemptNumber: 2,
  });
  await expect(claim(beta)).resolves.toMatchObject({
    allowed: false,
    reason: "daily_limit_reached",
  });
});

it("requires both modes for the requesting account to finish strictly after attempt two", async () => {
  const { alpha, beta } = await members();
  const claim = (now: Date) =>
    claimShopHistoryPageAttempt(ctx.db, alpha, {
      now,
      connectedParties: [alpha, beta],
    });
  // A denied claim still begins household observation.
  await expect(claim(at(1))).resolves.toMatchObject({
    allowed: false,
    reason: "awaiting_fresh_orders",
  });
  for (const party of [alpha, beta]) await completeFreshRuns(party, at(2, 17));
  await expect(claim(at(2, 18))).resolves.toMatchObject({
    allowed: true,
    attemptNumber: 1,
  });
  await expect(claim(at(2, 19))).resolves.toMatchObject({
    allowed: true,
    attemptNumber: 2,
  });
  await completeFreshRuns(beta, at(2, 19, 5));
  await freshRun(alpha, "tracking", at(2, 19));
  await freshRun(alpha, "incremental", at(2, 19, 5));
  await expect(claim(at(2, 20))).resolves.toMatchObject({
    allowed: false,
    reason: "awaiting_fresh_orders_for_third_page",
    dailyCap: 3,
  });
  await freshRun(alpha, "tracking", at(2, 20, 5));
  await expect(claim(at(2, 21))).resolves.toMatchObject({
    allowed: true,
    attemptNumber: 3,
    dailyCap: 3,
  });
  await expect(claim(at(2, 21))).resolves.toMatchObject({
    allowed: false,
    reason: "daily_limit_reached",
    attempts: 3,
  });
});

it("stops every account after a refusal and resets attempts at household midnight", async () => {
  const { alpha, beta } = await members();
  const claim = (party: LedgerPartyId, now: Date) =>
    claimShopHistoryPageAttempt(ctx.db, party, {
      now,
      connectedParties: [alpha, beta],
    });
  for (const party of [alpha, beta]) await completeFreshRuns(party, at(1, 17));
  await expect(claim(alpha, at(1, 18))).resolves.toMatchObject({
    allowed: true,
    attemptNumber: 1,
  });
  await recordShopHistoryRefusal(ctx.db, at(1, 19));
  for (const party of [alpha, beta]) {
    await expect(claim(party, at(2, 7, 59))).resolves.toMatchObject({
      allowed: false,
      reason: "shop_refused_today",
      day: "2026-12-01",
      retryAt: at(2, 15),
    });
  }

  await expect(claim(alpha, at(2, 8))).resolves.toMatchObject({
    allowed: false,
    reason: "awaiting_fresh_orders",
    day: "2026-12-02",
    attempts: 0,
  });
  for (const party of [alpha, beta]) await completeFreshRuns(party, at(2, 8));
  await expect(claim(alpha, at(2, 18))).resolves.toMatchObject({
    allowed: true,
    attemptNumber: 1,
    dailyCap: 2,
  });
  await expect(claim(alpha, at(2, 19))).resolves.toMatchObject({
    allowed: true,
    attemptNumber: 2,
  });
  await completeFreshRuns(alpha, at(2, 19, 5));
  await expect(claim(alpha, at(2, 20))).resolves.toMatchObject({
    allowed: false,
    reason: "daily_limit_reached",
    dailyCap: 2,
  });
  await expect(
    readShopHistoryAllowanceState(ctx.db, at(2, 20)),
  ).resolves.toMatchObject({
    day: "2026-12-02",
    firstTrackedDay: "2026-12-01",
    lastThrottledDay: "2026-12-01",
    accounts: {
      [alpha]: { attempts: 2, secondAttemptAt: at(2, 19).toISOString() },
    },
  });
});

it("uses household-local receipt evidence for an unrecorded prior-day throttle", async () => {
  const { alpha, beta } = await members();
  await expect(
    readShopHistoryAllowanceState(ctx.db, at(1)),
  ).resolves.toMatchObject({ accounts: {} });
  expect(
    await getDb(ctx.db)
      .select()
      .from(observabilitySnapshot)
      .where(eq(observabilitySnapshot.key, SHOP_HISTORY_ALLOWANCE_KEY)),
  ).toEqual([]);

  // Local mode, without a Cloudflare binding, falls back to the requesting party.
  await claimShopHistoryPageAttempt(ctx.db, alpha, { now: at(1) });
  await getDb(ctx.db)
    .insert(shopSyncWindowReceipt)
    .values({
      ledgerPartyId: beta,
      mode: "backfill",
      windowFrom: at(1, 12),
      windowTo: at(1, 13),
      completedAt: at(2, 7, 59),
      nativeOrders: 0,
      emailOrders: 0,
      standaloneShipments: 0,
      linkedPurchases: 0,
      pagesFetched: 0,
      upstream429Count: 1,
      localDeferralCount: 0,
    });
  await completeFreshRuns(alpha, at(2, 17));
  for (const attemptNumber of [1, 2]) {
    await expect(
      claimShopHistoryPageAttempt(ctx.db, alpha, {
        now: at(2, 18, attemptNumber),
      }),
    ).resolves.toMatchObject({ allowed: true, attemptNumber, dailyCap: 2 });
  }
  await completeFreshRuns(alpha, at(2, 19));
  await expect(
    claimShopHistoryPageAttempt(ctx.db, alpha, { now: at(2, 20) }),
  ).resolves.toMatchObject({
    allowed: false,
    reason: "daily_limit_reached",
    dailyCap: 2,
  });
});

it("deduplicates in-flight duplicate deliveries via attemptKey and reuses the slot after expiry without double-charging", async () => {
  const { alpha } = await members();
  await completeFreshRuns(alpha, at(1, 16));

  const first = await claimShopHistoryPageAttempt(ctx.db, alpha, {
    now: at(1, 17),
    connectedParties: [alpha],
    attemptKey: "run-1:1:0:0",
  });
  expect(first).toMatchObject({ allowed: true, attemptNumber: 1, dailyCap: 2 });

  // An immediate duplicate delivery while the first fetch is in flight is skipped
  // so two wakes cannot both hit Shop under one allowance slot.
  const duplicateInFlight = await claimShopHistoryPageAttempt(ctx.db, alpha, {
    now: at(1, 17, 1),
    connectedParties: [alpha],
    attemptKey: "run-1:1:0:0",
  });
  expect(duplicateInFlight).toMatchObject({
    allowed: false,
    reason: "attempt_in_flight",
    attempts: 1,
    dailyCap: 2,
  });

  // After the in-flight window expires (e.g. crashed worker retry), the same
  // attemptKey reuses slot 1 without charging slot 2.
  const retryAfterExpiry = await claimShopHistoryPageAttempt(ctx.db, alpha, {
    now: at(1, 17, 2),
    connectedParties: [alpha],
    attemptKey: "run-1:1:0:0",
  });
  expect(retryAfterExpiry).toMatchObject({
    allowed: true,
    attemptNumber: 1,
    dailyCap: 2,
  });

  // Next step consumes slot 2.
  const second = await claimShopHistoryPageAttempt(ctx.db, alpha, {
    now: at(1, 17, 3),
    connectedParties: [alpha],
    attemptKey: "run-1:1:1:0",
  });
  expect(second).toMatchObject({
    allowed: true,
    attemptNumber: 2,
    dailyCap: 2,
  });

  // Third distinct step hits daily limit.
  const third = await claimShopHistoryPageAttempt(ctx.db, alpha, {
    now: at(1, 17, 4),
    connectedParties: [alpha],
    attemptKey: "run-1:1:2:0",
  });
  expect(third).toMatchObject({
    allowed: false,
    reason: "daily_limit_reached",
  });
});
