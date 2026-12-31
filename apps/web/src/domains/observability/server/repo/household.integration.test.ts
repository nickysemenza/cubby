import { userId } from "@cubby/schemas/identifiers";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { fromPartial } from "@total-typescript/shoehorn";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  activityMember,
  markActivitySeen,
  readActivitySince,
} from "~/domains/observability/server/repo/activity-digest";
import { readFinanceAnomalies } from "~/domains/observability/server/repo/finance-anomalies";
import { readHouseholdPulse } from "~/domains/observability/server/repo/household-pulse";
import { readRecovery } from "~/domains/observability/server/repo/purchases";
import { readRecordTrace } from "~/domains/observability/server/repo/record-trace";
import { memberImportWorld } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { aiUsage } from "~/server/db/retained-tables";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { DatabaseFreshnessFake } from "~/server/testing/database-freshness";

const ctx = withTestDb();
afterEach(() => {
  vi.useRealTimers();
  setCfEnv(undefined);
});
it("serves this member's retained daytime pulse through a forced night refresh and keeps a cold night empty", async () => {
  await memberImportWorld(ctx.db, ctx.actor);
  const owner = new DatabaseFreshnessFake();
  setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-08-12T20:00:00Z"));
  const database = vi.fn(() => ctx.db);
  const inspect = vi.fn(async () => null);
  for (const hours of [0, 1, 23, 24]) {
    await insertFieldsFixture(ctx.db, "run", {
      purpose: "derived_refresh",
      trigger: "scheduled",
      actorName: "Sample",
      actorUserId: ctx.actor.userId,
      actorEmail: "sample@example.test",
      createdAt: new Date(Date.now() - hours * 3600000),
      status: "completed",
      routine: true,
    });
  }
  const day = await readHouseholdPulse(ctx.actor.userId, database, inspect);
  expect(day.data?.runsByHour).toEqual([1, ...Array<number>(21).fill(0), 1, 1]);
  expect(day.data?.sourceHeartbeats.map((h) => h.key)).toEqual([
    "gmail",
    "shop",
    "bank",
    "caldav",
  ]);
  expect(day.data?.vitals.pantryRecountAgeDays).toBeNull();
  expect(day.data?.paidAiWeekCents).toBe(0);
  for (const [billingReason, chargedCost] of [
    ["standard", 0.615],
    ["plan", 0],
    ["subscriber_credit", 0],
  ] as const) {
    await repositoryQueries(ctx.db)
      .insert(aiUsage)
      .values({
        feature: "synthetic-pulse",
        provider: "synthetic",
        model: "synthetic",
        operation: "synthetic.pulse",
        durationMs: 1,
        standardCost: 3,
        chargedCost,
        createdAt: new Date(),
        costEvidence: { standard: null, charged: null, billingReason },
      });
  }
  expect(
    (await readHouseholdPulse(ctx.actor.userId, database, inspect, true)).data
      ?.paidAiWeekCents,
  ).toBe(62);
  vi.setSystemTime(new Date("2026-08-13T06:00:00Z"));
  const night = await readHouseholdPulse(
    ctx.actor.userId,
    database,
    inspect,
    true,
  );
  expect(night).toMatchObject({
    meta: { nightMode: true, fromCache: true },
    data: {
      blockedProviderCount: null,
      caughtUpSentence:
        "Quiet hours, resumes at 7 AM · Provider status unavailable",
      statusTone: "quiet",
    },
  });
  const mark = await markActivitySeen(ctx.db, ctx.actor.userId);
  expect(
    (await readHouseholdPulse(ctx.actor.userId, database, inspect)).data
      ?.handledDigest.sinceAt,
  ).toBe(mark.activitySeenAt);
  expect(
    (
      await readHouseholdPulse(
        userId.parse("synthetic-cold-member"),
        database,
        inspect,
        true,
      )
    ).data,
  ).toBeNull();
  expect(database).toHaveBeenCalledTimes(2);
  expect(inspect).toHaveBeenCalledTimes(2);
});
it("keeps a member's question count out of the pulse their delegated agents read, whichever is cached first", async () => {
  const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
  const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic other member",
    kind: "member",
  });
  const purchase = await insertFieldsFixture(ctx.db, "purchase", {
    vendorId: vendor.id,
    date: "2026-08-01",
    purchaserOverrideId: party.id,
  });
  const repairAsk = {
    slot: "order",
    order: {
      orderKey: "synthetic-1",
      orderId: "synthetic-1",
      url: "https://shop.example/orders/synthetic-1",
      saved: null,
      had: null,
    },
  };
  await repositoryQueries(ctx.db)
    .insert(needsYouQuestion)
    .values(
      [
        { memberPartyId: null },
        { memberPartyId: party.id },
        { memberPartyId: other.id },
        { memberPartyId: party.id, metadata: { repairAsk } },
      ].map((row, index) => ({
        dedupeKey: `synthetic:pulse:${index}`,
        kind: "triage_decision" as const,
        clusterKey: "synthetic",
        prompt: "Synthetic question?",
        primaryEntity: "purchase",
        primaryEntityId: purchase.id,
        primaryShortcode: purchase.shortcode,
        actions: [],
        ...row,
      })),
    );
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-08-12T20:00:00Z"));
  const counts = { direct: 4, delegated: 1 };
  for (const order of [
    ["direct", "delegated"],
    ["delegated", "direct"],
  ] as const) {
    const owner = new DatabaseFreshnessFake();
    setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
    // The second pass answers from what the first one saved.
    for (const fromCache of [false, true])
      for (const caller of order)
        expect(
          await readHouseholdPulse(
            ctx.actor.userId,
            () => ctx.db,
            async () => null,
            false,
            true,
            caller === "direct",
          ),
        ).toMatchObject({
          meta: { fromCache },
          data: { needsYouCount: counts[caller] },
        });
  }
});
it("uses the calling member's saved activity watermark and honors an explicit cutoff", async () => {
  await memberImportWorld(ctx.db, ctx.actor);
  expect((await activityMember(ctx.db, ctx.actor.userId)).since).toBeNull();
  const mark = await markActivitySeen(ctx.db, ctx.actor.userId);
  expect((await readActivitySince(ctx.db, ctx.actor.userId)).sinceAt).toBe(
    mark.activitySeenAt,
  );
  const since = "2026-01-02T00:00:00.000Z";
  expect(
    (await readActivitySince(ctx.db, ctx.actor.userId, since)).sinceAt,
  ).toBe(since);
});
it("finds an overdue regular bill, a category spike and an unallocated purchase at Expense grain", async () => {
  const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
  const cat = await insertFieldsFixture(ctx.db, "spendingCategory", {
    name: "Synthetic services",
  });
  const dates = ["2026-02-01", "2026-03-03", "2026-04-02"];
  for (const date of dates) {
    const p = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date,
      statedTotal: 99999n,
    });
    await insertFieldsFixture(ctx.db, "expense", {
      name: "Synthetic bill",
      date,
      purchaseId: p.id,
      cost: 6000n,
      lineKind: "principal",
      costType: "services",
      spendingCategoryId: cat.id,
    });
  }
  await insertFieldsFixture(ctx.db, "expense", {
    name: "Synthetic one-off",
    date: "2026-05-01",
    cost: 18000n,
    lineKind: "principal",
    costType: "services",
    spendingCategoryId: cat.id,
  });
  const account = await createRepoEntity(ctx, "financialAccount", {
    name: "Synthetic card",
  });
  const transaction = async (description: string, date: string) =>
    (
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: account.output.id,
        kind: "purchase",
        status: "posted",
        postedDate: date,
        amount: 42.5,
        rawDescription: description,
      })
    ).output;
  const older = await transaction("Synthetic unbooked charge", "2026-04-23");
  const direct = await transaction("Synthetic booked charge", "2026-04-15");
  await insertFieldsFixture(ctx.db, "expense", {
    name: "Synthetic direct charge",
    date: "2026-04-15",
    lineKind: "principal",
    costType: "services",
    bookingTransactionCode: direct.id,
    cost: 4250n,
  });
  await transaction("Synthetic charge at the seven-day boundary", "2026-04-27");
  const result = await readFinanceAnomalies(
    ctx.db,
    new Date("2026-05-04T18:00:00Z"),
  );
  expect(result.unmatchedSettlements).toEqual([
    {
      transactionShortcode: older.id,
      description: "Synthetic unbooked charge",
      postedAt: "2026-04-23",
      amountCents: 4250,
      daysOpen: 11,
    },
  ]);
  const recovery = await readRecovery(ctx.db);
  expect(
    recovery
      .filter((entry) => entry.kind === "unallocated_charge")
      .reduce((total, entry) => total + entry.orderCount, 0),
  ).toBe(2);
  expect(result.missingRecurringBills).toContainEqual({
    vendorShortcode: vendor.shortcode,
    vendorName: vendor.name,
    cadenceDays: 30,
    daysSinceLast: 32,
    typicalCents: 6000,
  });
  expect(result.unsettledPurchases.map((p) => p.totalCents)).toEqual([
    6000, 6000, 6000,
  ]);
  expect(result.categorySpikes).toContainEqual({
    categoryShortcode: cat.shortcode,
    categoryName: cat.name,
    current30dCents: 18000,
    trailingAvgCents: 6000,
    deltaPct: 200,
  });
});
it("traces one expense to its purchase and product without crossing to other purchases of that product", async () => {
  const { vendor, party } = await memberImportWorld(ctx.db, ctx.actor);
  const product = await insertFieldsFixture(ctx.db, "product", {
    name: "Synthetic trace product",
  });
  const account = await insertWithShortcode(ctx.db, "vendorAccount", {
    vendorId: vendor.id,
    ledgerPartyId: party.id,
  });
  const order = await insertFieldsFixture(ctx.db, "purchase", {
    vendorAccountId: account.id,
    vendorId: vendor.id,
  });
  const line = await insertFieldsFixture(ctx.db, "expense", {
    name: "Synthetic trace line",
    lineKind: "principal",
    purchaseId: order.id,
    productId: product.id,
    costType: "services",
  });
  const other = await insertFieldsFixture(ctx.db, "purchase", {
    vendorId: vendor.id,
  });
  await insertFieldsFixture(ctx.db, "expense", {
    name: "Another order",
    lineKind: "principal",
    purchaseId: other.id,
    productId: product.id,
    costType: "services",
  });
  const trace = await readRecordTrace(ctx.db, line.shortcode, party.id);
  expect(trace.root.shortcode).toBe(line.shortcode);
  expect(trace.steps.map((s) => s.shortcode)).toEqual([
    order.shortcode,
    line.shortcode,
    product.shortcode,
    vendor.shortcode,
    account.shortcode,
  ]);
  const compact = await readRecordTrace(ctx.db, line.shortcode, party.id, true);
  expect(compact.steps.map((step) => step.shortcode)).toEqual(
    trace.steps.map((step) => step.shortcode),
  );
  expect(compact.steps.map((step) => step.label)).toEqual(
    trace.steps.map((step) => step.shortcode),
  );
  const anonymous = await readRecordTrace(ctx.db, line.shortcode, null, true);
  expect(anonymous.steps.map((step) => step.shortcode)).toEqual(
    trace.steps
      .map((step) => step.shortcode)
      .filter((code) => code !== account.shortcode),
  );
  await expect(
    readRecordTrace(ctx.db, account.shortcode, null),
  ).rejects.toThrow("No unique visible record");
  expect(trace.steps.filter((s) => s.isRoot)).toHaveLength(1);
});

