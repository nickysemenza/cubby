import { randomUUID } from "node:crypto";

import {
  upsertCoachingHistoryBatchInputSchema,
  getCoachingOverviewInputSchema,
  saveCoachingProgramInputSchema,
} from "@cubby/schemas/coaching";
import { testUserId } from "@cubby/schemas/testing";
import { withTestDb } from "tooling/test/test-setup";
import { describe, it, expect } from "vite-plus/test";

import { oauthConsent, oauthClient } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { coachingDailyState, user } from "~/server/db/schema";
import { createDefaultCoachingService } from "~/server/domains/coaching/service/coaching.service";
import { registerDeviceInstall } from "~/server/domains/device/repo/device-participation";
import { currentMemberLedgerParty } from "~/server/domains/ledger-party/repo/current-member-party";
import { createLedgerParty } from "~/server/domains/ledger-party/repo/ledger-party";
import { setMemberLoginParty } from "~/server/domains/ledger-party/repo/member-login";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  authorizeClient,
  browseHealth,
  connectHealth,
  disconnectHealth,
  getHealthWeights,
  healthDetail,
  healthStatus,
  healthSeries,
  requireHealthAccess,
  uploadHealth,
} from "./archive";

describe("Health archive", () => {
  const ctx = withTestDb();
  const type = "HKQuantityTypeIdentifierBodyMass";
  const start = "2026-01-01T18:00:00.000Z";
  async function setup() {
    const { db, actor } = ctx;
    const member = await createLedgerParty(
      db,
      { name: "Sample member", kind: "member", notes: null },
      actor,
    );
    await setMemberLoginParty(db, actor.userId, member.output.id, actor);
    const owner = await currentMemberLedgerParty(db, actor);
    if (!owner) throw new Error("Missing fixture member");
    const install = await registerDeviceInstall(db, {
      installationId: randomUUID(),
      name: "Test phone",
      platform: "ios",
      appVersion: "1",
      osVersion: "27",
      automaticWork: true,
      ledgerPartyId: owner.id,
    });
    const context = requireActor(
      createTestRequestContext(db, { auth: { userId: actor.userId } }),
    );
    const phone = {
      ...context,
      actorContext: {
        ...actor,
        deviceId: install.deviceId,
        deviceInstallId: install.deviceInstallId,
      },
    };
    const generation = randomUUID();
    await connectHealth(phone, { types: [type], generation });
    const record = {
      uuid: randomUUID(),
      start,
      end: start,
      source: "Example",
      value: 71,
      unit: "kg",
      detail: "{}",
      parts: 0,
    };
    const batch = {
      type,
      generation,
      samples: [record],
      deleted: [],
      complete: true,
    };
    return { phone, owner, batch, record };
  }
  it("replays history once, derives trends from Health and clears derived weights on deletion", async () => {
    const { phone, batch, record, owner } = await setup();
    await uploadHealth(phone, batch);
    const service = createDefaultCoachingService(ctx.db, phone.usdaClient);
    const input = upsertCoachingHistoryBatchInputSchema.parse({
      memberId: owner.shortcode,
      batchKey: "synthetic-batch",
      source: "prior_quick",
      sourcePrecedenceRank: 50,
      dryRun: false,
      allowRestore: false,
      recompute: true,
      records: [
        {
          date: "2026-01-01",
          externalKey: "synthetic-day",
          payload: {
            kind: "daily_intake",
            kcal: 2100,
            completeness: "complete",
            isEstimate: false,
          },
        },
      ],
    });
    const actor = phone.actorContext;
    const overview = () =>
      service.getOverview(
        actor,
        getCoachingOverviewInputSchema.parse({
          asOfDate: "2026-01-02",
          rangeDays: 7,
        }),
      );
    const day = async () =>
      (await overview()).series.find((row) => row.date === "2026-01-01");
    await service.upsertHistoryBatch(actor, { ...input, dryRun: true });
    expect((await day())?.intakeKcal).toBeNull();
    expect((await service.upsertHistoryBatch(actor, input)).replayed).toBe(
      false,
    );
    expect((await service.upsertHistoryBatch(actor, input)).replayed).toBe(
      true,
    );
    expect(await day()).toMatchObject({ scaleWeightKg: 71, intakeKcal: 2100 });
    await service.saveProgram(
      actor,
      saveCoachingProgramInputSchema.parse({
        goalKind: "maintain",
        weeklyRatePct: 0,
        proteinTargetValue: 1.6,
        manualTargetKcal: 2100,
        coachingMode: "manual",
        effectiveFrom: "2026-01-01",
        checkInWeekday: 5,
      }),
    );
    const decision = await service.decideCheckIn(actor, {
      checkInDate: "2026-01-02",
      decision: "accept",
    });
    expect(decision.acceptedTargetKcal).toBe(2100);
    expect(decision.proposal.trendWeightKg).toBe(71);
    const cached = () =>
      getDb(ctx.db)
        .select({ date: coachingDailyState.date })
        .from(coachingDailyState)
        .limit(1);
    expect(await cached()).toHaveLength(1);
    await uploadHealth(phone, {
      ...batch,
      samples: [],
      deleted: [record.uuid],
    });
    expect(await cached()).toHaveLength(0);
    const saved = (await service.listCheckIns(actor, { limit: 1 })).items[0];
    expect(saved).toMatchObject({
      acceptedTargetKcal: 2100,
      proposal: { trendWeightKg: null, explanationSteps: [] },
    });
    expect(await day()).toMatchObject({
      scaleWeightKg: null,
      intakeKcal: 2100,
    });
  }, 30000);
  it("keeps a changed snapshot, rejects a second login on the first phone and limits shared reads", async () => {
    const { phone, owner, batch, record } = await setup();
    await uploadHealth(phone, batch);
    await uploadHealth(phone, {
      ...batch,
      samples: [record, { ...record, value: 72, detail: '{"updated":true}' }],
    });
    expect(
      (
        await getHealthWeights(ctx.db, owner.id, "2026-01-01", "2026-01-01")
      ).get("2026-01-01"),
    ).toBe(72);
    const second = testUserId("second-login");
    await getDb(ctx.db).insert(user).values({
      id: second,
      name: "Other",
      email: "other@example.com",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const member = await createLedgerParty(
      ctx.db,
      { name: "Other", kind: "member", notes: null },
      ctx.actor,
    );
    await setMemberLoginParty(ctx.db, second, member.output.id, ctx.actor);
    const other = {
      ...requireActor(
        createTestRequestContext(ctx.db, { auth: { userId: second } }),
      ),
      actorContext: { ...phone.actorContext, userId: second },
    };
    expect(await healthStatus(other, owner.shortcode)).toMatchObject({
      owner: false,
      generation: null,
      grants: [],
      coverage: [{ count: 1 }],
    });
    await expect(
      connectHealth(other, { generation: randomUUID(), types: [type] }),
    ).rejects.toThrow("authorized Health connection");
    await expect(uploadHealth(other, batch)).rejects.toThrow(
      "authorized Health connection",
    );
    await expect(
      requireHealthAccess(ctx.db, other.actorContext, owner.id, "history"),
    ).rejects.toThrow("authorized Health connection");
    await disconnectHealth(other, true);
    expect((await healthStatus(phone)).coverage[0]?.count).toBe(1);
  });
  it("scopes dates to each measurement and separates overlapping activity sources", async () => {
    const { phone, owner, batch, record } = await setup();
    const activity = "HKQuantityTypeIdentifierActiveEnergyBurned";
    const generation = randomUUID();
    await connectHealth(phone, { generation, types: [type, activity] });
    await uploadHealth(phone, { ...batch, generation });
    const time = "2026-01-02T19:00:00.000Z";
    await uploadHealth(phone, {
      ...batch,
      generation,
      type: activity,
      samples: [10, 15, 20].map((value, i) => ({
        ...record,
        start: time,
        end: time,
        unit: "kcal",
        value,
        uuid: randomUUID(),
        source: i === 2 ? "Phone" : "Watch",
      })),
    });
    expect((await healthStatus(phone)).coverage).toMatchObject([
      { type: activity, earliest: time, latest: time },
      { type, earliest: start, latest: start },
    ]);
    expect(
      (
        await healthSeries(
          ctx.db,
          owner.id,
          { type: activity, days: 7 },
          "2026-01-03",
        )
      ).points,
    ).toEqual([{ day: "2026-01-02", value: 25 }]);
    expect(
      (await healthSeries(ctx.db, owner.id, { type, days: 1 }, "2026-01-03"))
        .points,
    ).toEqual([]);
  });
  it("discards incomplete series when the connection changes", async () => {
    const { phone, batch, record } = await setup();
    await uploadHealth(phone, {
      generation: batch.generation,
      type,
      uuid: record.uuid,
      index: 0,
      data: "old",
    });
    const generation = randomUUID();
    await connectHealth(phone, { types: [type], generation });
    await uploadHealth(phone, {
      generation,
      type,
      uuid: record.uuid,
      index: 1,
      data: "new",
    });
    await expect(
      uploadHealth(phone, {
        ...batch,
        generation,
        samples: [{ ...record, detail: null, parts: 2 }],
      }),
    ).rejects.toThrow("Incomplete Health sample");
  });
  it("replays safely, prefers original measurements and honors deletion even after a late resend", async () => {
    const { phone, owner, batch, record } = await setup();
    const original = {
      ...record,
      uuid: randomUUID(),
      source: "InBody test",
      value: 70,
    };
    const page = { ...batch, samples: [record, original] };
    await uploadHealth(phone, page);
    await uploadHealth(phone, page);
    const weights = () =>
      getHealthWeights(ctx.db, owner.id, "2026-01-01", "2026-01-01");
    expect((await weights()).get("2026-01-01")).toBe(70);
    const first = await browseHealth(ctx.db, owner.id, { type, limit: 1 });
    expect(first.nextCursor).toBeTruthy();
    const next = await browseHealth(ctx.db, owner.id, {
      type,
      limit: 1,
      cursor: first.nextCursor ?? undefined,
    });
    expect(next.samples[0]?.uuid).not.toBe(first.samples[0]?.uuid);
    expect(next.nextCursor).toBeNull();
    expect((await healthStatus(phone)).coverage[0]?.count).toBe(2);
    await uploadHealth(phone, {
      ...batch,
      samples: [],
      deleted: [original.uuid],
    });
    await uploadHealth(phone, page);
    expect((await weights()).get("2026-01-01")).toBe(71);
    expect(
      (await browseHealth(ctx.db, owner.id, { type, limit: 1 })).nextCursor,
    ).toBeNull();
  });
  it("rejects stale consent, missing devices, unselected types and unauthorized clients", async () => {
    const { phone, owner, batch } = await setup();
    await expect(
      uploadHealth({ ...phone, actorContext: ctx.actor }, batch),
    ).rejects.toThrow("authorized Health connection");
    await expect(
      uploadHealth(phone, { ...batch, type: "Unavailable" }),
    ).rejects.toThrow("authorized Health connection");
    const agent = {
      ...ctx.actor,
      channel: "mcp" as const,
      oauthClientId: "fixture-client",
      agentId: "member-session:fixture-client",
    };
    const read = () => requireHealthAccess(ctx.db, agent, owner.id, "read");
    await expect(read()).rejects.toThrow("authorized Health connection");
    const clientId = "fixture-client";
    await expect(
      authorizeClient(phone, { client: clientId, read: true, history: false }),
    ).rejects.toThrow("authorized Health connection");
    await getDb(ctx.db)
      .insert(oauthClient)
      .values({
        id: clientId,
        clientId,
        name: clientId,
        redirectUris: ["https://example.com/callback"],
      });
    await getDb(ctx.db)
      .insert(oauthConsent)
      .values({
        id: "grant",
        clientId,
        userId: ctx.actor.userId,
        scopes: ["offline_access"],
        createdAt: new Date(),
      });
    await authorizeClient(phone, {
      client: "fixture-client",
      read: true,
      history: false,
    });
    await read();
    await expect(
      requireHealthAccess(
        ctx.db,
        { ...agent, agentId: "pi:test" },
        owner.id,
        "read",
      ),
    ).rejects.toThrow("authorized Health connection");
    await expect(
      requireHealthAccess(ctx.db, agent, owner.id, "history"),
    ).rejects.toThrow("authorized Health connection");
    await uploadHealth(phone, batch);
    await disconnectHealth(phone, false);
    await expect(read()).rejects.toThrow("authorized Health connection");
    await expect(uploadHealth(phone, batch)).rejects.toThrow(
      "authorized Health connection",
    );
    await expect(
      connectHealth(phone, { generation: batch.generation, types: [type] }),
    ).rejects.toThrow("authorized Health connection");
    expect((await healthStatus(phone)).coverage[0]?.count).toBe(1);
    await disconnectHealth(phone, true);
    expect((await healthStatus(phone)).coverage).toEqual([]);
  });
  it("publishes large samples only once all parts arrive", async () => {
    const { phone, owner, batch, record } = await setup();
    const key = {
      generation: batch.generation,
      type,
      uuid: record.uuid,
      index: 0,
    };
    const page = { ...batch, samples: [{ ...record, detail: null, parts: 2 }] };
    await uploadHealth(phone, { ...key, data: "stale" });
    await uploadHealth(phone, { ...key, index: 1, data: "stale" });
    await uploadHealth(phone, { ...key, data: "{" });
    await expect(uploadHealth(phone, page)).rejects.toThrow(
      "Incomplete Health sample",
    );
    await expect(healthDetail(ctx.db, owner.id, key)).rejects.toThrow(
      "authorized Health connection",
    );
    await uploadHealth(phone, { ...key, index: 1, data: "}" });
    await uploadHealth(phone, page);
    expect(await healthDetail(ctx.db, owner.id, key)).toEqual({
      data: "{",
      parts: 2,
    });
  });
});
