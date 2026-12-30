import { imageId } from "@cubby/schemas/identifiers";
import { FAST_MODEL } from "@cubby/schemas/values/ai/models";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { deleteImages } from "~/domains/image/server/repo/image";
import { readLocationAiDescription } from "~/domains/location/server/repo/ai-description";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  answer,
  inventoryEntry,
  location as locationTable,
} from "~/server/db/schema";
import { buildEntityReport } from "~/server/generic/entity-report/repo";
import { withTestRunExecution } from "~/server/testing/background-queue";
import {
  createImageFixture,
  createLocationFixture,
  insertEntityAttachments,
  makeLocationInput,
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { assertWorkflowEffect } from "~/server/workflows/runs/execution";

import {
  approveDetectedInventoryItem,
  describeLocation,
  detectInventoryItems,
  type LocationVisionAiPort,
} from "./location-vision";

/**
 * `describeLocation` writes the description before it returns, so a client cannot read "what it
 * was before" afterwards. The server says it, in the answer, so web and native both review the
 * same previous-versus-new pair without snapshotting a record that refetches underneath them.
 */
describe("describeLocation previous description", () => {
  const ctx = withTestDb();

  const portSaying = (description: string): LocationVisionAiPort => ({
    describeLocation: async () => ({ description, confidence: "high" }),
    detectInventoryItems: async () => {
      throw new Error("not used");
    },
  });

  // Paid results may be cached, but a cancelled Job or changed source cannot
  // make a new location analysis visible after the provider returns.
  it.each(["cancelled", "source_changed"])(
    "rejects a %s background description",
    async (change) => {
      const location = await createLocationFixture(
        ctx.db,
        makeLocationInput({ name: "Synthetic current shelf" }),
        ctx.actor,
      );
      const photo = await createImageFixture(
        ctx.db,
        "synthetic-stale-description",
      );
      await insertEntityAttachments(ctx.db, {
        entityId: location.entityId,
        imageId: photo.id,
        sortOrder: 0,
      });
      const runId = await ensureRun(ctx.db, ctx.actor, {
        purpose: "background",
        trigger: "manual",
      });
      let cancelled = false;
      const fenced = <T>(work: (tx: typeof ctx.db) => Promise<T>) =>
        withTransactionDatabase(ctx.db, async (tx) => {
          await assertWorkflowEffect(tx);
          return work(tx);
        });
      const ai: LocationVisionAiPort = {
        detectInventoryItems: async () => {
          throw new Error("not used");
        },
        describeLocation: async () => {
          if (change === "cancelled") cancelled = true;
          else
            await getDb(ctx.db)
              .update(locationTable)
              .set({ name: "Synthetic changed shelf" })
              .where(eq(locationTable.id, location.entityId));
          return { description: "Synthetic stale answer", confidence: "high" };
        },
      };
      await expect(
        withTestRunExecution(
          ctx.db,
          runId,
          () =>
            describeLocation(ctx.db, location.entityId, { runId }, ai, fenced),
          { isCancelled: () => cancelled },
        ),
      ).rejects.toThrow(
        change === "cancelled"
          ? /Workflow execution interrupted: cancelled/
          : /Location inputs changed/,
      );
      expect(
        await readLocationAiDescription(ctx.db, location.entityId),
      ).toBeNull();
    },
  );

  // An uncommitted image deletion is invisible to ordinary fingerprint reads.
  // Publication must wait for that writer and reject its removed-photo result.
  it("rejects a description overlapping an uncommitted analyzed image deletion", async () => {
    const location = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic disappearing photo" }),
      ctx.actor,
    );
    const photo = await createImageFixture(
      ctx.db,
      "synthetic-overlapping-location-photo",
    );
    await insertEntityAttachments(ctx.db, {
      entityId: location.entityId,
      imageId: photo.id,
      sortOrder: 0,
    });
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "background",
      trigger: "manual",
    });
    const fenced = <T>(work: (tx: typeof ctx.db) => Promise<T>) =>
      withTransactionDatabase(ctx.db, async (tx) => {
        await assertWorkflowEffect(tx);
        return work(tx);
      });
    const deleted = Promise.withResolvers<void>();
    const allowCommit = Promise.withResolvers<void>();
    const deletion = withTransactionDatabase(ctx.db, async (tx) => {
      await deleteImages(tx, [imageId.parse(photo.id)]);
      deleted.resolve();
      await allowCommit.promise;
    });
    await deleted.promise;
    let settled = false;
    const analysis = withTestRunExecution(ctx.db, runId, () =>
      describeLocation(
        ctx.db,
        location.entityId,
        { runId },
        portSaying("Synthetic removed-photo answer"),
        fenced,
      ),
    ).then(
      () => {
        settled = true;
        return null;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    try {
      await expect
        .poll(async () => {
          if (settled) return "published";
          const waiting = await getDb(ctx.db).execute(
            sql`SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND query ILIKE '%Image%' AND wait_event_type='Lock'`,
            "objects",
          );
          return waiting.length ? "blocked" : "starting";
        })
        .toBe("blocked");
    } finally {
      allowCommit.resolve();
      await deletion;
    }
    const error = await analysis;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Location inputs changed/);
    expect(
      await readLocationAiDescription(ctx.db, location.entityId),
    ).toBeNull();
  });

  it("returns the description that stood before this run, and null for the first", async () => {
    const location = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic shelf" }),
      ctx.actor,
    );
    const photo = await createImageFixture(ctx.db, "describe-previous");
    await insertEntityAttachments(ctx.db, {
      entityId: location.entityId,
      imageId: photo.id,
      sortOrder: 0,
    });
    const runId = await ensureRun(
      ctx.db,
      { ...ctx.actor, runId: null },
      {
        purpose: "background",
        trigger: "manual",
        notes: "Synthetic location analysis",
      },
    );

    const first = await describeLocation(
      ctx.db,
      location.entityId,
      { runId },
      portSaying("Two paint cans"),
    );
    expect(first.previousDescription).toBeNull();
    expect(first.description).toBe("Two paint cans");

    // A second photo changes the analysis fingerprint, so the next run reads again.
    const another = await createImageFixture(ctx.db, "describe-previous-two");
    await insertEntityAttachments(ctx.db, {
      entityId: location.entityId,
      imageId: another.id,
      sortOrder: 1,
    });
    const second = await describeLocation(
      ctx.db,
      location.entityId,
      { runId },
      portSaying("Paint cans and a tarp"),
    );
    expect(second.previousDescription).toBe("Two paint cans");
    expect(second.description).toBe("Paint cans and a tarp");

    // The section's report shows the same, current description (a correlated lookup that read
    // the analysis row's own id once returned nothing here).
    const report = await buildEntityReport(
      ctx.db,
      {
        slot: "location.ai-description",
        scope: { kind: "record", id: location.id },
      },
      async () => null,
      ctx.actor,
    );
    expect(report.blocks[0]).toMatchObject({
      kind: "records",
      rows: [{ title: "Paint cans and a tarp" }],
    });
  });
});