it("traces an import receipt through the retained statement row to its occurrence", async () => {
  const { party } = await memberImportWorld(ctx.db, ctx.actor);
  const receipt = await recordSourceTransactionRecords(
    ctx.db,
    recordSourceTransactionRecordsInput.parse({
      import: {
        source: "monarch",
        label: "Synthetic statement",
        fingerprint: "synthetic-pulse-import",
        dateKind: "transaction",
        rowCountDeclared: 1,
        notes: null,
      },
      rows: [
        {
          rowPosition: 1,
          accountDescriptor: "Synthetic card",
          statementDate: "2026-08-01",
          providerAmount: -10,
          merchant: "Synthetic merchant",
          rawDescription: "Synthetic charge",
          sourceCategory: null,
          providerStatus: "posted",
          providerNotes: null,
        },
      ],
    }),
    ctx.actor,
  );
  const trace = await readRecordTrace(ctx.db, receipt.batchId!, party.id);
  expect(trace.steps.map((s) => s.entity)).toEqual([
    "transactionImport",
    "sourceTransactionRecord",
  ]);
  const reverse = await readRecordTrace(
    ctx.db,
    trace.steps[1]!.shortcode,
    party.id,
  );
  expect(reverse.steps.map((s) => s.shortcode)).toEqual(
    trace.steps.map((s) => s.shortcode),
  );
});

