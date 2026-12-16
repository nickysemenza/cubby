import { entitySchema } from "@cubby/schemas/entity";
import { taskStatusSchema } from "@cubby/schemas/task-fields";
import { testUserId } from "@cubby/schemas/testing";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { householdDaysAgo } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import { task } from "~/server/db/schema";
import { recordShipmentEvidence } from "~/server/domains/shipment/repo/evidence";
import { workQueueComposition } from "~/server/domains/work/service/work-queue-composition";

import { readRecordWorkQueueWith, readWorkCausesWith } from "./work-queue";

describe("household Work discovery", () => {
  const ctx = withTestDb();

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
