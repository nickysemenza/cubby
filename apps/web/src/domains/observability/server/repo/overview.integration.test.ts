import {
  dataCheckAssessed,
  dataChecksByEntity,
  scoredEntities,
} from "@cubby/schemas/data-quality";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { BROAD_MAIL_DEFERRED_REASON } from "@cubby/schemas/mailbox-research";
import { sourcesOverviewData } from "@cubby/schemas/observability";
import { SYNC_ACTIVITY_DAYS } from "@cubby/schemas/sync-activity";
import { testUserId } from "@cubby/schemas/testing";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import {
  memberImportWorld,
  retainedMailFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { listGmailSyncTargets } from "~/domains/purchase-import/server/repo/gmail/targets";
import { setHistoricalMailImport } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { upsertRecipe } from "~/domains/recipe/server/repo/crud";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import {
  emailPurchaseLink,
  googleCalendarSyncReceipt,
  shopSyncWindowReceipt,
} from "~/server/db/retained-tables";
import {
  email as emailTable,
  ledgerParty,
  qualitySnapshot,
} from "~/server/db/schema";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { loadQualityRubric } from "~/server/generic/data-quality/repo/hydrate";
import { loadPublishedQuality } from "~/server/generic/data-quality/repo/stored";
import {
  createIngredients,
  ingredientRef,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";

import { readCoverageCalendar } from "./coverage";
import { readEmailFunnels } from "./email";
import { readQualityOverview } from "./quality";
import { readRecipeWaterfall } from "./recipe";
import { readSourcesOverview } from "./sources";

describe("observability overview", () => {
  const ctx = withTestDb();

  it("weights checks equally and excludes old rule versions", async () => {
    const rulesVersion = storedEntryFor("product").rulesVersion;
    const ingredient = await insertFieldsFixture(ctx.db, "ingredient", {
      name: "Synthetic leverage ingredient",
    });
    await upsertRecipe(
      makeRecipeInput({
        name: "Synthetic leverage recipe",
        sections: [
          {
            ingredients: [
              ingredientRef(ingredient.shortcode, {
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
    const records = [];
    for (const name of ["Single", "Multiple", "Obsolete", "Another single"]) {
      const product = await insertFieldsFixture(ctx.db, "product", {
        name,
        ingredientId: ingredient.id,
      });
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
                  product_price: "pass",
                  product_brand: "gap",
                  product_category: "not_applicable",
                  product_external_id: "gap",
                }
              : { product_price: name === "Obsolete" ? "gap" : "pass" },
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
      checkCounts: {
        product_price: { open: 0, applicable: 3 },
        product_brand: { open: 1, applicable: 1 },
        product_category: { open: 0, applicable: 0 },
      },
    });
    expect(
      overview.leverageRanking.filter((row) => row.entityType === "product"),
    ).toEqual([
      expect.objectContaining({ label: "Multiple", gapKind: "product_brand" }),
      expect.objectContaining({
        label: "Multiple",
        gapKind: "product_external_id",
      }),
    ]);
    const obsolete = records[2]!;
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
            product_orphaned: diagnostic,
          },
        });
    }
    const overview = await readQualityOverview(ctx.db);
    expect(
      overview.entityScorecard.find((r) => r.entityType === "product"),
    ).toMatchObject({
      open: 0,
      completeRecords: 0,
      excepted: 2,
      completenessPct: null,
      blockers: { diagnosticGaps: 1 },
    });
  });

  it("describes every check of each scored type and explains one record", async () => {
    for (const entity of scoredEntities) {
      const { rules, record } = await loadQualityRubric(
        ctx.db,
        { entity },
        null,
      );
      expect(record).toBeNull();
      expect(new Set(rules.map((rule) => rule.key))).toEqual(
        new Set(dataChecksByEntity[entity].options),
      );
    }
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic explained",
    });
    const { rules, record } = await loadQualityRubric(
      ctx.db,
      { entity: "product", record: product.shortcode.toLowerCase() },
      null,
    );
    expect(rules.find((rule) => rule.key === "product_cutout")).toMatchObject({
      when: expect.arrayContaining([
        { kind: "fact", text: "has inventory", holds: false },
      ]),
      // The rule does not apply, so its pass condition has no result.
      pass: [{ kind: "fact", text: "has cutout", holds: null }],
    });
    const states = Object.fromEntries(
      record!.checks.map((check) => [check.check, check.state]),
    );
    expect(states).toMatchObject({ product_name: "satisfied" });
    expect(states).not.toHaveProperty("product_cutout");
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
    const overview = async () =>
      (await readQualityOverview(ctx.db)).entityScorecard.find(
        (row) => row.entityType === "email",
      );
    await setHistoricalMailImport(ctx.db, false);
    const held = await overview();
    await setHistoricalMailImport(ctx.db, true);
    const enabled = await overview();
    expect(enabled?.unassessed).toBe(held?.unassessed);
    expect(held!.notApplicable - enabled!.notApplicable).toBe(2);
  });

  it("explains a member's private record to that member only", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
    });
    const mail = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: party.id,
      provider: "gmail",
      mailboxId: "synthetic-mailbox",
      messageId: "private-message",
      checksum: "c".repeat(64),
      status: "pending",
      receivedAt: new Date(),
    });
    const seenBy = async (member: string | null) => {
      const { rules, record } = await loadQualityRubric(
        ctx.db,
        { entity: "email", record: mail.shortcode },
        member === null ? null : parseEntityId("ledgerParty", member),
      );
      const evaluated = rules
        .flatMap((rule) => [...(rule.when ?? []), ...rule.pass])
        .some((segment) => segment.holds !== null);
      return { record: record !== null, evaluated };
    };
    expect(await seenBy(party.id)).toEqual({ record: true, evaluated: true });
    for (const stranger of [other.id, null])
      expect(await seenBy(stranger)).toEqual({
        record: false,
        evaluated: false,
      });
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
        coordinatorModel: coordinatorModelFor("mail_import"),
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
        lastUpstream429At: null,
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

  it("keeps all scored entity kinds visible before assessment and pages recipe evidence", async () => {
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
    expect(first.typedEvidence).toHaveLength(5);
  });

  it("partitions mail, coverage, receipts, and recent lists across two members so member sums equal household totals", async () => {
    const db = getDb(ctx.db);
    const { party: partyA } = await memberImportWorld(ctx.db, ctx.actor);
    const userB = testUserId("overview-member-b");
    await db.insert(user).values({
      id: userB,
      name: "Synthetic Member B",
      email: "member-b@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const partyB = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Member B",
      kind: "member",
      userId: userB,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Partition Vendor",
    });

    const now = new Date("2026-06-15T18:00:00Z"); // 11:00 AM PDT on 2026-06-15
    const todayInstant = new Date("2026-06-15T15:00:00Z"); // 8:00 AM PDT on 2026-06-15

    // Member A: 1 linked related email, 1 ready-to-import retained related email, 1 waiting classification, 1 failed researching.
    const purchaseA = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      purchaserOverrideId: partyA.id,
      date: "2026-06-15",
    });
    const linkedEmailA = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: partyA.id,
      provider: "gmail",
      mailboxId: "synthetic-mb-a",
      messageId: "msg-a-linked",
      checksum: "1".repeat(64),
      classification: "related",
      status: "completed",
      receivedAt: todayInstant,
    });
    await db.insert(emailPurchaseLink).values({
      emailId: linkedEmailA.id,
      purchaseId: purchaseA.id,
      kind: "accepted",
      source: null,
      changed: false,
      ownerEligible: true,
    });
    const readyRetainedA = await retainedMailFixture(ctx.db, {
      ledgerPartyId: partyA.id,
      mailboxId: "synthetic-mb-a",
      messageId: "msg-a-ready",
      checksum: "2".repeat(64),
      sender: "orders@partition.example",
      subject: "Ready order",
      receivedAt: todayInstant,
    });
    await db
      .update(emailTable)
      .set({ classification: "related", status: "pending" })
      .where(eq(emailTable.id, readyRetainedA.emailId));
    await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: partyA.id,
      provider: "gmail",
      mailboxId: "synthetic-mb-a",
      messageId: "msg-a-wait",
      checksum: "3".repeat(64),
      classification: "uncertain",
      status: "pending",
      receivedAt: todayInstant,
    });
    const failedEmailA = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: partyA.id,
      provider: "gmail",
      mailboxId: "synthetic-mb-a",
      messageId: "msg-a-research",
      checksum: "4".repeat(64),
      classification: "related",
      status: "researching",
      receivedAt: todayInstant,
    });
    await db
      .update(emailTable)
      .set({ funnelFailed: true })
      .where(eq(emailTable.id, failedEmailA.id));

    // Member B: 1 unrelated email, 1 linked related email, 1 active mail_import Run.
    const purchaseB = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      purchaserOverrideId: partyB.id,
      date: "2026-06-14",
    });
    const linkedEmailB = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: partyB.id,
      provider: "gmail",
      mailboxId: "synthetic-mb-b",
      messageId: "msg-b-linked",
      checksum: "5".repeat(64),
      classification: "related",
      status: "completed",
      receivedAt: todayInstant,
    });
    await db.insert(emailPurchaseLink).values({
      emailId: linkedEmailB.id,
      purchaseId: purchaseB.id,
      kind: "linked",
      source: null,
      changed: false,
      ownerEligible: true,
    });
    await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: partyB.id,
      provider: "gmail",
      mailboxId: "synthetic-mb-b",
      messageId: "msg-b-unrelated",
      checksum: "6".repeat(64),
      classification: "unrelated",
      status: "completed",
      receivedAt: todayInstant,
    });
    await insertFieldsFixture(ctx.db, "run", {
      ledgerPartyId: partyB.id,
      actorUserId: userB,
      actorName: partyB.name,
      actorEmail: "member-b@example.test",
      actorLedgerPartyShortcode: partyB.shortcode,
      actorLedgerPartyName: partyB.name,
      actorLedgerPartyKind: partyB.kind,
      trigger: "discovery",
      purpose: "mail_import",
      coordinatorModel: coordinatorModelFor("mail_import"),
      status: "running",
    });

    // Unowned household purchase + 31 newer purchases for A so per-member recent cap is tested.
    const householdPurchase = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-06-13",
    });
    for (let i = 0; i < 31; i++) {
      await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: vendor.id,
        purchaserOverrideId: partyA.id,
        date: "2026-06-15",
      });
    }

    // 31 recent Shop windows for A and 1 older window for B: per-member limit must preserve B's window.
    for (let i = 0; i < 31; i++) {
      const at = new Date(now.getTime() - i * 60_000);
      await db.insert(shopSyncWindowReceipt).values({
        ledgerPartyId: partyA.id,
        mode: "incremental",
        windowFrom: at,
        windowTo: at,
        nativeOrders: 0,
        emailOrders: 0,
        standaloneShipments: 0,
        linkedPurchases: 0,
        pagesFetched: 1,
        upstream429Count: 0,
        localDeferralCount: 0,
        completedAt: at,
      });
    }
    const olderBAt = new Date(now.getTime() - 2 * 86_400_000);
    await db.insert(shopSyncWindowReceipt).values({
      ledgerPartyId: partyB.id,
      mode: "incremental",
      windowFrom: olderBAt,
      windowTo: olderBAt,
      nativeOrders: 1,
      emailOrders: 0,
      standaloneShipments: 0,
      linkedPurchases: 0,
      pagesFetched: 1,
      upstream429Count: 0,
      localDeferralCount: 0,
      completedAt: olderBAt,
    });
    // Unowned Google Calendar receipt (null ledgerPartyId).
    await db.insert(googleCalendarSyncReceipt).values({
      trigger: "scheduled",
      status: "ok",
      createdAt: todayInstant,
    });

    // Unallocated charges: one on partyA's card, one on an unowned household account.
    const cardA = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Card A",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: partyA.id,
    });
    const jointCard = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Joint Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: null,
    });
    await seedBankTransaction(ctx.db, {
      accountId: cardA.id,
      amount: 2_500n,
      merchant: "Synthetic Member A Cafe",
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-06-15",
    });
    await seedBankTransaction(ctx.db, {
      accountId: jointCard.id,
      amount: 1_900n,
      merchant: "Synthetic Joint Market",
      kind: "purchase",
      status: "posted",
      transactionDate: "2026-06-15",
    });

    const data = await readSourcesOverview(
      ctx.db,
      {
        shopGate: async () => ({
          provider: "shop",
          connected: false,
          status: "disconnected",
          retryAt: null,
          streak: 0,
          upstream429Count: 0,
          localDeferralCount: 0,
          lastUpstream429At: null,
          lastErrorDetail: null,
          updatedAt: null,
        }),
        parcelAccount: async () => null,
      },
      now,
    );

    // 1. mailByMember keyed by shortcode, member sums === household totals.
    expect(data.mailByMember).toBeDefined();
    expect(data.mailByMember).toHaveLength(2);
    const byCode = new Map(
      data.mailByMember!.map((entry) => [entry.ledgerPartyId, entry]),
    );
    const sumFunnel = (
      field: keyof NonNullable<typeof data.mailByMember>[number]["funnel"],
    ) =>
      data.mailByMember!.reduce((sum, entry) => sum + entry.funnel[field], 0);
    const sumQueue = (
      field: keyof NonNullable<typeof data.mailByMember>[number]["queue"],
    ) => data.mailByMember!.reduce((sum, entry) => sum + entry.queue[field], 0);
    expect(sumFunnel("known")).toBe(data.globalEmailFunnel.known);
    expect(sumFunnel("related")).toBe(data.globalEmailFunnel.related);
    expect(sumFunnel("linked")).toBe(data.globalEmailFunnel.linked);
    expect(sumFunnel("failed")).toBe(data.globalEmailFunnel.failed);
    expect(sumFunnel("pending")).toBe(data.globalEmailFunnel.pending);
    expect(sumQueue("readyToImport")).toBe(data.mailImportQueue.readyToImport);
    expect(sumQueue("waitingClassification")).toBe(
      data.mailImportQueue.waitingClassification,
    );
    expect(sumQueue("researching")).toBe(data.mailImportQueue.researching);
    expect(sumQueue("activeRuns")).toBe(data.mailImportQueue.activeRuns);

    expect(byCode.get(partyA.shortcode)?.funnel).toEqual({
      known: 4,
      related: 3,
      linked: 1,
      failed: 1,
      pending: 2,
    });
    expect(byCode.get(partyA.shortcode)?.queue).toEqual({
      readyToImport: 1,
      waitingClassification: 1,
      researching: 1,
      activeRuns: 0,
    });
    expect(byCode.get(partyB.shortcode)?.funnel).toEqual({
      known: 2,
      related: 1,
      linked: 1,
      failed: 0,
      pending: 0,
    });
    expect(byCode.get(partyB.shortcode)?.queue).toEqual({
      readyToImport: 0,
      waitingClassification: 0,
      researching: 0,
      activeRuns: 1,
    });
    for (const entry of data.mailByMember!) {
      expect(entry.days).toHaveLength(SYNC_ACTIVITY_DAYS);
    }

    // 2. sourceDaysByMember separates members and preserves null for unowned calendar receipts.
    expect(
      data.sourceDaysByMember
        ?.find(
          (row) =>
            row.source === "shop" && row.ledgerPartyId === partyA.shortcode,
        )
        ?.days.at(-1),
    ).toEqual({ day: "2026-06-15", count: 31 });
    expect(
      data.sourceDaysByMember?.find(
        (row) =>
          row.source === "shop" && row.ledgerPartyId === partyB.shortcode,
      )?.days,
    ).toEqual([
      { day: "2026-06-13", count: 1 },
      { day: "2026-06-14", count: 0 },
      { day: "2026-06-15", count: 0 },
    ]);
    expect(
      data.sourceDaysByMember?.find(
        (row) => row.source === "google-calendar" && row.ledgerPartyId === null,
      )?.days,
    ).toEqual([{ day: "2026-06-15", count: 1 }]);

    // 3. Per-member recent limits: B's older window and purchase are not pushed out by A's 31 rows.
    expect(
      data.shopTimeline.recentWindows.filter(
        (w) => w.ledgerPartyId === partyA.shortcode,
      ),
    ).toHaveLength(30);
    expect(
      data.shopTimeline.recentWindows.filter(
        (w) => w.ledgerPartyId === partyB.shortcode,
      ),
    ).toHaveLength(1);
    expect(
      data.purchaseConvergence.recent.find(
        (p) => p.shortcode === purchaseB.shortcode,
      )?.ledgerPartyIds,
    ).toEqual([partyB.shortcode]);
    expect(
      data.purchaseConvergence.recent.find(
        (p) => p.shortcode === householdPurchase.shortcode,
      )?.ledgerPartyIds,
    ).toEqual([]);
    expect(
      data.purchaseConvergence.recent.filter((p) =>
        p.ledgerPartyIds?.includes(partyA.shortcode),
      ),
    ).toHaveLength(30);

    // 4. coverageCalendar.byMember sums match the month row.
    const june = data.coverageCalendar.find((row) => row.month === "2026-06");
    expect(june?.byMember).toBeDefined();
    expect(june!.byMember!.reduce((sum, m) => sum + m.emailCount, 0)).toBe(
      june!.emailCount,
    );
    expect(june!.byMember!.reduce((sum, m) => sum + m.shopOrderCount, 0)).toBe(
      june!.shopOrderCount,
    );

    // 5. orderRecoveryInbox carries owning members and empty array for unowned/joint.
    expect(
      data.orderRecoveryInbox.find(
        (item) => item.vendorName === "Synthetic Member A Cafe",
      )?.ledgerPartyIds,
    ).toEqual([partyA.shortcode]);
    expect(
      data.orderRecoveryInbox.find(
        (item) => item.vendorName === "Synthetic Joint Market",
      )?.ledgerPartyIds,
    ).toEqual([]);
  });

  it("buckets mailByMember.days and sourceDaysByMember at America/Los_Angeles midnight and excludes future dates", async () => {
    const db = getDb(ctx.db);
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    const now = new Date("2026-06-15T18:00:00Z"); // 11:00 AM PDT (UTC-7) on 2026-06-15
    const beforePtMidnight = new Date("2026-06-15T06:59:00Z"); // 2026-06-14 23:59 PDT
    const afterPtMidnight = new Date("2026-06-15T07:01:00Z"); // 2026-06-15 00:01 PDT
    const futurePtDay = new Date("2026-06-16T07:01:00Z"); // 2026-06-16 00:01 PDT (tomorrow!)

    for (const [id, receivedAt] of [
      ["pt-before", beforePtMidnight],
      ["pt-after", afterPtMidnight],
      ["pt-future", futurePtDay],
    ] as const) {
      await insertFieldsFixture(ctx.db, "email", {
        ledgerPartyId: party.id,
        provider: "gmail",
        mailboxId: "synthetic-pt-mb",
        messageId: id,
        checksum: id.padEnd(64, "0"),
        classification: "related",
        status: "pending",
        receivedAt,
      });
    }
    for (const at of [beforePtMidnight, afterPtMidnight, futurePtDay]) {
      await db.insert(shopSyncWindowReceipt).values({
        ledgerPartyId: party.id,
        mode: "incremental",
        windowFrom: at,
        windowTo: at,
        nativeOrders: 0,
        emailOrders: 0,
        standaloneShipments: 0,
        linkedPurchases: 0,
        pagesFetched: 1,
        upstream429Count: 0,
        localDeferralCount: 0,
        completedAt: at,
      });
    }

    const data = await readSourcesOverview(
      ctx.db,
      {
        shopGate: async () => ({
          provider: "shop",
          connected: false,
          status: "disconnected",
          retryAt: null,
          streak: 0,
          upstream429Count: 0,
          localDeferralCount: 0,
          lastUpstream429At: null,
          lastErrorDetail: null,
          updatedAt: null,
        }),
        parcelAccount: async () => null,
      },
      now,
    );

    const memberMail = data.mailByMember!.find(
      (entry) => entry.ledgerPartyId === party.shortcode,
    )!;
    // All 3 emails count in funnel.known, while only non-future days appear in `days`.
    expect(memberMail.funnel.known).toBe(3);
    expect(memberMail.days).toHaveLength(SYNC_ACTIVITY_DAYS);
    expect(memberMail.days.at(-2)).toEqual({
      day: "2026-06-14",
      received: 1,
      linked: 0,
    });
    expect(memberMail.days.at(-1)).toEqual({
      day: "2026-06-15",
      received: 1,
      linked: 0,
    });
    expect(
      memberMail.days.reduce((sum, entry) => sum + entry.received, 0),
    ).toBe(2);

    const shopDays = data.sourceDaysByMember!.find(
      (entry) =>
        entry.source === "shop" && entry.ledgerPartyId === party.shortcode,
    )!;
    expect(shopDays.days).toEqual([
      { day: "2026-06-14", count: 1 },
      { day: "2026-06-15", count: 1 },
    ]);
  });

  it("parses retained quiet-hours snapshots from before the per-member fields existed", () => {
    const legacySnapshot = {
      sources: [],
      globalEmailFunnel: {
        known: 10,
        related: 4,
        disregarded: 6,
        bodyDropped: 0,
        previewReady: 3,
        previewSkipped: 1,
        accepted: 2,
        linked: 2,
        failed: 0,
        pending: 1,
        unsettled: 1,
        approximateInboxNote: "Synthetic note.",
      },
      mailImportQueue: {
        readyToImport: 1,
        waitingClassification: 0,
        researching: 0,
        activeRuns: 0,
        maxActiveRuns: 4,
        oldestReadyReceivedAt: null,
        newestReadyReceivedAt: null,
        lastHourCompletedRuns: 0,
        lastHourCompletedEmails: 0,
        lastHourAvgEmailsPerRun: null,
        lastHourMedianDurationSec: null,
      },
      // Legacy keys removed from the schema must be ignored on re-parse.
      vendorFunnels: [],
      vendorOverlapNote: "Legacy overlap note.",
      templateDriftAlerts: [],
      coverageCalendar: [
        {
          month: "2026-05",
          mailState: "observed_only",
          shopState: "unknown",
          emailCount: 4,
          shopOrderCount: 0,
        },
      ],
      shopTimeline: {
        connectedMembers: 0,
        activeRetryAt: null,
        totalUpstream429s: 0,
        totalLocalDeferrals: 0,
        recentWindows: [],
      },
      parcelTimeline: {
        connectedMembers: 0,
        unavailableAccounts: 0,
        activeRetryAt: null,
        totalUpstream429s: 0,
        totalLocalDeferrals: 0,
        capWarningAccounts: [],
        activeQuota: { readUsed: 0, readLimit: 0, addUsed: 0, addLimit: 0 },
        recentReceipts: [],
      },
      messageIntakeTimeline: {
        last7Days: {
          total: 0,
          queued: 0,
          recorded: 0,
          duplicate: 0,
          unmatched: 0,
          ignored: 0,
          failed: 0,
        },
        last30Days: {
          total: 0,
          queued: 0,
          recorded: 0,
          duplicate: 0,
          unmatched: 0,
          ignored: 0,
          failed: 0,
        },
        recent: [],
      },
      purchaseConvergence: {
        total: 1,
        threeWayMatched: 0,
        twoWayMatched: 1,
        singleSource: 0,
        shippingNotExpected: 0,
        missingEvidence: 0,
        recent: [
          {
            shortcode: "PUR-AAAA",
            vendorName: "Synthetic Vendor",
            hasEmail: true,
            hasShop: false,
            shopOriginIndependent: false,
            hasBank: true,
            hasShipment: false,
            shippingExpected: false,
          },
        ],
      },
      orderRecoveryInbox: [
        {
          kind: "unallocated_charge",
          vendorName: "Synthetic Cafe",
          vendorShortcode: null,
          orderCount: 1,
          totalCents: 1200,
          effort: "medium",
          actionLabel: "Review charges",
          targetLink: "/financial-transactions?filters=none",
        },
      ],
      bankBalanceSheet: {
        declaredRows: 0,
        retainedMemberships: 0,
        uniqueOccurrences: 0,
        acceptedTransactions: 0,
        allocatedPurchases: 0,
        heldOrReviewCount: 0,
        unmatchedCount: 0,
      },
      attachmentSearch: {
        totalImages: 0,
        photoVectorsReady: 0,
        photoVectorsPending: 0,
        photoVectorsBackingOff: 0,
        photoVectorsParked: 0,
        pdfTotal: 0,
        pdfMarkdownCached: 0,
        textVectorsReady: 0,
        textVectorsStale: 0,
        textVectorsMissing: 0,
      },
    };

    const parsed = sourcesOverviewData.parse(legacySnapshot);
    expect(parsed.mailByMember).toBeUndefined();
    expect(parsed.sourceDaysByMember).toBeUndefined();
    expect(parsed.coverageCalendar[0]?.byMember).toBeUndefined();
    expect(
      parsed.purchaseConvergence.recent[0]?.ledgerPartyIds,
    ).toBeUndefined();
    expect(parsed.orderRecoveryInbox[0]?.ledgerPartyIds).toBeUndefined();
    expect("vendorFunnels" in parsed).toBe(false);
    expect("vendorOverlapNote" in parsed).toBe(false);
    expect("templateDriftAlerts" in parsed).toBe(false);
  });

  it("excludes soft-deleted LedgerParty members from coverageCalendar, emailFunnels, and sourceDaysByMember", async () => {
    const activeParty = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Active Member",
      kind: "member",
    });
    const deletedParty = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Former Member",
      kind: "member",
    });
    const now = new Date();
    const earlier = new Date(now.getTime() - 2 * 60 * 60 * 1000);

    await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: activeParty.id,
      mailboxId: "synthetic-mailbox-active",
      messageId: "synthetic-msg-active",
      checksum: "synthetic-checksum-active",
      sender: "orders@example.invalid",
      receivedAt: now,
      subject: "Synthetic Active Order",
      status: "pending",
    });
    await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: deletedParty.id,
      mailboxId: "synthetic-mailbox-former",
      messageId: "synthetic-msg-former",
      checksum: "synthetic-checksum-former",
      sender: "orders@example.invalid",
      receivedAt: now,
      subject: "Synthetic Former Order",
      status: "pending",
    });
    const receiptBase = {
      mode: "incremental",
      windowFrom: earlier,
      windowTo: now,
      nativeOrders: 1,
      emailOrders: 0,
      standaloneShipments: 0,
      linkedPurchases: 0,
      pagesFetched: 1,
      upstream429Count: 0,
      localDeferralCount: 0,
      completedAt: now,
    };
    await getDb(ctx.db)
      .insert(shopSyncWindowReceipt)
      .values([
        { ...receiptBase, ledgerPartyId: activeParty.id },
        { ...receiptBase, ledgerPartyId: deletedParty.id },
      ]);

    // Soft-delete the former member.
    await getDb(ctx.db)
      .update(ledgerParty)
      .set({ deletedAt: now })
      .where(eq(ledgerParty.id, deletedParty.id));

    const calendar = await readCoverageCalendar(ctx.db);
    const calendarMembers = new Set(
      calendar.flatMap((month) =>
        (month.byMember ?? []).map((entry) => entry.ledgerPartyId),
      ),
    );
    expect(calendarMembers.has(activeParty.shortcode)).toBe(true);
    expect(calendarMembers.has(deletedParty.shortcode)).toBe(false);

    const funnels = await readEmailFunnels(ctx.db, now);
    expect(funnels.globalEmailFunnel.known).toBe(1);
    expect(
      funnels.memberMail.some(
        (member) => member.ledgerPartyId === deletedParty.shortcode,
      ),
    ).toBe(false);

    const sources = await readSourcesOverview(ctx.db, {
      shopGate: async () => ({
        provider: "shop",
        connected: false,
        status: "open",
        retryAt: null,
        streak: 0,
        upstream429Count: 0,
        localDeferralCount: 0,
        lastUpstream429At: null,
        lastErrorDetail: null,
        updatedAt: null,
      }),
      parcelAccount: async () => null,
    });
    expect(
      (sources.sourceDaysByMember ?? []).some(
        (entry) => entry.ledgerPartyId === deletedParty.shortcode,
      ),
    ).toBe(false);
  });
});
