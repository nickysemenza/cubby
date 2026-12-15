import { buildActorContext } from "@cubby/schemas/context";
import { diaryLogInput } from "@cubby/schemas/diary";
import { parseShortcodeFor, userId } from "@cubby/schemas/identifiers";
import { count, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  historicalMealBatchInput,
  historicalMealBatchOut,
} from "~/contracts/historical-meal.schemas";
import { HOUSEHOLD_TIMEZONE, householdLocalDate } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import {
  healthClientGrant,
  meal,
  product as catalogProduct,
  mealFoodEntry,
  mealRecipePortion,
  mealSourceReceipt,
} from "~/server/db/schema";
import { logDiaryFoodsTx } from "~/server/domains/diary/repo/move";
import { requireHealthAccess } from "~/server/domains/health/repo/archive";
import { currentMemberLedgerParty } from "~/server/domains/ledger-party/repo/current-member-party";
import { setMemberLoginParty } from "~/server/domains/ledger-party/repo/member-login";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { createMcpServer } from "~/server/mcp/server";
import {
  callMcpTool,
  kernelRequestContext,
} from "~/server/testing/mcp-test-utils";
import {
  createProductFixture,
  createRecipeFixture,
  makeProductInput,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { removeMealFood, saveMealFood } from "./food";
import { historicalMealBatch } from "./historical-meal-batch";

describe("historical Meal batches", () => {
  const ctx = withTestDb();
  const date = "2026-01-19";
  const source = "fixture-diary";
  const seedMember = async (name: string) =>
    parseShortcodeFor(
      "ledgerParty",
      (
        await insertFieldsFixture(ctx.db, "ledgerParty", {
          kind: "member",
          name,
        })
      ).shortcode,
    );
  const owner = async () => {
    const member = await seedMember("Fixture owner");
    await setMemberLoginParty(ctx.db, ctx.actor.userId, member, ctx.actor);
    return (await currentMemberLedgerParty(ctx.db, ctx.actor))!;
  };
  const manual = (rowKey: string) => ({
    rowKey,
    evidence: {
      label: "Fixture toast",
      sourceTime: "07:31:00",
      nutrients: { kcal: 66, fat: 0 },
      evidence: "fixture export, January",
    },
    food: {
      sourceKind: "manual" as const,
      amount: { value: 1, unit: "slice" },
    },
  });
  const batch = (
    memberId: Awaited<ReturnType<typeof seedMember>>,
    rows: unknown[],
    slot = {},
  ) =>
    historicalMealBatchInput.parse({
      memberId,
      source,
      slots: [{ date, mealType: "breakfast", rows, ...slot }],
    });
  const run = (
    input: ReturnType<typeof batch>,
    token?: string,
    actor = ctx.actor,
  ) =>
    historicalMealBatch(
      ctx.db,
      actor,
      input,
      createTestRequestContext(ctx.db).usdaClient,
      token,
    );
  const tableRows = () => getDb(ctx.db).select().from(mealSourceReceipt);

  it("previews and applies through MCP, coalesces identical servings, and returns attribution on daily intake and evidence in authorized preview", async () => {
    const memberId = (await owner()).shortcode;
    const recipe = await createRecipeFixture(
      ctx.db,
      makeRecipeInput({ name: "Fixture soup" }),
      ctx.actor,
    );
    const recipeRow = {
      rowKey: "soup-1",
      evidence: {
        ...manual("soup-1").evidence,
        label: "Source soup",
        sourceTime: "07:40:21.123",
      },
      food: {
        sourceKind: "recipe",
        recipeId: recipe.id,
        amount: { value: 1, unit: "serving" },
      },
    };
    const input = batch(memberId, [
      manual("toast-1"),
      manual("toast-2"),
      recipeRow,
      { ...recipeRow, rowKey: "soup-2" },
    ]);
    const kernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const call = async (
      tool: "nutrition" | "nutrition_read",
      action: string,
      input: Record<string, unknown>,
    ) => {
      const result = await callMcpTool(
        createMcpServer(),
        tool,
        { action, input },
        kernelRequestContext(kernel),
        { entityKernel: kernel },
      );
      if (result.isError) throw new Error(JSON.stringify(result));
      return result.structuredContent;
    };

    const beforeMeals = await getDb(ctx.db)
      .select({ count: count() })
      .from(meal);
    const preview = historicalMealBatchOut.parse(
      await call("nutrition_read", "preview_historical_batch", input),
    );
    expect(preview.slots[0]?.rows.map((row) => row.status)).toEqual(
      Array(4).fill("ready"),
    );
    expect(await tableRows()).toHaveLength(0);
    expect(await getDb(ctx.db).select({ count: count() }).from(meal)).toEqual(
      beforeMeals,
    );
    const apply = { ...input, previewToken: preview.previewToken };
    const applied = historicalMealBatchOut.parse(
      await call("nutrition", "apply_historical_batch", apply),
    );
    expect(new Set(applied.slots[0]?.rows.map((row) => row.mealId))).toEqual(
      new Set([applied.slots[0]?.targetMealId]),
    );
    expect(applied.slots[0]?.rows.map((row) => row.status)).toEqual(
      Array(4).fill("applied"),
    );
    const retry = await run(input, preview.previewToken);
    expect(retry.slots[0]?.rows.map((row) => row.status)).toEqual(
      Array(4).fill("already_applied"),
    );
    expect(await tableRows()).toHaveLength(4);
    const portions = await getDb(ctx.db).select().from(mealRecipePortion);
    expect(portions).toHaveLength(2);
    expect(new Set(portions.map((portion) => portion.mealRecipeId)).size).toBe(
      2,
    );
    expect(portions[0]?.confirmedAt?.toISOString()).toBe(
      "2026-01-19T15:40:21.123Z",
    );
    const daily = await call("nutrition_read", "daily_intake", {
      date,
      partyId: memberId,
      includeFoods: true,
    });
    expect(daily).toMatchObject({
      meals: [
        {
          foods: expect.arrayContaining([
            expect.objectContaining({
              intakeState: "logged",
              provenance: { kind: "historical_import" },
            }),
            expect.objectContaining({
              intakeState: "logged",
              sourceKind: "recipe",
              provenance: { kind: "historical_import" },
            }),
          ]),
        },
      ],
    });
    expect(JSON.stringify(daily)).not.toContain(
      manual("toast-1").evidence.evidence,
    );
    expect(retry.slots[0]?.rows[0]?.recordedEvidence).toBeUndefined();
    expect((await run(input)).slots[0]?.rows[0]?.recordedEvidence).toEqual({
      source,
      rowKey: "toast-1",
      ...manual("toast-1").evidence,
    });

    const other = await seedMember("New eater");
    const receipt = (await tableRows()).find(
      (item) => item.rowKey === "toast-1",
    )!;
    await saveMealFood(
      ctx.db,
      {
        id: receipt.foodId!,
        mealId: applied.slots[0]!.targetMealId!,
        ledgerPartyId: other,
        sourceKind: "manual",
        name: "Fixture toast",
        nutrients: { kcal: 66 },
        isEstimate: false,
      },
      ctx.actor,
    );
    const reassigned = await call("nutrition_read", "daily_intake", {
      date,
      partyId: other,
      includeFoods: true,
    });
    expect(JSON.stringify(reassigned)).toContain("Fixture toast");
    expect(JSON.stringify(reassigned)).not.toContain("historical_import");
  }, 90_000);

  it("blocks changed input, edited entries, deleted entries, and key reuse within one member", async () => {
    const memberId = (await owner()).shortcode;
    const input = batch(memberId, [manual("stable")]);
    const preview = await run(input);
    const applied = await run(input, preview.previewToken);
    const mealId = applied.slots[0]!.targetMealId!;
    const changed = batch(memberId, [
      {
        ...manual("stable"),
        evidence: { ...manual("stable").evidence, nutrients: { kcal: 67 } },
      },
    ]);
    expect((await run(changed)).slots[0]?.rows[0]?.status).toBe(
      "changed_source",
    );
    const [receipt] = await tableRows();
    await saveMealFood(
      ctx.db,
      {
        id: receipt!.foodId!,
        mealId,
        ledgerPartyId: memberId,
        sourceKind: "manual",
        name: "Edited fixture toast",
        nutrients: { kcal: 67 },
        isEstimate: false,
      },
      ctx.actor,
    );
    expect(
      (await run(input, preview.previewToken)).slots[0]?.rows[0]?.status,
    ).toBe("changed_entry");
    await removeMealFood(ctx.db, { id: receipt!.foodId!, mealId }, ctx.actor);
    expect(
      (await run(input, preview.previewToken)).slots[0]?.rows[0]?.status,
    ).toBe("deleted_entry");
    const other = await seedMember("Other eater");
    await expect(run(batch(other, [manual("stable")]))).rejects.toThrow(
      "authorized Health connection",
    );
    expect(() => batch(memberId, [manual("repeat"), manual("repeat")])).toThrow(
      /unique/u,
    );
  });

  it("resolves exact external IDs and appends a reviewed new row to the prior source meal", async () => {
    const memberId = (await owner()).shortcode;
    const identifier = {
      source: "gtin",
      kind: "gtin_14" as const,
      externalId: "02900000000018",
    };
    const product = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Fixture granola",
        externalIds: [identifier],
        labelNutrition: {
          servingGrams: 20,
          nutrients: { kcal: 100 },
          source: "Fixture label",
        },
      }),
      ctx.actor,
    );
    const row = {
      ...manual("granola"),
      food: {
        sourceKind: "productExternalId",
        identifier,
        amount: { value: 10, unit: "g" },
      },
    };
    const invalid = batch(memberId, [
      row,
      {
        ...row,
        rowKey: "unknown",
        food: {
          ...row.food,
          identifier: { ...identifier, externalId: "02900000000025" },
        },
      },
    ]);
    const invalidPreview = await run(invalid);
    expect(invalidPreview.slots[0]?.rows.map((row) => row.status)).toEqual([
      "ready",
      "invalid_reference",
    ]);
    expect((await run(invalid, invalidPreview.previewToken)).outcome).toBe(
      "blocked",
    );
    expect(await tableRows()).toHaveLength(0);
    const input = batch(memberId, [row]);
    const preview = await run(input);
    expect(preview.slots[0]?.rows[0]?.reference).toEqual({
      sourceKind: "product",
      id: product.id,
      name: "Fixture granola",
    });
    expect(
      preview.slots[0]?.rows[0]?.contribution?.nutrition.kcal,
    ).toMatchObject({
      status: "complete",
      lower: 50,
    });
    await getDb(ctx.db)
      .update(catalogProduct)
      .set({
        labelNutrition: {
          servingGrams: 20,
          nutrients: { kcal: 120 },
          source: "Fixture label",
        },
      })
      .where(eq(catalogProduct.shortcode, product.id));
    const stale = await run(input, preview.previewToken);
    expect(stale.outcome).toBe("stale_preview");
    expect(stale.slots[0]?.rows[0]?.contribution?.nutrition.kcal).toMatchObject(
      {
        status: "complete",
        lower: 60,
      },
    );
    expect(await tableRows()).toHaveLength(0);
    const applied = await run(input, stale.previewToken);
    const originalMeal = applied.slots[0]!.targetMealId;
    const append = batch(memberId, [{ ...manual("extra-1"), decision: "add" }]);
    const appendPreview = await run(append);
    expect(appendPreview.slots[0]?.targetMealId).toBe(originalMeal);
    expect(
      (await run(append, appendPreview.previewToken)).slots[0]?.targetMealId,
    ).toBe(originalMeal);
    expect((await tableRows()).map((receipt) => receipt.mealId)).toEqual(
      Array(2).fill((await tableRows())[0]?.mealId),
    );
  });

  it("serializes a concurrent Diary log and a historical apply into one empty slot", async () => {
    const memberId = (await owner()).shortcode;
    const input = batch(memberId, [manual("historical")]);
    for (const source of [
      "healthkit",
      "apple-health-dietary",
      "health-mirror",
    ]) {
      expect(
        historicalMealBatchInput.safeParse({ ...input, source }).success,
      ).toBe(false);
    }
    const preview = await run(input);
    const current = diaryLogInput.parse({
      date,
      mealType: "breakfast",
      entries: [
        {
          ledgerPartyId: memberId,
          sourceKind: "manual",
          name: "Fixture cereal",
          nutrients: { kcal: 110 },
          amount: null,
          isEstimate: false,
        },
      ],
    });
    const [history, logged] = await Promise.all([
      run(input, preview.previewToken),
      withTransaction(ctx.db, (tx) => logDiaryFoodsTx(tx, current, ctx.actor)),
    ]);
    // When Diary wins, the import must return for review. When the import
    // wins, the Diary log must append to its meal.
    expect(["applied", "blocked"]).toContain(history.outcome);
    const db = getDb(ctx.db);
    const meals = await db
      .select({ shortcode: meal.shortcode })
      .from(meal)
      .where(eq(meal.date, date));
    expect(meals).toEqual([{ shortcode: logged.mealId }]);
    expect(await tableRows()).toHaveLength(
      history.outcome === "applied" ? 1 : 0,
    );
    expect(
      await db.select({ id: mealFoodEntry.id }).from(mealFoodEntry),
    ).toHaveLength(history.outcome === "applied" ? 2 : 1);
    expect(history.slots[0]?.rows[0]?.status).toBe(
      history.outcome === "blocked" ? "overlap" : "applied",
    );
  });

  it("requires review for overlap and rejects a stale preview without touching plans or other eaters", async () => {
    const memberId = (await owner()).shortcode;
    const other = await seedMember("Other slot eater");
    const input = batch(memberId, [manual("new-row")]);
    const before = await run(input);
    const planned = await insertFieldsFixture(ctx.db, "meal", {
      date,
      mealType: "breakfast",
      name: "Fixture plan",
    });
    const mealId = parseShortcodeFor("meal", planned.shortcode);
    await saveMealFood(
      ctx.db,
      {
        mealId,
        ledgerPartyId: other,
        sourceKind: "manual",
        name: "Fixture shared plan",
        nutrients: { kcal: 1 },
        isEstimate: false,
        intakeIntent: "planned",
      },
      ctx.actor,
    );
    const overlap = await run(input, before.previewToken);
    expect(overlap).toMatchObject({
      outcome: "blocked",
      slots: [
        {
          existing: [
            {
              mealId,
              canAppend: false,
              hasOtherEaters: true,
              hasPlansOrSharedPreparation: true,
            },
          ],
          rows: [{ status: "overlap" }],
        },
      ],
    });
    const add = { ...manual("new-row"), decision: "add" };
    const unsafeTarget = await run(
      batch(memberId, [add], { targetMealId: mealId }),
    );
    expect(unsafeTarget.slots[0]?.rows[0]?.status).toBe("ineligible_meal");
    const authorized = batch(memberId, [add]);
    const reviewed = await run(authorized);
    const [entry] = await getDb(ctx.db)
      .select()
      .from(mealFoodEntry)
      .where(eq(mealFoodEntry.mealId, planned.id));
    await saveMealFood(
      ctx.db,
      {
        id: entry!.id,
        mealId,
        ledgerPartyId: other,
        sourceKind: "manual",
        name: "Fixture revised plan",
        nutrients: { kcal: 9 },
        isEstimate: false,
        intakeIntent: "planned",
      },
      ctx.actor,
    );
    expect((await run(authorized, reviewed.previewToken)).outcome).toBe(
      "stale_preview",
    );
    expect(await tableRows()).toHaveLength(0);
    const refreshed = await run(authorized);
    expect(
      (await run(authorized, refreshed.previewToken)).slots[0]?.targetMealId,
    ).not.toBe(mealId);
    expect(
      await getDb(ctx.db)
        .select()
        .from(mealFoodEntry)
        .where(eq(mealFoodEntry.mealId, planned.id)),
    ).toMatchObject([
      { id: entry!.id, intakeIntent: "planned", nutrients: { kcal: 9 } },
    ]);
  });
  it("rechecks the owner's history grant on preview, apply and keyed retry", async () => {
    const member = await owner();
    const client = "test-history-client";
    const actor = buildActorContext(ctx.actor.userId, "mcp", {
      oauthClientId: client,
      agentId: `member-session:${client}`,
    });
    const input = batch(member.shortcode, [manual("granted")]);
    const other = await seedMember("Other fixture member");
    const otherInput = batch(other, [manual("private")]);
    const request = createTestRequestContext(ctx.db, {
      auth: { userId: ctx.actor.userId },
      headers: new Headers({ "Idempotency-Key": "fixture-history-retry" }),
    });
    const kernel = entityKernelContextSchema.parse({
      ...request,
      actorContext: actor,
    });
    const call = (
      tool: "nutrition" | "nutrition_read",
      action: string,
      value: Record<string, unknown>,
    ) =>
      callMcpTool(
        createMcpServer(),
        tool,
        { action, input: value },
        {
          ...kernelRequestContext(kernel),
          headers: request.headers,
        },
        { entityKernel: kernel },
      );

    const preview = await run(input);
    const apply = { ...input, previewToken: preview.previewToken };
    await expect(run(input, undefined, actor)).rejects.toThrow(
      "authorized Health connection",
    );
    await getDb(ctx.db).insert(healthClientGrant).values({
      memberId: member.id,
      client,
      read: true,
      history: false,
    });
    expect(
      (await call("nutrition_read", "preview_historical_batch", input)).isError,
    ).toBe(true);
    expect(
      (await call("nutrition", "apply_historical_batch", apply)).isError,
    ).toBe(true);
    await getDb(ctx.db).update(healthClientGrant).set({ history: true });
    // A second connection cannot acquire a revocation lock until commit.
    const revocable = () =>
      getDb(ctx.db)
        .select({ client: healthClientGrant.client })
        .from(healthClientGrant)
        .for("update", { skipLocked: true });
    await withTransaction(ctx.db, async (tx) => {
      await requireHealthAccess(
        databaseForTransaction(tx),
        actor,
        member.id,
        "history",
        { lockGrant: true },
      );
      expect(await revocable()).toEqual([]);
    });
    expect(await revocable()).toEqual([{ client }]);
    await expect(run(otherInput, undefined, actor)).rejects.toThrow(
      "authorized Health connection",
    );
    await expect(run(otherInput, preview.previewToken, actor)).rejects.toThrow(
      "authorized Health connection",
    );
    expect(
      (await call("nutrition_read", "preview_historical_batch", input)).isError,
    ).not.toBe(true);
    const applied = await call("nutrition", "apply_historical_batch", apply);
    expect(applied.structuredContent).toMatchObject({ outcome: "applied" });
    const retry = await call("nutrition", "apply_historical_batch", apply);
    expect(retry.structuredContent).toMatchObject({
      outcome: "applied",
      slots: [{ rows: [{ status: "already_applied" }] }],
    });
    await getDb(ctx.db).delete(healthClientGrant);
    expect(
      (await call("nutrition", "apply_historical_batch", apply)).isError,
    ).toBe(true);
    expect(
      (await call("nutrition_read", "preview_historical_batch", input)).isError,
    ).toBe(true);
    expect(await tableRows()).toHaveLength(1);
  });

  it("serializes competing previews for the same slot across sources and eaters", async () => {
    const member = await owner();
    const otherUser = userId.parse("fixture-second-meal-login");
    await getDb(ctx.db).insert(user).values({
      id: otherUser,
      name: "Fixture second user",
      email: "second-meal@example.com",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const otherMember = await seedMember("Fixture second eater");
    await setMemberLoginParty(ctx.db, otherUser, otherMember, ctx.actor);
    const otherActor = buildActorContext(otherUser);
    const first = batch(member.shortcode, [
      { ...manual("first"), decision: "add" },
    ]);
    const second = {
      ...batch(otherMember, [{ ...manual("second"), decision: "add" }]),
      source: "fixture-second-source",
    };
    const [previewFirst, previewSecond] = await Promise.all([
      run(first),
      run(second, undefined, otherActor),
    ]);
    const outcomes = await Promise.all([
      run(first, previewFirst.previewToken),
      run(second, previewSecond.previewToken, otherActor),
    ]);
    expect(outcomes.map(({ outcome }) => outcome).sort()).toEqual([
      "applied",
      "stale_preview",
    ]);
    expect(await tableRows()).toHaveLength(1);
  });

  it("checks source wall times in the household zone and warns when weight is unavailable", async () => {
    const member = await owner();
    const future = new Date(Date.now() + 5 * 60_000);
    const sourceTime = new Intl.DateTimeFormat("en-GB", {
      timeZone: HOUSEHOLD_TIMEZONE,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).format(future);
    const futureInput = batch(
      member.shortcode,
      [
        {
          ...manual("future"),
          evidence: { ...manual("future").evidence, sourceTime },
        },
      ],
      { date: householdLocalDate(future) },
    );
    const preview = await run(futureInput);
    expect(preview.slots[0]?.rows[0]).toMatchObject({
      status: "future_date",
      warnings: [
        "The amount could not be converted using current catalog data.",
      ],
    });
    expect((await run(futureInput, preview.previewToken)).outcome).toBe(
      "blocked",
    );

    const gap = batch(
      member.shortcode,
      [
        {
          ...manual("dst-gap"),
          evidence: {
            ...manual("dst-gap").evidence,
            sourceTime: "2026-03-08T02:31:57",
          },
        },
      ],
      { date: "2026-03-08" },
    );
    expect((await run(gap)).slots[0]?.rows[0]?.status).toBe("invalid_time");
    const repeated = (sourceTime: string) =>
      batch(
        member.shortcode,
        [
          {
            ...manual("fall"),
            evidence: { ...manual("fall").evidence, sourceTime },
          },
        ],
        { date: "2025-11-02" },
      );
    expect((await run(repeated("01:30:00"))).slots[0]?.rows[0]?.status).toBe(
      "invalid_time",
    );
    expect(
      (await run(repeated("2025-11-02T01:30:00-08:00"))).slots[0]?.rows[0]
        ?.status,
    ).toBe("ready");
    expect(await tableRows()).toHaveLength(0);
  });
});