describe("detectInventoryItems provenance", () => {
  const ctx = withTestDb();

  // Regression: the declared standard model was recorded for an answer the
  // fast tier gave.
  it("records and reports the model and tier that answered", async () => {
    const location = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic detected shelf" }),
      ctx.actor,
    );
    const photo = await createImageFixture(ctx.db, "synthetic-detected-shelf");
    await insertEntityAttachments(ctx.db, {
      entityId: location.entityId,
      imageId: photo.id,
      sortOrder: 0,
    });
    const ai: LocationVisionAiPort = {
      describeLocation: async () => {
        throw new Error("not used");
      },
      detectInventoryItems: async (_images, _name, usage) => {
        usage.onAnswered?.(FAST_MODEL);
        usage.onProduced?.({ raw: "{}", tier: "fast" });
        return { items: [], summary: "Synthetic empty shelf." };
      },
    };
    const detect = () =>
      detectInventoryItems(
        ctx.db,
        location.entityId,
        { interactive: true },
        undefined,
        ai,
      );

    expect((await detect()).cache).toMatchObject({
      status: "miss",
      model: FAST_MODEL,
    });
    expect((await detect()).cache).toMatchObject({
      status: "hit",
      model: FAST_MODEL,
    });
    expect(
      await getDb(ctx.db)
        .select({ model: answer.model, tier: answer.tier })
        .from(answer)
        .where(eq(answer.recordKey, `location:${location.entityId}`)),
    ).toEqual([{ model: FAST_MODEL, tier: "fast" }]);
  });
});

// Concurrent approvals used to check the shelf before either inserted stock.
describe("location vision stock approval", () => {
  const ctx = withTestDb();

  it("receives one entry across two simultaneous approvals of the same Product", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic packaged soap" }),
      ctx.actor,
    );
    const location = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic supply shelf" }),
      ctx.actor,
    );
    const approve = () =>
      approveDetectedInventoryItem(
        ctx.db,
        {
          locationId: location.entityId,
          productId: product.id,
          item: {
            name: "Synthetic packaged soap",
            manufacturer: "",
            estimatedQuantity: 1,
            unit: "each",
            confidence: "high",
            evidence: "Synthetic printed label",
            isMisc: false,
          },
        },
        ctx.actor,
      );
    const results = await Promise.allSettled([approve(), approve()]);
    expect(results.map((result) => result.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(results).toContainEqual(
      expect.objectContaining({
        status: "rejected",
        reason: expect.objectContaining({
          message: expect.stringContaining("already stocked"),
        }),
      }),
    );
    expect(
      await getDb(ctx.db)
        .select({ amount: inventoryEntry.amountValue })
        .from(inventoryEntry)
        .where(eq(inventoryEntry.productId, product.entityId)),
    ).toEqual([{ amount: 1 }]);
  });
});
