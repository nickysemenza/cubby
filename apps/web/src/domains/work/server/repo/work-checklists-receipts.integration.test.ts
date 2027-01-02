import type { UsdaFoodListRow } from "@cubby/schemas/usda";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { evaluateUsdaFoodQuality } from "~/domains/usda-food/server/service/usda-quality";
import { readMemberWorkLedger } from "~/domains/work/server/service/work-ledger";
import {
  browseWorkRecords,
  readWorkRecordCounts,
  type WorkRecordsContext,
} from "~/domains/work/server/service/work-records";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { aiUsage, auditLog, qualitySnapshot } from "~/server/db/schema";
import { buildKernelContext } from "~/server/entity-kernel/reference-universe.fixtures";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";

import { readMemberWorkChecklists } from "./work-checklists";
import { readMemberWorkReceipts } from "./work-receipts";

function makeSyntheticUsdaService(
  foods: readonly UsdaFoodListRow[],
): WorkRecordsContext["usdaService"] {
  return {
    findFood: vi.fn(async () => null),
    getFoodSummaryByID: vi.fn(async () => null),
    countLinkedFoods: vi.fn(
      async () => foods.filter((food) => food.linkedProducts.length > 0).length,
    ),
    listFoods: vi.fn(
      async (_name, _dt, _sort, pagination, _fo, _dts, linkedOnly) => {
        const filtered = linkedOnly
          ? foods.filter((food) => food.linkedProducts.length > 0)
          : [...foods];
        const pageIndex = pagination?.pageIndex ?? 0;
        const pageSize = pagination?.pageSize ?? 50;
        const start = pageIndex * pageSize;
        return {
          data: filtered.slice(start, start + pageSize),
          count: filtered.length,
        };
      },
    ),
  };
}