it("excludes stale historical non-terminal shipments from arriving and keeps outForDelivery recent", async () => {
  const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-08-12T20:00:00Z"));
  const productA = await insertFieldsFixture(ctx.db, "product", {
    name: "Synthetic Air Filter",
  });
  const productB = await insertFieldsFixture(ctx.db, "product", {
    name: "Synthetic Seal Kit",
  });
  const order = await insertFieldsFixture(ctx.db, "purchase", {
    vendorId: vendor.id,
    date: "2026-08-10",
  });
  await insertFieldsFixture(ctx.db, "expense", {
    name: "Filter line",
    date: "2026-08-10",
    purchaseId: order.id,
    productId: productA.id,
    cost: 4500n,
    lineKind: "principal",
    costType: "materials",
  });
  await insertFieldsFixture(ctx.db, "expense", {
    name: "Seal line",
    date: "2026-08-10",
    purchaseId: order.id,
    productId: productB.id,
    cost: 1200n,
    lineKind: "principal",
    costType: "materials",
  });
  const record = async (
    key: string,
    kind: "out_for_delivery" | "in_transit",
    at: string,
    purchaseId: typeof order.shortcode | null = null,
  ) => {
    const res = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: `https://tracking.example/${key}`,
          externalKey: key,
          capturedAt: "2026-08-12T19:00:00Z",
          content: `Synthetic tracking ${key}`,
        },
        purchaseId,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: key,
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "Synthetic Carrier",
            trackingNumber: key,
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: `${key}-1`,
                kind,
                timeBasis: "stated_event",
                time: { kind: "instant", value: at },
                rawStatus: kind,
                location: null,
                carrierId: null,
                carrierName: "Synthetic Carrier",
                trackingNumber: key,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    return res.shipmentIds[0]!;
  };
  await record("OLD-BACKFILL-1", "out_for_delivery", "2026-06-01T15:00:00Z");
  const agedOut = await record(
    "AGED-OUT-1",
    "out_for_delivery",
    "2026-08-01T15:00:00Z",
  );
  const todayOut = await record(
    "TODAY-OUT-1",
    "out_for_delivery",
    "2026-08-12T15:00:00Z",
    order.shortcode,
  );
  const inTransit = await record(
    "RECENT-TRANSIT-1",
    "in_transit",
    "2026-08-08T15:00:00Z",
  );
  const pulse = await readHouseholdPulse(
    ctx.actor.userId,
    () => ctx.db,
    async () => null,
    true,
  );
  const arriving = pulse.data?.arriving ?? [];
  expect(
    arriving.map((a) => ({
      shortcode: a.shipmentShortcode,
      outForDelivery: a.outForDelivery,
      itemSummary: a.itemSummary,
      itemCount: a.itemCount,
    })),
  ).toEqual([
    {
      shortcode: todayOut,
      outForDelivery: true,
      itemSummary: "Synthetic Air Filter + 1 more",
      itemCount: 2,
    },
    {
      shortcode: inTransit,
      outForDelivery: false,
      itemSummary: null,
      itemCount: 0,
    },
    {
      shortcode: agedOut,
      outForDelivery: false,
      itemSummary: null,
      itemCount: 0,
    },
  ]);
});
