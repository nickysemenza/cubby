import { randomUUID } from "node:crypto";

import {
  upsertCoachingHistoryBatchInputSchema,
  getCoachingOverviewInputSchema,
  saveCoachingProgramInputSchema,
} from "@cubby/schemas/coaching";
import {
  displayGtin,
  GTIN_KIND,
  GTIN_SOURCE,
} from "@cubby/schemas/external-id";
import { buildNutrition, withMacros } from "@cubby/schemas/nutrition";
import { testUserId } from "@cubby/schemas/testing";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, it, expect, vi } from "vite-plus/test";

import {
  createPostgresCoachingRepository,
  markCoachingReplayDirtyForTables,
} from "~/domains/coaching/server/repo/coaching";
import { getDiaryDayStamps } from "~/domains/coaching/server/repo/diary-evidence";
import {
  createCoachingService,
  createDefaultCoachingService,
} from "~/domains/coaching/server/service/coaching.service";
import { registerDeviceInstall } from "~/domains/device/server/repo/device-participation";
import { currentMemberLedgerParty } from "~/domains/ledger-party/server/repo/current-member-party";
import { createLedgerParty } from "~/domains/ledger-party/server/repo/ledger-party";
import { setMemberLoginParty } from "~/domains/ledger-party/server/repo/member-login-write";
import {
  commitRecipeTotals,
  markRecipesStale,
} from "~/domains/recipe/server/repo/totals";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { householdDateTime } from "~/lib/household-date";
import { mealTargetTime } from "~/lib/meal-intake";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { tableDirtyCompute } from "~/server/db/derived-compute-names";
import { derivedDirtyTarget } from "~/server/db/derived-write-schema";
import { getDb } from "~/server/db/helpers/core";
import { repositoryTransaction } from "~/server/db/repository-access.boundary";
import {
  coachingDailyState,
  coachingDiaryDay,
  coachingReplayState,
  healthOrigin,
  healthReading,
  healthReadingPart,
  healthStream,
  mealFoodEntry,
  mealRecipe,
  mealRecipePortion,
  product,
  productUnitMappings,
  user,
} from "~/server/db/schema";
import { setSingleExternalId } from "~/server/generic/entity-links/repo/entity-external-ids";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  browseHealth,
  browseOverlappingHealth,
  connectHealth,
  disconnectHealth,
  getHealthWeights,
  healthDetail,
  healthStatus,
  healthSeries,
  readSleepingHeartRate,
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
  async function seedDiary(
    memberId: Awaited<ReturnType<typeof setup>>["owner"]["id"],
  ) {
    const day = "2026-01-03";
    const meal = await insertFieldsFixture(ctx.db, "meal", {
      date: day,
      mealType: "dinner",
    });
    const ingredient = await insertFieldsFixture(ctx.db, "ingredient", {
      name: `Synthetic cereal ${memberId}`,
    });
    const label = (kcal: number) => ({
      servingGrams: 100,
      nutrients: { kcal },
      source: null,
    });
    const linkedProduct = await insertFieldsFixture(ctx.db, "product", {
      ingredientId: ingredient.id,
      brandId: await findOrCreateVendor(ctx.db, "Synthetic brand"),
      name: `Synthetic cereal product ${memberId}`,
      fdc_id: 1,
      labelNutrition: label(400),
    });
    const [entry] = await getDb(ctx.db)
      .insert(mealFoodEntry)
      .values({
        mealId: meal.id,
        ledgerPartyId: memberId,
        sourceKind: "ingredient",
        ingredientId: ingredient.id,
        amountValue: 100,
        amountUnit: "g",
        intakeIntent: "planned",
      })
      .returning();
    return { day, entry: entry!, linkedProduct, label };
  }

  it("caches actual Diary nutrition, rehydrates at mealtime and after indirect product changes, and honors bounded recompute", async () => {
    const { phone, owner, batch } = await setup();
    await uploadHealth(phone, {
      ...batch,
      samples: [
        {
          ...batch.samples[0]!,
          start: "2026-01-02T04:00:00Z",
          end: "2026-01-02T04:00:00Z",
        },
      ],
    });
    const { day, entry, linkedProduct, label } = await seedDiary(owner.id);
    const actor = phone.actorContext;
    const findFoodsBatch = vi.fn(async () => [null]);
    let now = householdDateTime(day);
    const service = createDefaultCoachingService(
      ctx.db,
      { findFoodsBatch },
      {
        now: () => now,
        usdaRelease: "fixture-a",
      },
    );
    const read = () =>
      service.getOverview(actor, { asOfDate: day, rangeDays: 7 });
    const cached = () =>
      getDb(ctx.db)
        .select()
        .from(coachingDiaryDay)
        .where(eq(coachingDiaryDay.memberId, owner.id));
    const currentDay = async () =>
      (await read()).series.find((row) => row.date === day);

    expect(await currentDay()).toMatchObject({
      intakeKcal: null,
      isHeld: true,
      holdReason: "insufficient_history",
    });
    const [planned] = await cached();
    expect(planned?.payload).toMatchObject({
      eatenFoodCount: 0,
      plannedFoodCount: 1,
    });
    expect(planned?.settlesAt).toEqual(mealTargetTime(day, "dinner"));
    expect(await currentDay()).toMatchObject({ intakeKcal: null });
    expect(findFoodsBatch).toHaveBeenCalledTimes(1);

    now = mealTargetTime(day, "dinner");
    expect(await currentDay()).toMatchObject({ intakeKcal: 400 });
    expect(findFoodsBatch).toHaveBeenCalledTimes(2);
    const [eaten] = await cached();
    expect(eaten?.payload).toMatchObject({
      eatenFoodCount: 1,
      plannedFoodCount: 0,
    });
    expect(eaten?.settlesAt).toBeNull();
    expect(await currentDay()).toMatchObject({ intakeKcal: 400 });
    expect(findFoodsBatch).toHaveBeenCalledTimes(2);

    await getDb(ctx.db)
      .update(product)
      .set({ labelNutrition: label(620), fdc_id: 2 })
      .where(eq(product.id, linkedProduct.id));
    expect(await currentDay()).toMatchObject({ intakeKcal: 620 });
    expect(findFoodsBatch).toHaveBeenLastCalledWith([
      { kind: "fdc", fdc_id: 2 },
    ]);
    expect((await cached())[0]?.stamp).not.toBe(eaten?.stamp);
    const getStamps = (release: string) =>
      getDiaryDayStamps(ctx.db, owner.id, day, day, release);
    expect((await getStamps("fixture-a")).get(day)?.stamp).not.toBe(
      (await getStamps("fixture-b")).get(day)?.stamp,
    );

    const [mapping] = await getDb(ctx.db)
      .insert(productUnitMappings)
      .values({
        productId: linkedProduct.id,
        aValue: 1,
        aUnit: "serving",
        bValue: 100,
        bUnit: "g",
      })
      .returning({ id: productUnitMappings.id });
    const mapped = (await getStamps("fixture-a")).get(day)?.stamp;
    await getDb(ctx.db)
      .delete(productUnitMappings)
      .where(eq(productUnitMappings.id, mapping!.id));
    expect((await getStamps("fixture-a")).get(day)?.stamp).not.toBe(mapped);

    await getDb(ctx.db)
      .update(product)
      .set({ fdc_id: null })
      .where(eq(product.id, linkedProduct.id));
    expect(await currentDay()).toMatchObject({ intakeKcal: 620 });
    const [withoutBarcode] = await cached();
    const gtin = "00100000000007";
    await repositoryTransaction(ctx.db, (tx) =>
      setSingleExternalId(
        tx,
        {
          entityKind: "product",
          entityId: linkedProduct.id,
        },
        {
          kind: GTIN_KIND,
          source: GTIN_SOURCE,
        },
        { externalId: gtin, url: null },
      ),
    );
    expect(await currentDay()).toMatchObject({ intakeKcal: 620 });
    expect(findFoodsBatch).toHaveBeenLastCalledWith([
      { kind: "upc", gtin_upc: displayGtin(gtin) },
    ]);
    expect((await cached())[0]?.stamp).not.toBe(withoutBarcode?.stamp);

    now = householdDateTime("2026-01-05");
    const beforeRecompute = findFoodsBatch.mock.calls.length;
    expect(await service.recompute(actor, { to: day })).toMatchObject({
      from: "2026-01-01",
      to: day,
      recomputedDays: 3,
    });
    expect(findFoodsBatch).toHaveBeenCalledTimes(beforeRecompute + 1);
    const persisted = await getDb(ctx.db)
      .select()
      .from(coachingDailyState)
      .where(eq(coachingDailyState.memberId, owner.id));
    expect(persisted.map(({ date }) => date).sort()).toEqual([
      "2026-01-01",
      "2026-01-02",
      day,
    ]);

    await getDb(ctx.db)
      .update(mealFoodEntry)
      .set({ deletedAt: now })
      .where(eq(mealFoodEntry.id, entry.id));
    expect(await currentDay()).toMatchObject({ intakeKcal: null });
    expect(await cached()).toEqual([]);
  }, 30000);

  it("refreshes edited portions during unrelated and recipe-specific nutrition work", async () => {
    const { phone, owner } = await setup();
    const day = "2026-01-03";
    const meal = await insertFieldsFixture(ctx.db, "meal", { date: day });
    const recipe = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic recipe",
      servings: 1,
    });
    const [occurrence] = await getDb(ctx.db)
      .insert(mealRecipe)
      .values({
        mealId: meal.id,
        recipeId: recipe.id,
        actualYieldGrams: 100,
      })
      .returning({ id: mealRecipe.id });
    const [portion] = await getDb(ctx.db)
      .insert(mealRecipePortion)
      .values({
        mealId: meal.id,
        mealRecipeId: occurrence!.id,
        ledgerPartyId: owner.id,
        amountValue: 100,
        amountUnit: "g",
        intakeIntent: "logged",
      })
      .returning({ id: mealRecipePortion.id });
    const service = createDefaultCoachingService(ctx.db, phone.usdaClient, {
      now: () => householdDateTime("2026-01-04"),
    });
    const overview = () =>
      service.getOverview(phone.actorContext, { asOfDate: day, rangeDays: 7 });
    const read = async () => (await overview()).series.at(-1);
    const cached = () => getDb(ctx.db).select().from(coachingDiaryDay);
    const publish = (kcal: number) =>
      commitRecipeTotals(ctx.db, {
        freshOnlyIds: [],
        updates: [
          {
            id: recipe.id,
            totals: withMacros({
              cost: { status: "unavailable", reason: "no_data" },
              nutrition: buildNutrition((key) =>
                key === "kcal"
                  ? {
                      status: "complete",
                      lower: kcal,
                      upper: null,
                      coverage: { covered: 1, total: 1 },
                    }
                  : { status: "unavailable", reason: "no_data" },
              ),
            }),
          },
        ],
      });

    expect(await read()).toMatchObject({ intakeKcal: null });
    expect(await cached()).toEqual([]);
    await publish(410);
    expect(await read()).toMatchObject({ intakeKcal: 410 });
    const [first] = await cached();
    expect(first?.payload?.kcal).toBe(410);

    const unrelated = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic unrelated product",
      brandId: await findOrCreateVendor(ctx.db, "Coaching fixture"),
    });
    await getDb(ctx.db)
      .insert(derivedDirtyTarget)
      .values({
        compute: tableDirtyCompute("Product"),
        entityId: unrelated.id,
        op: "update",
        columns: ["labelNutrition"],
      })
      .onConflictDoUpdate({
        target: [derivedDirtyTarget.compute, derivedDirtyTarget.entityId],
        set: { op: "update", columns: ["labelNutrition"] },
      });
    const editPortion = (grams: number) =>
      getDb(ctx.db)
        .update(mealRecipePortion)
        .set({ amountValue: grams })
        .where(eq(mealRecipePortion.id, portion!.id));
    await editPortion(50);
    const edited = await overview();
    expect(edited.nutritionStale).toBeUndefined();
    expect(edited.series.at(-1)).toMatchObject({ intakeKcal: 205 });
    const [editedCache] = await cached();
    expect(editedCache?.payload?.kcal).toBe(205);

    await markRecipesStale(ctx.db, [recipe.id]);
    await editPortion(100);
    const stale = await overview();
    expect(stale.nutritionStale).toBe(true);
    expect(stale.series.at(-1)).toMatchObject({ intakeKcal: 410 });
    expect((await cached())[0]?.stamp).toBe(editedCache?.stamp);

    await publish(520);
    expect(await read()).toMatchObject({ intakeKcal: 520 });
    expect((await cached())[0]?.stamp).not.toBe(first?.stamp);
  }, 30000);

  it("keeps shared Diary reads read-only and drops an in-flight cache fill after erase", async () => {
    const { phone, owner } = await setup();
    const { day } = await seedDiary(owner.id);
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic shared member",
      kind: "member",
    });
    await seedDiary(other.id);
    const asOf = mealTargetTime(day, "dinner");
    let hydrateStarted!: () => void;
    let resumeHydration!: () => void;
    const started = new Promise<void>((resolve) => {
      hydrateStarted = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      resumeHydration = resolve;
    });
    const findFoodsBatch = async () => [null];
    const read = (
      client: { findFoodsBatch: () => Promise<null[]> },
      memberId: string = owner.shortcode,
    ) =>
      createDefaultCoachingService(ctx.db, client, {
        now: () => asOf,
      }).getOverview(phone.actorContext, {
        memberId: getCoachingOverviewInputSchema.shape.memberId.parse(memberId),
        asOfDate: day,
        rangeDays: 7,
      });
    const cached = () => getDb(ctx.db).select().from(coachingDiaryDay);

    const shared = await read({ findFoodsBatch }, other.shortcode);
    expect(shared.series.at(-1)).toMatchObject({ intakeKcal: 400 });
    expect(await cached()).toEqual([]);

    await read({ findFoodsBatch });
    expect(await cached()).toHaveLength(1);
    await getDb(ctx.db).delete(coachingDiaryDay);
    const pending = read({
      findFoodsBatch: async () => {
        hydrateStarted();
        await resume;
        return [null];
      },
    });
    await Promise.race([
      started,
      pending.then(() => {
        throw new Error("Expected cache hydration to start");
      }),
    ]);
    try {
      await disconnectHealth(phone, true);
    } finally {
      resumeHydration();
    }
    await pending;
    expect(await cached()).toEqual([]);
  }, 30000);

  it("rejects a check-in whose proposal read Health evidence before erase", async () => {
    const { phone, owner, batch } = await setup();
    await uploadHealth(phone, batch);
    const now = () => householdDateTime("2026-01-02");
    const actor = phone.actorContext;
    const defaultService = createDefaultCoachingService(
      ctx.db,
      phone.usdaClient,
      { now },
    );
    await defaultService.saveProgram(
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
    const repo = createPostgresCoachingRepository(ctx.db);
    const upsert = vi
      .spyOn(repo, "upsertCheckIn")
      .mockImplementationOnce(async (input, revision) => {
        expect(input.proposal.trendWeightKg).toBe(71);
        await disconnectHealth(phone, true);
        return createPostgresCoachingRepository(ctx.db).upsertCheckIn(
          input,
          revision,
        );
      });
    const service = createCoachingService({
      repo,
      now,
      isHealthConnected: async () => true,
      requireHealthAccess: async () => {},
      getHealthWeights: (memberId, from, to) =>
        getHealthWeights(ctx.db, memberId, from, to),
      getNutritionRange: async () => new Map(),
    });
    await expect(
      service.decideCheckIn(actor, {
        checkInDate: "2026-01-02",
        decision: "accept",
      }),
    ).rejects.toThrow("Health evidence changed");
    expect(upsert).toHaveBeenCalledOnce();
    expect(await repo.listCheckIns(owner.id)).toEqual([]);
  });

  it("invalidates every replay when one of several food entry IDs cannot resolve", async () => {
    const { owner } = await setup();
    const { entry } = await seedDiary(owner.id);
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic second member",
      kind: "member",
    });
    await getDb(ctx.db)
      .insert(coachingReplayState)
      .values(
        [owner.id, other.id].map((memberId) => ({
          memberId,
          algorithmVersion: "fixture",
        })),
      );
    await markCoachingReplayDirtyForTables(ctx.db, [
      {
        table: "MealFoodEntry",
        ids: [entry.id, randomUUID()],
      },
    ]);
    const repo = createPostgresCoachingRepository(ctx.db);
    expect((await repo.getReplayState(owner.id))?.earliestDirtyDate).toBe(
      "0001-01-01",
    );
    expect((await repo.getReplayState(other.id))?.earliestDirtyDate).toBe(
      "0001-01-01",
    );
  });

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
    const accept = { checkInDate: "2026-01-02", decision: "accept" } as const;
    const [decision, replayedDecision] = await Promise.all([
      service.decideCheckIn(actor, accept),
      service.decideCheckIn(actor, accept),
    ]);
    expect(replayedDecision).toEqual(decision);
    expect((await service.listCheckIns(actor, { limit: 5 })).items).toEqual([
      decision,
    ]);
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
  it("serializes history commits and replaces a warm replay after benchmark-only corrections", async () => {
    const { phone, owner, batch } = await setup();
    await uploadHealth(phone, batch);
    const repo = createPostgresCoachingRepository(ctx.db);
    const service = createDefaultCoachingService(ctx.db, phone.usdaClient, {
      now: () => householdDateTime("2026-01-15"),
    });
    const input = upsertCoachingHistoryBatchInputSchema.parse({
      memberId: owner.shortcode,
      batchKey: "fixture-benchmark-1",
      source: "prior_quick",
      sourcePrecedenceRank: 50,
      dryRun: false,
      allowRestore: false,
      recompute: false,
      records: [
        {
          date: "2026-01-09",
          externalKey: "bench",
          payload: {
            kind: "trend_benchmark",
            trendWeightKg: 70,
          },
        },
      ],
    });
    const actor = phone.actorContext;
    const receipts = await Promise.all([
      service.upsertHistoryBatch(actor, input),
      service.upsertHistoryBatch(actor, input),
    ]);
    expect(receipts.filter((item) => item.replayed)).toHaveLength(1);
    const day = "2026-01-09";
    const read = () =>
      service.getOverview(actor, { asOfDate: "2026-01-15", rangeDays: 7 });
    const benchmark = async () =>
      (await read()).series.find((row) => row.date === day)?.benchmarks;
    expect(await benchmark()).toMatchObject({ trendWeightKg: 70 });
    const before = await repo.getReplayState(owner.id);
    expect(before?.earliestDirtyDate).toBeNull();
    await read();
    expect((await repo.getReplayState(owner.id))?.writeToken).toBe(
      before?.writeToken,
    );

    await service.upsertHistoryBatch(actor, {
      ...input,
      batchKey: "fixture-benchmark-2",
      records: [
        {
          ...input.records[0]!,
          payload: { kind: "trend_benchmark", trendWeightKg: 71 },
        },
      ],
    });
    const dirty = await repo.getReplayState(owner.id);
    expect(dirty?.earliestDirtyDate).toBe(day);
    expect(dirty?.writeToken).not.toBe(before?.writeToken);
    expect(await benchmark()).toMatchObject({ trendWeightKg: 71 });
    expect((await repo.getReplayState(owner.id))?.earliestDirtyDate).toBeNull();
  });

  it("pages stored Coaching history in descending date and ascending identity order", async () => {
    const { phone, owner } = await setup();
    const service = createDefaultCoachingService(ctx.db, phone.usdaClient);
    const actor = phone.actorContext;
    const records = [
      {
        date: "2026-01-01",
        externalKey: "older",
        payload: { kind: "trend_benchmark", trendWeightKg: 71 },
      },
      {
        date: "2026-01-02",
        externalKey: "z",
        payload: { kind: "trend_benchmark", trendWeightKg: 71 },
      },
      {
        date: "2026-01-02",
        externalKey: "a",
        payload: { kind: "trend_benchmark", trendWeightKg: 71 },
      },
      {
        date: "2026-01-02",
        externalKey: "weight",
        payload: { kind: "body_measurement", weightKg: 71 },
      },
    ];
    await service.upsertHistoryBatch(
      actor,
      upsertCoachingHistoryBatchInputSchema.parse({
        memberId: owner.shortcode,
        batchKey: "history-page-order",
        source: "prior_quick",
        records,
        recompute: false,
      }),
    );
    const query = {
      memberId: owner.shortcode,
      limit: 2,
      includeDeleted: false,
    };
    const first = await service.readHistory(actor, query);
    expect(first.items.map((item) => item.externalKey)).toEqual([
      "weight",
      "a",
    ]);
    expect(first.nextCursor).toBeTruthy();
    const second = await service.readHistory(actor, {
      ...query,
      cursor: first.nextCursor!,
    });
    expect(second.items.map((item) => item.externalKey)).toEqual([
      "z",
      "older",
    ]);
    expect(second.nextCursor).toBeNull();
  });

  it("recomputes a future overview after that day closes", async () => {
    const { phone, batch, owner } = await setup();
    await uploadHealth(phone, batch);
    let now = householdDateTime("2026-01-14");
    const service = createDefaultCoachingService(ctx.db, phone.usdaClient, {
      now: () => now,
    });
    const read = () =>
      service.getOverview(phone.actorContext, {
        asOfDate: "2026-01-15",
        rangeDays: 7,
      });
    const repo = createPostgresCoachingRepository(ctx.db);
    await read();
    const open = await repo.getReplayState(owner.id);

    now = householdDateTime("2026-01-16");
    await read();
    const closed = await repo.getReplayState(owner.id);
    expect(open?.lastComputedRevision).toMatch(/\|2026-01-14$/);
    expect(closed?.lastComputedRevision).toMatch(/\|2026-01-16$/);
    expect(closed?.writeToken).not.toBe(open?.writeToken);
  });

  it("dirties replay for a product linked through a diary ingredient", async () => {
    const { owner } = await setup();
    const { day, linkedProduct } = await seedDiary(owner.id);
    const db = getDb(ctx.db);
    await db.execute(sql`INSERT INTO "CoachingReplayState" ("memberId", "algorithmVersion")
                         VALUES (${owner.id}, 'fixture')`);
    const repo = createPostgresCoachingRepository(ctx.db);
    expect(
      await markCoachingReplayDirtyForTables(ctx.db, [
        { table: "Product", ids: [linkedProduct.id] },
      ]),
    ).toBe(true);
    expect((await repo.getReplayState(owner.id))?.earliestDirtyDate).toBe(day);
  });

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
  it("lets the same connection drop types but not add them", async () => {
    const { phone, batch } = await setup();
    const { generation } = batch;
    const [empty, kept] = [
      "HKQuantityTypeIdentifierStepCount",
      "HKQuantityTypeIdentifierHeartRate",
    ];
    const reconnected = randomUUID();
    await expect(
      connectHealth(phone, { generation, types: [type, kept] }),
    ).rejects.toThrow("authorized Health connection");
    await connectHealth(phone, {
      generation: reconnected,
      types: [type, empty, kept],
    });
    await uploadHealth(phone, { ...batch, generation: reconnected });
    for (const other of [empty, kept])
      await uploadHealth(phone, {
        ...batch,
        generation: reconnected,
        type: other,
        samples: [],
      });
    const reportTime = "2026-01-03T19:00:00.000Z";
    await uploadHealth(phone, {
      generation: reconnected,
      checks: [],
      run: {
        phase: "history",
        startedAt: reportTime,
        typesPlanned: 2,
        typesDone: 0,
        historyComplete: 0,
        historyTotal: 2,
        samples: 0,
        deletions: 0,
        samplesPerSecond: null,
        etaLowSeconds: null,
        etaHighSeconds: null,
        etaIsLowerBound: false,
        active: [kept],
        next: empty,
        pausedReason: null,
        nextRetryAt: null,
        lastSuccessAt: null,
      },
    });
    await connectHealth(phone, {
      generation: reconnected,
      types: [type, kept, type],
    });
    const status = await healthStatus(phone);
    expect(status.generation).toBe(reconnected);
    expect(status.types).toEqual([type, kept]);
    expect(status.run).toBeNull();
    expect(status.reportedAt).toBeNull();
    expect(
      new Map(status.coverage.map((row) => [row.type, row.complete])),
    ).toEqual(
      new Map([
        [type, true],
        [kept, true],
      ]),
    );
    await expect(
      uploadHealth(phone, {
        ...batch,
        generation: reconnected,
        type: empty,
        samples: [],
      }),
    ).rejects.toThrow("authorized Health connection");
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
    const run = {
      phase: "history" as const,
      startedAt: time,
      typesPlanned: 2,
      typesDone: 1,
      historyComplete: 1,
      historyTotal: 2,
      samples: 4,
      deletions: 0,
      samplesPerSecond: 2,
      etaLowSeconds: 30,
      etaHighSeconds: 120,
      etaIsLowerBound: false,
      active: [activity],
      next: null,
      pausedReason: null,
      nextRetryAt: null,
      lastSuccessAt: time,
    };
    await uploadHealth(phone, { generation, checks: [], run });
    const reported = await healthStatus(phone);
    expect(reported.run).toEqual(run);
    expect(reported.reportedAt).not.toBeNull();
    await expect(
      uploadHealth(phone, {
        generation,
        checks: [],
        run: { ...run, active: ["HKQuantityTypeIdentifierStepCount"] },
      }),
    ).rejects.toThrow("authorized Health connection");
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
    expect(
      (await healthSeries(ctx.db, owner.id, { type, days: 2 }, "2026-01-01"))
        .points,
    ).toEqual([{ day: "2026-01-01", value: 70 }]);
    const first = await browseHealth(ctx.db, owner.id, { type, limit: 1 });
    expect(first.nextCursor).toBeTruthy();
    const next = await browseHealth(ctx.db, owner.id, {
      type,
      limit: 1,
      cursor: first.nextCursor ?? undefined,
    });
    expect(first.samples.map((sample) => sample.uuid)).toHaveLength(1);
    expect(next.samples.map((sample) => sample.uuid)).toHaveLength(1);
    expect([first.samples[0]!.uuid, next.samples[0]!.uuid]).toEqual(
      [record.uuid, original.uuid].sort().reverse(),
    );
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
  it("browses overlapping intervals without changing start-bounded browseHealth semantics", async () => {
    const { phone, owner } = await setup();
    const sleepType = "HKCategoryTypeIdentifierSleepAnalysis";
    const generation = randomUUID();
    await connectHealth(phone, { types: [sleepType], generation });
    const straddleStart = randomUUID();
    const insideRem = randomUUID();
    const insideAwake = randomUUID();
    const touchingBefore = randomUUID();
    const touchingAfter = randomUUID();
    const straddleEnd = randomUUID();
    const sleepSample = (
      uuid: string,
      start: string,
      end: string,
      label: string,
    ) => ({
      uuid,
      start,
      end,
      label,
      source: "Test Watch",
      unit: null,
      value: null,
      detail: "{}",
      parts: 0,
    });
    await uploadHealth(phone, {
      generation,
      type: sleepType,
      complete: true,
      deleted: [],
      samples: [
        // 17:45 -> 18:15 PDT on 2030-03-14 (straddles 18:00 start bound)
        sleepSample(
          straddleStart,
          "2030-03-15T00:45:00.000Z",
          "2030-03-15T01:15:00.000Z",
          "asleepCore",
        ),
        // Inside window
        sleepSample(
          insideRem,
          "2030-03-15T05:00:00.000Z",
          "2030-03-15T06:00:00.000Z",
          "asleepREM",
        ),
        // Awake inside window
        sleepSample(
          insideAwake,
          "2030-03-15T06:00:00.000Z",
          "2030-03-15T06:15:00.000Z",
          "awake",
        ),
        // Ends at exact start bound -> 0 overlap
        sleepSample(
          touchingBefore,
          "2030-03-15T00:00:00.000Z",
          "2030-03-15T01:00:00.000Z",
          "asleepCore",
        ),
        // Starts at exact end bound -> 0 overlap
        sleepSample(
          touchingAfter,
          "2030-03-16T01:00:00.000Z",
          "2030-03-16T02:00:00.000Z",
          "asleepCore",
        ),
        // 17:45 -> 18:15 PDT on 2030-03-15 (straddles 18:00 end bound)
        sleepSample(
          straddleEnd,
          "2030-03-16T00:45:00.000Z",
          "2030-03-16T01:15:00.000Z",
          "asleepDeep",
        ),
      ],
    });

    const from = "2030-03-15T01:00:00.000Z";
    const before = "2030-03-16T01:00:00.000Z";

    // Existing browseHealth remains strictly start-bounded: omits straddleStart.
    const startBounded = await browseHealth(ctx.db, owner.id, {
      type: sleepType,
      from,
      before,
      limit: 20,
    });
    expect(startBounded.samples.map((s) => s.uuid)).toEqual([
      straddleEnd,
      insideAwake,
      insideRem,
    ]);

    // browseOverlappingHealth includes both straddling intervals and excludes touching bounds.
    const overlap = {
      type: sleepType,
      from,
      before,
      labels: ["asleepREM", "asleepDeep", "asleepCore", "asleepUnspecified"],
    };
    const asleepPage = await browseOverlappingHealth(ctx.db, owner.id, {
      ...overlap,
      limit: 20,
    });
    expect(asleepPage.samples.map((s) => s.uuid)).toEqual([
      straddleEnd,
      insideRem,
      straddleStart,
    ]);
    expect(asleepPage.nextCursor).toBeNull();

    // Cursor pagination works over overlapping results.
    const paged1 = await browseOverlappingHealth(ctx.db, owner.id, {
      ...overlap,
      limit: 2,
    });
    expect(paged1.samples.map((s) => s.uuid)).toEqual([straddleEnd, insideRem]);
    expect(paged1.nextCursor).toBeTruthy();
    const paged2 = await browseOverlappingHealth(ctx.db, owner.id, {
      ...overlap,
      limit: 2,
      cursor: paged1.nextCursor ?? undefined,
    });
    expect(paged2.samples.map((s) => s.uuid)).toEqual([straddleStart]);
    expect(paged2.nextCursor).toBeNull();

    // Empty/inverted range returns empty immediately.
    const inverted = await browseOverlappingHealth(ctx.db, owner.id, {
      type: sleepType,
      from: before,
      before: from,
      limit: 10,
    });
    expect(inverted).toEqual({ nextCursor: null, samples: [] });
  });
  it("averages heart rate over asleep time only, weighting devices by time", async () => {
    const { phone, owner } = await setup();
    const heartRate = "HKQuantityTypeIdentifierHeartRate";
    const generation = randomUUID();
    await connectHealth(phone, { types: [heartRate], generation });
    const at = (time: string, value: number, source = "Test Ring") => ({
      uuid: randomUUID(),
      start: `2030-01-15T${time}.000Z`,
      end: `2030-01-15T${time}.000Z`,
      source,
      unit: "count/min",
      value,
      detail: "{}",
      parts: 0,
    });
    await uploadHealth(phone, {
      generation,
      type: heartRate,
      complete: true,
      deleted: [],
      samples: [
        at("08:00:00", 50),
        // Both devices cover this bin, but the watch samples more frequently.
        at("08:08:00", 52),
        at("08:05:00", 70, "Test Watch"),
        at("08:06:00", 70, "Test Watch"),
        at("08:07:00", 70, "Test Watch"),
        // Awake gap, then the exclusive end of the last interval.
        at("08:15:00", 120),
        at("08:30:00", 60),
        at("08:40:00", 130),
      ],
    });
    const day = "2030-01-15";
    const interval = (wakeDate: string, start: string, end: string) => ({
      wakeDate,
      start: new Date(`${wakeDate}T${start}:00.000Z`),
      end: new Date(`${wakeDate}T${end}:00.000Z`),
    });
    const result = await readSleepingHeartRate(ctx.db, owner.id, [
      interval(day, "08:00", "08:10"),
      interval(day, "08:30", "08:40"),
      interval("2030-01-16", "08:00", "09:00"),
    ]);
    expect([...result]).toEqual([[day, 57]]);
    expect(await readSleepingHeartRate(ctx.db, owner.id, [])).toEqual(
      new Map(),
    );
  });

  it("rejects stale consent, missing devices, unselected types and delegated Pi runs while admitting member MCP sessions", async () => {
    const { phone, owner, batch } = await setup();
    await expect(
      uploadHealth({ ...phone, actorContext: ctx.actor }, batch),
    ).rejects.toThrow("authorized Health connection");
    await expect(
      uploadHealth(phone, { ...batch, type: "Unavailable" }),
    ).rejects.toThrow("authorized Health connection");
    const oauthMcp = {
      ...ctx.actor,
      channel: "mcp" as const,
      oauthClientId: "fixture-client",
      agentId: "member-session:fixture-client",
    };
    const apiKeyMcp = {
      ...ctx.actor,
      channel: "mcp" as const,
      agentId: "member-session:fixture-key",
    };
    await requireHealthAccess(ctx.db, oauthMcp, owner.id, "read");
    await requireHealthAccess(ctx.db, oauthMcp, owner.id, "history");
    await requireHealthAccess(ctx.db, apiKeyMcp, owner.id, "read");
    await requireHealthAccess(ctx.db, apiKeyMcp, owner.id, "history");
    await expect(
      requireHealthAccess(
        ctx.db,
        { ...oauthMcp, agentId: "pi:test" },
        owner.id,
        "read",
      ),
    ).rejects.toThrow("authorized Health connection");
    await expect(
      requireHealthAccess(
        ctx.db,
        { ...ctx.actor, channel: "system" },
        owner.id,
        "read",
      ),
    ).rejects.toThrow("authorized Health connection");
    await uploadHealth(phone, batch);
    await disconnectHealth(phone, false);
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
  it("stores shared text once, returns each detail unchanged and erases everything", async () => {
    const { phone, owner, batch, record } = await setup();
    const client = getDb(ctx.db);
    const shared =
      '"sampleType":"HKQuantityTypeIdentifierBodyMass","sourceRevision":{"version":"1"}';
    const samples = [
      { ...record, detail: `{"count":1,${shared}}` },
      {
        ...record,
        uuid: randomUUID(),
        detail: `{"count":3,"metadata":{"note":"é"},${shared}}`,
      },
      { ...record, uuid: randomUUID(), detail: "{ }" },
    ];
    await uploadHealth(phone, { ...batch, samples });
    const origins = () => client.select().from(healthOrigin);
    expect((await origins()).map((row) => row.envelope).sort()).toEqual(
      [`{${shared}}`, "{}"].sort(),
    );
    const detail = (uuid: string) =>
      healthDetail(ctx.db, owner.id, { type, uuid, index: 0 });
    for (const sample of samples)
      expect((await detail(sample.uuid)).data).toBe(sample.detail);

    const before = await client.select().from(healthReading);
    const next = `{"count":1,"sourceRevision":{"version":"2"}}`;
    await uploadHealth(phone, {
      ...batch,
      samples: [{ ...samples[0]!, detail: next }, ...samples.slice(1)],
    });
    expect((await detail(record.uuid)).data).toBe(next);
    expect(await origins()).toHaveLength(3);
    expect(await client.select().from(healthReading)).toHaveLength(
      before.length,
    );

    await uploadHealth(phone, {
      generation: batch.generation,
      type,
      uuid: randomUUID(),
      index: 0,
      data: "{",
    });
    expect(await client.select().from(healthReadingPart)).toHaveLength(1);
    await disconnectHealth(phone, true);
    for (const table of [
      healthStream,
      healthOrigin,
      healthReading,
      healthReadingPart,
    ])
      expect(await client.select().from(table)).toEqual([]);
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

  it("pages microsecond-separated HealthReading rows in the same millisecond with zero skips", async () => {
    const { phone, owner, batch } = await setup();
    const idHigh = "00000000-0000-4000-8000-000000000003";
    const idMid = "00000000-0000-4000-8000-000000000002";
    const idLow = "00000000-0000-4000-8000-000000000001";

    // Seed stream + origin via a normal upload, then pin exact microsecond starts.
    await uploadHealth(phone, {
      ...batch,
      samples: [
        {
          uuid: idHigh,
          start: "2026-05-01T12:00:00.123Z",
          end: "2026-05-01T12:00:00.123Z",
          source: "Watch",
          unit: "count/min",
          value: 71,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: idMid,
          start: "2026-05-01T12:00:00.123Z",
          end: "2026-05-01T12:00:00.123Z",
          source: "Watch",
          unit: "count/min",
          value: 72,
          detail: "{}",
          parts: 0,
        },
        {
          uuid: idLow,
          start: "2026-05-01T12:00:00.123Z",
          end: "2026-05-01T12:00:00.123Z",
          source: "Watch",
          unit: "count/min",
          value: 73,
          detail: "{}",
          parts: 0,
        },
      ],
    });

    const client = getDb(ctx.db);
    await client.execute(sql`
      UPDATE "HealthReading"
      SET start = CASE uuid
        WHEN ${idHigh}::uuid THEN '2026-05-01T12:00:00.123789'::timestamp
        WHEN ${idMid}::uuid  THEN '2026-05-01T12:00:00.123456'::timestamp
        WHEN ${idLow}::uuid  THEN '2026-05-01T12:00:00.123456'::timestamp
      END
      WHERE uuid IN (${idHigh}::uuid, ${idMid}::uuid, ${idLow}::uuid)
    `);

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i++) {
      const page = await browseHealth(ctx.db, owner.id, {
        type,
        limit: 1,
        cursor,
      });
      for (const sample of page.samples) {
        expect(sample.start).toBe("2026-05-01T12:00:00.123Z");
        seen.push(sample.uuid);
      }
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }

    expect(seen).toEqual([idHigh, idMid, idLow]);
  });
});
