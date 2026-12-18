import {
  dataCheckAssessed,
  dataChecksByEntity,
  scoredEntities,
} from "@cubby/schemas/data-quality";
import { BROAD_MAIL_DEFERRED_REASON } from "@cubby/schemas/mailbox-research";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { memberImportWorld } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { listGmailSyncTargets } from "~/domains/purchase-import/server/repo/gmail/targets";
import { setHistoricalMailImport } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { upsertRecipe } from "~/domains/recipe/server/repo/crud";
import { householdLocalDate, shiftPlainDate } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  qualitySnapshotCohort,
  googleCalendarSyncReceipt,
  shopSyncWindowReceipt,
} from "~/server/db/retained-tables";
import { qualitySnapshot } from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { loadPublishedQuality } from "~/server/generic/data-quality/repo/stored";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";
import {
  createIngredients,
  ingredientRef,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";

import { readQualityOverview } from "./quality";
import { readQualityComparison } from "./quality-comparison";
import { readRecipeWaterfall } from "./recipe";
import { readSourcesOverview } from "./sources";

describe("observability overview", () => {
  const ctx = withTestDb();

  it("breaks historical gaps down by entity with measured zeros and no invented live history", async () => {
    const cohortDate = shiftPlainDate(householdLocalDate(), -1);
    const base = {
      cohortDate,
      ruleVersion: "fixture",
      satisfiedCount: 1,
      exceptedCount: 0,
      unassessedCount: 0,
    };
    await getDb(ctx.db)
      .insert(qualitySnapshotCohort)
      .values([
        { ...base, entityType: "product", checkKey: "a", openCount: 2 },
        { ...base, entityType: "product", checkKey: "b", openCount: 3 },
        { ...base, entityType: "recipe", checkKey: "a", openCount: 0 },
      ]);
    const { cohortTrend } = await readQualityOverview(ctx.db);
    expect(cohortTrend[0]).toMatchObject({
      cohortDate,
      totalOpen: 5,
      totalSatisfied: 3,
      openByEntity: { product: 5, recipe: 0 },
    });
    expect(cohortTrend.at(-1)?.openByEntity).toBeUndefined();
  });

  it("weights checks equally and excludes old rule versions from lists and comparison", async () => {
    const rulesVersion = storedEntryFor("product").rulesVersion;
    const records = [];
    for (const name of ["Single", "Multiple", "Obsolete", "Another single"]) {
      const product = await insertFieldsFixture(ctx.db, "product", { name });
      records.push(product);
      await getDb(ctx.db)
        .insert(qualitySnapshot)
        .values({
          entityId: product.id,
          kind: "product",
          rulesVersion: name === "Obsolete" ? rulesVersion - 1 : rulesVersion,
          checks:
            name === "Multiple"
              ? {
                  product_name: "pass",
                  product_brand: "gap",
                  product_category: "not_applicable",
                  product_external_id: "gap",
                }
              : { product_name: "pass" },
        });
    }
    const overview = await readQualityOverview(ctx.db);
    expect(
      overview.entityScorecard.find((row) => row.entityType === "product"),
    ).toMatchObject({
      notApplicable: 1,
      unassessed:
        4 *
          dataChecksByEntity.product.options.filter(
            (key) => dataCheckAssessed[key],
          ).length -
        6,
      satisfied: 3,
      open: 2,
      completenessPct: 60,
      unavailableRecords: 1,
      completeRecords: 0, // Even the two passing records lack other scored checks.
    });
    const obsolete = records[2]!;
    const page = await readQualityComparison(ctx.db, {
      entity: "product",
      openOnly: false,
      offset: 0,
    });
    expect(
      page.rows.find((row) => row.shortcode === obsolete.shortcode),
    ).toMatchObject({
      computedAt: null,
      score: null,
      notApplicable: 0,
      unassessed: dataChecksByEntity.product.options.filter(
        (key) => dataCheckAssessed[key],
      ).length,
    });
    const productSummary = overview.entityScorecard.find(
      (row) => row.entityType === "product",
    )!;
    for (const key of ["notApplicable", "unassessed"] as const)
      expect(page.rows.reduce((n, row) => n + row[key], 0)).toBe(
        productSummary[key],
      );
    const [stored] = await loadPublishedQuality(ctx.db, "product", [
      obsolete.id,
    ]);
    expect(stored?.checks.product_name).toBe("not_applicable");
  });

  it("distinguishes open diagnostics from scored gaps and recognizes an exempt assessment", async () => {
    for (const diagnostic of ["gap", "pass"] as const) {
      const product = await insertFieldsFixture(ctx.db, "product", {
        name: diagnostic,
      });
      await getDb(ctx.db)
        .insert(qualitySnapshot)
        .values({
          entityId: product.id,
          kind: "product",
          rulesVersion: storedEntryFor("product").rulesVersion,
          checks: {
            ...Object.fromEntries(
              dataChecksByEntity.product.options.map((key) => [
                key,
                "not_applicable" as const,
              ]),
            ),
            product_brand: "waived",
            product_display_image: diagnostic,
          },
        });
    }
    const overview = await readQualityOverview(ctx.db);
    expect(
      overview.entityScorecard.find((r) => r.entityType === "product"),
    ).toMatchObject({
      open: 0,
      completeRecords: 1,
      excepted: 2,
      completenessPct: null,
      blockers: { diagnosticGaps: 1 },
    });
    const page = await readQualityComparison(ctx.db, {
      entity: "product",
      openOnly: true,
      offset: 0,
    });
    expect(page.rows).toMatchObject([
      { checks: { product_display_image: "gap" }, missing: 0 },
    ]);
  });

  it("compares each scored type and reconciles published counts against the scorecard", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    await publishQualityFixtures(ctx.db, "ledgerParty");
    const overview = await readQualityOverview(ctx.db);
    for (const entity of scoredEntities) {
      const page = await readQualityComparison(ctx.db, {
        entity,
        openOnly: false,
        offset: 0,
      });
      if (entity !== "ledgerParty") continue;
      expect(page.rows.some((row) => row.shortcode === party.shortcode)).toBe(
        true,
      );
      expect(page.hasMore).toBe(false);
      const aggregate = overview.entityScorecard.find(
        (row) => row.entityType === entity,
      );
      expect(aggregate?.satisfied).toBe(
        page.rows.reduce((n, row) => n + row.passed, 0),
      );
      expect(aggregate?.open).toBe(
        page.rows.reduce((n, row) => n + row.missing, 0),
      );
    }
  });

  it("shows held history checks as inapplicable until the member enables history", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const mail = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: party.id,
      provider: "gmail",
      mailboxId: "synthetic-mailbox",
      messageId: "history-message",
      checksum: "b".repeat(64),
      classification: "uncertain",
      classificationReason: BROAD_MAIL_DEFERRED_REASON,
      status: "pending",
      receivedAt: new Date(),
    });
    const gaps = {
      email_relevance_undecided: "gap",
      email_original_missing: "gap",
    } as const;
    await getDb(ctx.db)
      .insert(qualitySnapshot)
      .values({
        entityId: mail.id,
        kind: "email",
        rulesVersion: storedEntryFor("email").rulesVersion,
        checks: gaps,
      });
    const comparison = async () =>
      (
        await readQualityComparison(ctx.db, {
          entity: "email",
          openOnly: false,
          offset: 0,
        })
      ).rows.find((row) => row.shortcode === mail.shortcode);
    const overview = async () =>
      (await readQualityOverview(ctx.db)).entityScorecard.find(
        (row) => row.entityType === "email",
      );
    await setHistoricalMailImport(ctx.db, false);
    expect((await comparison())?.checks).toMatchObject({
      email_relevance_undecided: "not_applicable",
      email_original_missing: "not_applicable",
    });
    const held = await overview();
    await setHistoricalMailImport(ctx.db, true);
    expect((await comparison())?.checks).toMatchObject(gaps);
    const enabled = await overview();
    expect(enabled?.unassessed).toBe(held?.unassessed);
    expect(held!.notApplicable - enabled!.notApplicable).toBe(2);
  });

  it("counts retained mail at source grain without scheduling Gmail and reports safe Shop counters", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: party.id,
      provider: "gmail",
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-message",
      checksum: "a".repeat(64),
      classification: "related",
      status: "pending",
      receivedAt: new Date(),
    });
    expect(await listGmailSyncTargets(ctx.db)).toEqual([]);
    // Two synthetic Mail imports finished within the hour: 3 and 1 Emails, 60s and 120s.
    const ended = Date.now() - 5 * 60_000;
    for (const [sources, seconds] of [
      [3, 60],
      [1, 120],
    ] as const)
      await insertFieldsFixture(ctx.db, "run", {
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic actor",
        actorEmail: "synthetic@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        actorLedgerPartyName: party.name,
        actorLedgerPartyKind: party.kind,
        trigger: "discovery",
        purpose: "mail_import",
        status: "completed",
        input: {
          kind: "mail_research",
          sources: Array.from({ length: sources }, (_, index) => ({
            orderMailId: crypto.randomUUID(),
            checksum: String(index).repeat(64),
          })),
        },
        startedAt: new Date(ended - seconds * 1000),
        endedAt: new Date(ended),
      });
    const receiptAt = new Date(Date.now() - 86_400_000);
    const receipt = {
      ledgerPartyId: party.id,
      mode: "incremental",
      windowFrom: receiptAt,
      windowTo: receiptAt,
      nativeOrders: 0,
      emailOrders: 0,
      standaloneShipments: 0,
      linkedPurchases: 0,
      pagesFetched: 0,
      upstream429Count: 2,
      localDeferralCount: 3,
      completedAt: receiptAt,
    };
    await getDb(ctx.db)
      .insert(shopSyncWindowReceipt)
      .values([
        receipt,
        { ...receipt, completedAt: new Date(Date.now() - 8 * 86_400_000) },
      ]);
    await getDb(ctx.db).insert(googleCalendarSyncReceipt).values({
      trigger: "scheduled",
      status: "error",
      errorCode: "rate_limited",
      createdAt: receiptAt,
    });
    const data = await readSourcesOverview(ctx.db, {
      shopGate: async () => ({
        provider: "shop",
        connected: true,
        status: "open",
        retryAt: null,
        streak: 0,
        upstream429Count: 2,
        localDeferralCount: 3,
        lastErrorDetail: null,
        updatedAt: null,
      }),
      // An unreadable account object counts as unavailable, never as disconnected.
      parcelAccount: async () => {
        throw new Error("synthetic account object unavailable");
      },
    });
    const day = receiptAt.toISOString().slice(0, 10);
    expect(
      data.activityHistory?.reduce((sum, day) => sum + day.emailsAdded, 0),
    ).toBe(1);
    expect(data.activityHistory?.map((row) => row.day)).toEqual(
      data.receiptHistory?.shop.map((row) => row.day),
    );
    expect(data.receiptHistory?.shop).toHaveLength(7);
    expect(
      data.receiptHistory?.shop.filter((bucket) => bucket.receipts > 0),
    ).toEqual([
      { day, receipts: 1, upstream429Count: 2, localDeferralCount: 3 },
    ]);
    expect(
      data.receiptHistory?.["google-calendar"].find(
        (bucket) => bucket.day === day,
      ),
    ).toEqual({
      day,
      receipts: 1,
      upstream429Count: 1,
      localDeferralCount: null,
    });
    expect(data.receiptHistory?.messages.at(-1)).toMatchObject({
      receipts: 0,
      upstream429Count: null,
      localDeferralCount: null,
    });
    expect(data.parcelTimeline).toMatchObject({
      connectedMembers: 0,
      unavailableAccounts: 1,
    });
    expect(data.globalEmailFunnel).toMatchObject({
      known: 1,
      related: 1,
      pending: 1,
    });
    // The pending Email has no retained original, so nothing is ready yet.
    expect(data.mailImportQueue).toEqual({
      readyToImport: 0,
      waitingClassification: 0,
      researching: 0,
      activeRuns: 0,
      maxActiveRuns: 4,
      oldestReadyReceivedAt: null,
      newestReadyReceivedAt: null,
      lastHourCompletedRuns: 2,
      lastHourCompletedEmails: 4,
      lastHourAvgEmailsPerRun: 2,
      lastHourMedianDurationSec: 90,
    });
    expect(data.coverageCalendar.at(-1)).toMatchObject({
      mailState: "observed_only",
      emailCount: 1,
      shopState: "unknown",
    });
    expect(data.shopTimeline).toMatchObject({
      connectedMembers: 1,
      totalUpstream429s: 2,
      totalLocalDeferrals: 3,
    });
  });

  it("keeps all scored entity kinds visible before assessment and upserts one daily cohort", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const [ingredient] = await createIngredients(
      ctx.db,
      ["Synthetic millet"],
      ctx.actor,
    );
    await upsertRecipe(
      makeRecipeInput({
        name: "Synthetic grain bowl",
        sections: [
          {
            ingredients: [
              ingredientRef(ingredient!.id, {
                amounts: [{ value: 1, unit: "cup" }],
              }),
            ],
            instructions: [{ instruction: "Stir." }],
          },
        ],
      }),
      ctx.db,
      ctx.actor,
    );
    for (let i = 0; i < 96; i++)
      await insertFieldsFixture(ctx.db, "recipe", {
        name: "Synthetic entry " + i,
      });
    const first = await readQualityOverview(ctx.db);
    expect(first).not.toHaveProperty("recipeWaterfall");
    const page = await readRecipeWaterfall(ctx.db);
    if (!page.nextAfter) throw new Error("Missing recipe cursor");
    const end = await readRecipeWaterfall(ctx.db, page.nextAfter);
    expect(end.nextAfter).toBeNull();
    const counts = { ...page.counts };
    for (const key of Object.keys(counts) as (keyof typeof counts)[])
      counts[key] += end.counts[key];
    expect(counts).toMatchObject({
      totalLines: 1,
      linkedIngredient: 1,
      linkedProduct: 0,
      hasUsablePrice: 0,
    });
    expect(first.entityScorecard.map((row) => row.entityType).sort()).toEqual(
      [...scoredEntities].sort(),
    );
    expect(
      first.entityScorecard.find((r) => r.entityType === "ledgerParty")
        ?.unassessed,
    ).toBeGreaterThan(0);
    expect(first.typedEvidence).toHaveLength(5);
    expect(first.cohortTrend).toHaveLength(1);
    expect((await readQualityOverview(ctx.db)).cohortTrend).toEqual(
      first.cohortTrend,
    );
  });
});