describe("Work Checklists, Receipts, and member visibility", () => {
  const ctx = withTestDb();

  it("returns all 39 checklists including usda-food and hides other members' private emails across Work", async () => {
    const memberA = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic Member A",
      userId: ctx.actor.userId,
    });
    const memberB = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic Member B",
    });

    // Member A owns a private email with an open quality check.
    const privateEmail = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: memberA.id,
      mailboxId: "synthetic-mailbox-a",
      messageId: "synthetic-private-msg-1",
      checksum: "a".repeat(64),
      subject: "Synthetic private receipt email",
      classification: "uncertain",
      status: "pending",
    });
    const sharedProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic glass carafe",
    });
    await publishQualityFixtures(ctx.db, "email");
    await publishQualityFixtures(ctx.db, "product");

    const baseFood = {
      fdc_id: 910001,
      foodInfo: {
        data_type: "foundation_food" as const,
        description: "Synthetic oats, rolled",
      },
      brandedFoodInfo: null,
      nutritionInfo: { nutrientsPer100: { energy_kcal: 389 } },
    };
    const linkedUsda: UsdaFoodListRow = {
      ...baseFood,
      description: baseFood.foodInfo.description,
      legacyFoodInfo: null,
      portionInfoRaw: [],
      inferredUnitMappings: [],
      linkedProducts: [
        { id: sharedProduct.shortcode, name: sharedProduct.name } as never,
      ],
      dataQuality: evaluateUsdaFoodQuality({
        food: baseFood,
        release: "2026-10",
      }),
    };
    const usdaService = makeSyntheticUsdaService([linkedUsda]);

    // 1. Checklists: all 39 types including usda-food, and Member B sees 0 emails while Member A sees 1.
    const checklistsA = await readMemberWorkChecklists(
      ctx.db,
      memberA.id,
      usdaService,
    );
    const checklistsB = await readMemberWorkChecklists(
      ctx.db,
      memberB.id,
      usdaService,
    );
    expect(checklistsA.totalTypes).toBe(39);
    expect(checklistsB.totalTypes).toBe(39);

    const flatA = checklistsA.groups.flatMap((group) => group.types);
    const flatB = checklistsB.groups.flatMap((group) => group.types);
    const usdaType = flatA.find((item) => item.entity === "usda-food");
    expect(usdaType?.records).toBe(1);
    expect(usdaType?.openRecords).toBe(0);
    expect(
      usdaType?.checks
        .map((check) => check.check)
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual([
      "usda_food_nutrient_basis",
      "usda_food_release",
      "usda_food_revision",
    ]);
    expect(flatA.find((item) => item.entity === "run")?.scoreRule).toBe(
      "100 or blank",
    );
    expect(flatA.find((item) => item.entity === "product")?.scoreRule).toBe(
      "0 to 100",
    );

    const emailChecklistA = flatA.find((item) => item.entity === "email");
    const emailChecklistB = flatB.find((item) => item.entity === "email");
    expect(emailChecklistA?.records).toBe(1);
    expect(emailChecklistA?.openRecords).toBeGreaterThanOrEqual(1);
    expect(emailChecklistB?.records).toBe(0);
    expect(emailChecklistB?.openRecords).toBe(0);

    // 2. All records: Member B sees neither Member A's private email nor its count nor its score.
    const contextA: WorkRecordsContext = {
      ...buildKernelContext(ctx.db),
      usdaService,
    };
    const contextB: WorkRecordsContext = {
      ...buildKernelContext(ctx.db),
      usdaService,
    };
    const countsA = await readWorkRecordCounts(
      contextA,
      new Date(),
      memberA.id,
    );
    const countsB = await readWorkRecordCounts(
      contextB,
      new Date(),
      memberB.id,
    );
    expect(countsA.counts.email).toBe(1);
    expect(countsB.counts.email).toBe(0);

    const browseEmailB = await browseWorkRecords(
      contextB,
      { type: "email", pageIndex: 0, pageSize: 20 },
      new Date(),
      memberB.id,
    );
    expect(browseEmailB.items).toEqual([]);
    expect(browseEmailB.totalCount).toBe(0);

    const searchCodeB = await browseWorkRecords(
      contextB,
      { query: privateEmail.shortcode, pageIndex: 0, pageSize: 20 },
      new Date(),
      memberB.id,
    );
    expect(searchCodeB.items).toEqual([]);

    // 3. Work queue (ledger): Member B never sees Member A's private email.
    const queueA = await readMemberWorkLedger(ctx.db, memberA.id, {
      id: privateEmail.shortcode,
    });
    const queueB = await readMemberWorkLedger(ctx.db, memberB.id, {
      id: privateEmail.shortcode,
    });
    expect(
      queueA.items.some((item) => item.id === privateEmail.shortcode),
    ).toBe(true);
    expect(queueB.items).toEqual([]);
  });

  it("counts a shared receipt once across multiple records and omits private records from Helped", async () => {
    const memberA = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic Receipts Member A",
      userId: ctx.actor.userId,
    });
    const memberB = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic Receipts Member B",
    });

    const sharedVendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic kettle roasters",
    });
    const sharedProduct = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic electric kettle",
      brandId: sharedVendor.id,
    });
    const privateEmailA = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: memberA.id,
      mailboxId: "synthetic-mailbox-a",
      messageId: "synthetic-private-msg-2",
      checksum: "b".repeat(64),
      subject: "Synthetic private mailbox order",
      classification: "related",
      status: "completed",
    });

    // Shared system Run (ledgerPartyId: null) touches 2 shared records + 1 private Email of Member A.
    const sharedRun = await insertFieldsFixture(ctx.db, "run", {
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic system",
      actorEmail: "",
      ledgerPartyId: null,
      purpose: "background",
      coordinatorModel: "synthetic-model",
      status: "completed",
      trigger: "scheduled",
      startedAt: new Date("2027-01-01T15:00:00Z"),
      endedAt: new Date("2027-01-01T15:00:45Z"),
      updated: 2,
    });
    await getDb(ctx.db)
      .insert(aiUsage)
      .values([
        {
          runId: sharedRun.id,
          provider: "google",
          model: "synthetic-model",
          feature: "work_receipt_test",
          operation: "enrich",
          attempt: 1,
          status: "succeeded",
          chargedCost: 0.08,
          costEvidence: {
            billingReason: "standard",
            standard: null,
            charged: { source: "provider_reported" },
          },
          durationMs: 420,
        },
        {
          runId: sharedRun.id,
          provider: "google",
          model: "synthetic-model",
          feature: "work_receipt_test",
          operation: "enrich",
          attempt: 2,
          status: "succeeded",
          chargedCost: 0.04,
          costEvidence: {
            billingReason: "standard",
            standard: null,
            charged: { source: "provider_reported" },
          },
          durationMs: 510,
        },
      ]);
    await insertOperation(getDb(ctx.db), {
      runId: sharedRun.id,
      operationId: "target-product",
      kind: "target_outcome",
      inputFingerprint: "fp-product",
      state: "completed",
      result: {
        target: {
          entityKind: "product",
          entityId: sharedProduct.id,
          shortcode: sharedProduct.shortcode,
          outcome: "updated",
        },
      },
    });
    await getDb(ctx.db)
      .insert(auditLog)
      .values([
        {
          runId: sharedRun.id,
          entityKind: "vendor",
          entityId: sharedVendor.id,
          action: "update",
          changes: {},
          userId: ctx.actor.userId,
          channel: "web",
        },
        {
          runId: sharedRun.id,
          entityKind: "email",
          entityId: privateEmailA.id,
          action: "update",
          changes: {},
          userId: ctx.actor.userId,
          channel: "web",
        },
      ]);

    // Member A's private Run should never appear for Member B.
    const privateRunA = await insertFieldsFixture(ctx.db, "run", {
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic Member A",
      actorEmail: "",
      ledgerPartyId: memberA.id,
      actorLedgerPartyShortcode: memberA.shortcode,
      purpose: "mail_import",
      coordinatorModel: "synthetic-model",
      status: "completed",
      trigger: "scheduled",
      startedAt: new Date("2027-01-01T16:00:00Z"),
      endedAt: new Date("2027-01-01T16:00:15Z"),
      imported: 1,
    });
    await getDb(ctx.db)
      .insert(aiUsage)
      .values({
        runId: privateRunA.id,
        provider: "google",
        model: "synthetic-model",
        feature: "mail_import",
        operation: "classify",
        attempt: 1,
        status: "succeeded",
        chargedCost: 0.25,
        costEvidence: {
          billingReason: "standard",
          standard: null,
          charged: { source: "provider_reported" },
        },
        durationMs: 300,
      });

    const receiptsB = await readMemberWorkReceipts(ctx.db, memberB.id, {
      limit: 20,
    });
    expect(receiptsB.items.map((item) => item.runId)).toEqual([
      sharedRun.shortcode,
    ]);
    const sharedForB = receiptsB.items[0]!;
    expect(sharedForB.aiCalls).toBe(2);
    expect(sharedForB.retries).toBe(1);
    expect(sharedForB.durationMs).toBe(45_000);
    expect(sharedForB.knownCost).toBeCloseTo(0.12, 6);
    // Helped omits Member A's private email for Member B!
    expect(
      sharedForB.helped
        .map((record) => record.id)
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual(
      [sharedProduct.shortcode, sharedVendor.shortcode].sort((a, b) =>
        a.localeCompare(b),
      ),
    );
    // Shared receipt touching 2 visible records counts ONCE ($0.12, NOT $0.24)!
    expect(receiptsB.summary.knownCost).toBeCloseTo(0.12, 6);
    expect(receiptsB.summary.totalRecordUses).toBe(2);
    expect(receiptsB.summary.naiveDoubleCountedCost).toBeCloseTo(0.24, 6);

    // Member A sees both runs and their own private email in Helped.
    const receiptsA = await readMemberWorkReceipts(ctx.db, memberA.id, {
      limit: 20,
    });
    expect(receiptsA.items.map((item) => item.runId)).toEqual([
      privateRunA.shortcode,
      sharedRun.shortcode,
    ]);
    expect(receiptsA.summary.knownCost).toBeCloseTo(0.37, 6);
    const sharedForA = receiptsA.items.find(
      (item) => item.runId === sharedRun.shortcode,
    );
    expect(sharedForA?.helped.map((record) => record.id)).toContain(
      privateEmailA.shortcode,
    );
  });

  it("marks checklist counts incomplete when snapshots are outdated instead of reporting 0 open", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic Stale Member",
      userId: ctx.actor.userId,
    });
    const productRow = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic French press",
    });
    await publishQualityFixtures(ctx.db, "product");
    await getDb(ctx.db)
      .update(qualitySnapshot)
      .set({ rulesVersion: 0 })
      .where(eq(qualitySnapshot.entityId, productRow.id));

    const usdaService = makeSyntheticUsdaService([]);
    const checklists = await readMemberWorkChecklists(
      ctx.db,
      member.id,
      usdaService,
      { entity: "product" },
    );
    const productType = checklists.groups
      .flatMap((group) => group.types)
      .find((item) => item.entity === "product");
    expect(productType?.records).toBe(1);
    expect(productType?.evaluatedRecords).toBe(0);
    expect(productType?.countsIncomplete).toBe(true);
    expect(productType?.openRecords).toBeNull();
    expect(productType?.checks.length).toBeGreaterThan(0);
    for (const check of productType?.checks ?? []) {
      expect(check.passed).toBeNull();
      expect(check.applicable).toBeNull();
    }
  });

  it("evaluates all linked USDA foods beyond 2,000 rows and flags incomplete pagination honestly", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic USDA Member",
      userId: ctx.actor.userId,
    });
    const cleanQuality = evaluateUsdaFoodQuality({
      food: {
        fdc_id: 920000,
        foodInfo: {
          data_type: "foundation_food",
          description: "Synthetic grain",
        },
        brandedFoodInfo: null,
        nutritionInfo: { nutrientsPer100: { energy_kcal: 350 } },
      },
      release: "2026-10",
    });
    const gapQuality = evaluateUsdaFoodQuality({
      food: {
        fdc_id: 922049,
        foodInfo: {
          data_type: "foundation_food",
          description: "Synthetic grain missing release",
        },
        brandedFoodInfo: null,
        nutritionInfo: { nutrientsPer100: { energy_kcal: 350 } },
      },
      release: null,
    });
    const totalFoods = 2_050;
    const foods: UsdaFoodListRow[] = Array.from(
      { length: totalFoods },
      (_, index) => ({
        fdc_id: 920000 + index,
        description: `Synthetic grain ${index}`,
        foodInfo: {
          data_type: "foundation_food",
          description: `Synthetic grain ${index}`,
        },
        brandedFoodInfo: null,
        nutritionInfo: { nutrientsPer100: { energy_kcal: 350 } },
        legacyFoodInfo: null,
        portionInfoRaw: [],
        inferredUnitMappings: [],
        linkedProducts: [
          { id: "PRD-SYN1", name: "Synthetic product" } as never,
        ],
        dataQuality: index === totalFoods - 1 ? gapQuality : cleanQuality,
      }),
    );

    const usdaService = makeSyntheticUsdaService(foods);
    const checklists = await readMemberWorkChecklists(
      ctx.db,
      member.id,
      usdaService,
      { entity: "usda-food" },
    );
    const usdaType = checklists.groups
      .flatMap((group) => group.types)
      .find((item) => item.entity === "usda-food");
    expect(usdaType?.records).toBe(totalFoods);
    expect(usdaType?.evaluatedRecords).toBe(totalFoods);
    expect(usdaType?.countsIncomplete).toBe(false);
    expect(usdaType?.openRecords).toBe(1);
    const releaseCheck = usdaType?.checks.find(
      (check) => check.check === "usda_food_release",
    );
    expect(releaseCheck?.applicable).toBe(totalFoods);
    expect(releaseCheck?.passed).toBe(totalFoods - 1);

    const shortUsdaService: WorkRecordsContext["usdaService"] = {
      ...makeSyntheticUsdaService(foods.slice(0, 1)),
      listFoods: vi.fn(async (_name, _dt, _sort, pagination) => ({
        data: (pagination?.pageIndex ?? 0) === 0 ? foods.slice(0, 1) : [],
        count: 600,
      })),
    };
    const partialChecklists = await readMemberWorkChecklists(
      ctx.db,
      member.id,
      shortUsdaService,
      { entity: "usda-food" },
    );
    const partialUsda = partialChecklists.groups
      .flatMap((group) => group.types)
      .find((item) => item.entity === "usda-food");
    expect(partialUsda?.records).toBe(600);
    expect(partialUsda?.evaluatedRecords).toBe(1);
    expect(partialUsda?.countsIncomplete).toBe(true);
    expect(partialUsda?.openRecords).toBeNull();
    for (const check of partialUsda?.checks ?? []) {
      expect(check.passed).toBeNull();
      expect(check.applicable).toBeNull();
    }
  });
});
