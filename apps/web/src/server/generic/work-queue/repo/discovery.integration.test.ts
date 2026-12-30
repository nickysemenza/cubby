import { entitySchema } from "@cubby/schemas/entity";
import { taskStatusSchema } from "@cubby/schemas/task-fields";
import { testUserId } from "@cubby/schemas/testing";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { insertPurchaseEventRows } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { workQueueComposition } from "~/domains/work/server/service/work-queue-composition";
import { householdDaysAgo } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { shipment, shipmentItem, task } from "~/server/db/schema";
import { setDataException } from "~/server/generic/data-quality/repo/exceptions";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";

import { readRecordWorkQueueWith, readWorkCausesWith } from "./work-queue";

describe("household Work discovery", () => {
  const ctx = withTestDb();

  it("groups recent incoming parcels by order and pages newest first", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const carrier = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Test carrier",
    });
    const parcel = async (orderId: string, age: number, reviewed = false) => {
      const result = await insertFieldsFixture(ctx.db, "shipment", {
        name: "Box",
        purpose: "incoming",
        orderId,
        carrierId: carrier.id,
        purchaseAssociationReviewed: reviewed,
      });
      await getDb(ctx.db)
        .update(shipment)
        .set({ createdAt: new Date(householdDaysAgo(age) + "T12:00:00Z") })
        .where(eq(shipment.id, result.id));
      return result;
    };
    const older = await parcel("one", 10);
    const sibling = await parcel("two", 3);
    const recent = await parcel("two", 1);
    await parcel("reviewed", 0, true);
    await parcel("stale", 40);
    const composition = await workQueueComposition();
    const page = (cursor?: string) =>
      readWorkCausesWith(ctx.db, composition, {
        memberPartyId: member.id,
        memberOnly: true,
        recordsOnly: true,
        input: {
          cause: "shipment-order-gap///evidence_wait",
          order: "newest",
          limit: 1,
          cursor,
        },
      });
    const first = await page();
    expect(first.items).toMatchObject([{ id: recent.shortcode, name: "Box" }]);
    expect(first.nextCursor).toBeTruthy();
    const second = await page(first.nextCursor ?? undefined);
    expect(second.items.map((row) => row.id)).toEqual([sibling.shortcode]);
    const siblingGroup = first.items[0]?.key.split(":")[1];
    expect(siblingGroup).toBeTruthy();
    expect(second.items[0]?.key.split(":")[1]).toBe(siblingGroup);
    const third = await page(second.nextCursor ?? undefined);
    expect(third.items.map((row) => row.id)).toEqual([older.shortcode]);
    const olderGroup = third.items[0]?.key.split(":")[1];
    expect(olderGroup).toBeTruthy();
    expect(olderGroup).not.toBe(siblingGroup);
    expect(third.nextCursor).toBeFalsy();
    const item = await insertFieldsFixture(ctx.db, "product", {
      name: "Fixture product",
    });
    await getDb(ctx.db)
      .insert(shipmentItem)
      .values(
        [older, recent].map((row) => ({
          shipmentId: row.id,
          productId: item.id,
        })),
      );
    const photos = await readWorkCausesWith(ctx.db, composition, {
      memberPartyId: member.id,
      memberOnly: true,
      recordsOnly: true,
      input: {
        cause: "shipment-product-photo///evidence_wait",
        order: "newest",
      },
    });
    expect(photos.items.map((row) => row.id)).toEqual([item.shortcode]);
  });

  it("batches the composed gaps and preserves owner fences, pages and completion", async () => {
    const day = householdDaysAgo(2);
    const otherUser = testUserId("discovery-other");
    await getDb(ctx.db).insert(user).values({
      id: otherUser,
      name: "Synthetic other member",
      email: "discovery-other@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
      userId: otherUser,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic order vendor",
    });
    const account = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: member.id,
    });
    const order = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: account.id,
      date: day,
      itemizationExpectation: "required",
    });
    await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: account.id,
      date: day,
      itemizationExpectation: "required",
      lifecycleDisposition: "cancelled",
    });
    const trackingNumber = "EXAMPLE-123";
    const parcel = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/package",
          externalKey: "discovery-fixture",
          capturedAt: `${day}T19:00:00Z`,
          content: "Synthetic tracking evidence",
        },
        purchaseId: null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: trackingNumber,
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: null,
            trackingNumber,
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "synthetic-pickup",
                kind: "carrier_possession",
                timeBasis: "stated_event",
                time: { kind: "date", value: day },
                rawStatus: "Synthetic pickup",
                location: null,
                carrierId: null,
                carrierName: null,
                trackingNumber,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    await insertFieldsFixture(ctx.db, "shipment", {
      name: "Synthetic untracked parcel",
      purpose: "incoming",
    });
    const recipe = await insertFieldsFixture(ctx.db, "recipe", {
      name: "Synthetic recipe awaiting totals",
    });
    const project = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic overdue project",
      status: "in_progress",
      endDate: day,
    });
    const overdue = await insertFieldsFixture(ctx.db, "task", {
      name: "Synthetic past deadline",
      dueDate: day,
    });
    await insertFieldsFixture(ctx.db, "task", {
      name: "Synthetic deadline less urgent",
      dueDate: day,
      dueEndDate: householdDaysAgo(-2),
    });
    await getDb(ctx.db).execute(sql`
      WITH identities AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT gen_random_uuid(), ${entitySchema.enum.task}, 'TSK-' || lpad(i::text, 5, '0')
        FROM generate_series(1, 1000) AS i
        RETURNING id, shortcode
      )
      INSERT INTO "Task" (id, shortcode, name, status, "dueDate")
      SELECT id, shortcode, 'Synthetic completed task', ${taskStatusSchema.enum.done}, ${day}::date FROM identities
    `);
    const plant = await insertFieldsFixture(ctx.db, "plant", {
      name: "Synthetic plant",
    });
    const planting = await insertFieldsFixture(ctx.db, "planting", {
      plantId: plant.id,
      status: "growing",
    });
    await insertFieldsFixture(ctx.db, "planting", { plantId: plant.id });
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic unplaced product",
    });
    const location = await insertFieldsFixture(ctx.db, "location", {
      name: "Unknown",
      type: "room",
    });
    const stock = await insertFieldsFixture(ctx.db, "inventory", {
      productId: product.id,
      locationId: location.id,
      amountValue: 1,
      amountUnit: "each",
    });
    const plan = await insertFieldsFixture(ctx.db, "expense", {
      name: "Synthetic missed plan",
      costType: "materials",
      date: day,
      future: true,
    });
    await insertFieldsFixture(ctx.db, "expense", {
      name: "Synthetic spent expense",
      costType: "materials",
      date: day,
      future: false,
    });

    const composition = await workQueueComposition();
    const expected = {
      "purchase-missing-items": order.shortcode,
      "shipment-missing-carrier": parcel.shipmentIds[0],
      "recipe-totals-stale": recipe.shortcode,
      "project-missed-end": project.shortcode,
      "task-overdue": overdue.shortcode,
      "planting-missing-start": planting.shortcode,
      "inventory-unknown-location": stock.shortcode,
      "expense-past-due-plan": plan.shortcode,
    };
    const input = { reason: Object.keys(expected) };
    const viewer = { memberPartyId: member.id, memberOnly: true };
    const client = getDb(ctx.db);
    const spy = vi.spyOn(client, "execute");
    try {
      const batched = await readWorkCausesWith(ctx.db, composition, {
        ...viewer,
        input,
      });
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockClear();
      const individual = await readWorkCausesWith(
        ctx.db,
        {
          ...composition,
          sources: composition.sources.map((source) => ({
            ...source,
            setBased: undefined,
          })),
        },
        { ...viewer, input },
      );
      expect(spy).toHaveBeenCalledTimes(8);
      expect(batched.totalCount).toBe(8);
      expect(batched.causes).toEqual(individual.causes);
      for (const cause of batched.causes) {
        const page = await readWorkCausesWith(ctx.db, composition, {
          ...viewer,
          input: { cause: cause.key, limit: 1 },
        });
        expect(page.items.map((item) => item.id)).toEqual([
          expected[cause.source as keyof typeof expected],
        ]);
        expect(page.items[0]?.link).toEqual({ kind: "record" });
      }
    } finally {
      spy.mockRestore();
    }

    const deniedViewer = { memberPartyId: other.id, memberOnly: true };
    const denied = await readWorkCausesWith(ctx.db, composition, {
      ...deniedViewer,
      input,
    });
    expect(denied.totalCount).toBe(7);
    expect(denied.causes.map(({ source }) => source)).not.toContain(
      "purchase-missing-items",
    );
    const deniedPage = await readWorkCausesWith(ctx.db, composition, {
      ...deniedViewer,
      input: { cause: "purchase-missing-items///member_hold" },
    });
    expect(deniedPage.items).toEqual([]);
    const deniedRecord = await readRecordWorkQueueWith(ctx.db, composition, {
      ...deniedViewer,
      id: order.shortcode,
    });
    expect(deniedRecord.items.map(({ key }) => key)).not.toContain(
      `purchase-missing-items:${order.shortcode}`,
    );

    await setDataException(
      ctx.db,
      {
        entityId: order.shortcode,
        check: "purchase_itemization",
        reason: "unavailable",
        note: "The synthetic archive expired.",
      },
      ctx.actor,
    );
    const parked = await readRecordWorkQueueWith(ctx.db, composition, {
      ...viewer,
      id: order.shortcode,
    });
    expect(parked.items.map((item) => item.key)).not.toContain(
      `purchase-missing-items:${order.shortcode}`,
    );
    const bank = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic tender",
      identity: { kind: "bank_account", accountType: "checking" },
      ledgerPartyId: other.id,
    });
    const charge = await seedBankTransaction(ctx.db, {
      accountId: bank.id,
      kind: "purchase",
      status: "pending",
      amount: moneyToMinor(10),
      postedDate: null,
      transactionDate: day,
      merchant: "Unrelated payment",
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: charge.id,
      purchaseId: order.id,
      amountMinor: moneyToMinor(10),
    });

    await setDataException(
      ctx.db,
      {
        entityId: order.shortcode,
        check: "settlement_reference",
        reason: "unavailable",
        note: "Synthetic pending charge",
      },
      ctx.actor,
    );
    const invoice = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: account.id,
      date: day,
      statedTotal: moneyToMinor(20),
    });
    await insertFieldsFixture(ctx.db, "expense", {
      name: "Invoice",
      purchaseId: invoice.id,
      costType: "materials",
      cost: moneyToMinor(15),
      date: day,
      future: false,
    });
    const payment = await seedBankTransaction(ctx.db, {
      accountId: bank.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(20),
      postedDate: day,
      transactionDate: day,
      merchant: "Synthetic invoice",
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: payment.id,
      purchaseId: invoice.id,
      amountMinor: moneyToMinor(20),
    });
    await publishQualityFixtures(ctx.db, "purchase");
    const allInvoiceWork = await readRecordWorkQueueWith(ctx.db, composition, {
      ...viewer,
      memberOnly: false,
      id: invoice.shortcode,
    });
    expect(allInvoiceWork.items.flatMap((item) => item.reasonKeys)).toContain(
      "paperwork_mismatch",
    );
    // A source-owned check must not carry the entire household score or
    // another member's settlement result in its drill-down.
    const scoped = await readRecordWorkQueueWith(ctx.db, composition, {
      ...viewer,
      id: invoice.shortcode,
    });
    expect(scoped.items.length).toBeGreaterThan(0);
    expect(scoped.items.flatMap((item) => item.reasonKeys)).not.toContain(
      "paperwork_mismatch",
    );
    expect(scoped.items.every((item) => item.dataQuality === null)).toBe(true);
    expect(JSON.stringify(scoped.items)).not.toContain("paperwork_mismatch");
    const checks = await readWorkCausesWith(ctx.db, composition, {
      ...viewer,
      input: { reason: "purchase_itemization_expectation" },
    });
    const detail = await readWorkCausesWith(ctx.db, composition, {
      ...viewer,
      input: { cause: checks.causes[0]!.key },
    });
    const invoiceRow = detail.items.find(
      (item) => item.id === invoice.shortcode,
    );
    expect(invoiceRow?.assessments).toContainEqual({
      check: "purchase_itemization_expectation",
      state: "unresolved",
    });
    expect(JSON.stringify(invoiceRow?.assessments)).not.toContain(
      "paperwork_mismatch",
    );
    expect(JSON.stringify(invoiceRow?.assessments)).not.toContain(
      "settlement_reference",
    );
    const orderRow = detail.items.find((item) => item.id === order.shortcode);
    expect(orderRow?.assessments).toContainEqual(
      expect.objectContaining({
        check: "purchase_itemization",
        state: "waiting",
        reason: "unavailable",
        recordedAt: expect.any(String),
      }),
    );
    expect(JSON.stringify(orderRow?.assessments)).not.toContain(
      "synthetic archive",
    );
    const waitReasons = async (memberOnly: boolean) =>
      (
        await readRecordWorkQueueWith(ctx.db, composition, {
          ...viewer,
          memberOnly,
          id: order.shortcode,
        })
      ).items
        .filter((row) => row.key.startsWith("waiting:"))
        .flatMap((row) => row.reasonKeys);
    expect(await waitReasons(false)).toContain("settlement_reference");
    const memberWaitReasons = await waitReasons(true);
    expect(memberWaitReasons).not.toContain("settlement_reference");
    expect(memberWaitReasons).toContain("purchase_itemization");
    const box = await insertFieldsFixture(ctx.db, "shipment", {
      name: "Box without contents",
      purpose: "incoming",
      purchaseId: order.id,
    });
    const contents = async (memberPartyId: typeof member.id) =>
      (
        await readWorkCausesWith(ctx.db, composition, {
          memberPartyId,
          memberOnly: true,
          input: { reason: ["shipment_contents"] },
        })
      ).totalCount;
    await publishQualityFixtures(ctx.db, "shipment");
    expect(await contents(member.id)).toBe(1);
    expect(await contents(other.id)).toBe(0);
    await getDb(ctx.db)
      .insert(shipmentItem)
      .values({ shipmentId: box.id, productId: product.id });
    await publishQualityFixtures(ctx.db, "shipment");
    expect(await contents(member.id)).toBe(0);
    await getDb(ctx.db)
      .update(task)
      .set({ status: "done" })
      .where(eq(task.id, overdue.id));
    const resolved = await readRecordWorkQueueWith(ctx.db, composition, {
      ...viewer,
      id: overdue.shortcode,
    });
    expect(resolved.items.map(({ key }) => key)).not.toContain(
      `task-overdue:${overdue.shortcode}`,
    );
  });
});
