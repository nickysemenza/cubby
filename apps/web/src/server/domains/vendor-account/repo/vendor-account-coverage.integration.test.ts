import { vendorAccountFiltersSchema } from "@cubby/schemas/entities/vendorAccount";
import { relatedPreviewInput } from "@cubby/schemas/related-view";
import { workQueueInput } from "@cubby/schemas/work-queue";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { updatePurchase } from "~/server/domains/purchase/repo/purchase";
import { readRecordWorkQueue as readCurrentRecordWorkQueue } from "~/server/domains/work/service/work-queue-read";
import { loadDataQualities } from "~/server/generic/data-quality/repo/hydrate";
import { getConnectedRecords } from "~/server/generic/entity-links/repo/connected-records";
import { loadRelatedPreviews } from "~/server/generic/entity-links/repo/related-view";
import { publishAllQualityFixtures } from "~/server/testing/quality.fixtures";
import {
  createImageFixture,
  insertEntityAttachments,
} from "~/server/testing/repo.fixtures";
import { readWorkQueueFixture as readCurrentWorkQueue } from "~/server/testing/work-queue.fixtures";

import { readVendorAccount, vendorAccountScaffold } from "./vendor-account";

// Failure modes: a vendor without purchases escapes logo work, duplicate
// problem/research branches produce two tasks for one logo, assigning an
// account leaves Purchase quality/work stale, or a shared vendor mixes members'
// purchases and counts (including deleted rows) in account previews.
describe("vendor identity and purchase account coverage", () => {
  const ctx = withTestDb();
  // Work queue quality branches read published rows.
  const readWorkQueue: typeof readCurrentWorkQueue = async (...args) => {
    await publishAllQualityFixtures(ctx.db);
    return readCurrentWorkQueue(...args);
  };
  const readRecordWorkQueue: typeof readCurrentRecordWorkQueue = async (
    ...args
  ) => {
    await publishAllQualityFixtures(ctx.db);
    return readCurrentRecordWorkQueue(...args);
  };

  it("queues one logo gap for a vendor with no purchases or accounts and clears it when fixed", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic new vendor",
      website: "https://vendor.example.test",
    });
    const quality = (
      await loadDataQualities(ctx.db, "vendor", [vendor.id])
    ).get(vendor.id);
    expect(quality?.gaps.map((gap) => gap.check)).toContain("vendor_logo");

    const work = await readRecordWorkQueue(ctx.db, {
      id: vendor.shortcode,
      memberPartyId: null,
      memberOnly: false,
    });
    expect(work.items.filter((row) => row.family === "research")).toHaveLength(
      1,
    );
    expect(work.items.find((row) => row.family === "research")).toMatchObject({
      entity: "vendor",
      family: "research",
      shared: true,
      gaps: [{ check: "vendor_logo" }],
    });
    const filtered = await readWorkQueue(ctx.db, {
      input: workQueueInput.parse({
        reason: ["vendor_logo"],
      }),
      memberPartyId: null,
      memberOnly: false,
    });
    expect(filtered.items.map((item) => item.id)).toContain(vendor.shortcode);

    const logo = await createImageFixture(ctx.db, "synthetic-new-vendor-logo");
    await insertEntityAttachments(ctx.db, {
      entityId: vendor.id,
      role: "logo",
      imageId: logo.id,
    });
    const fixed = await readRecordWorkQueue(ctx.db, {
      id: vendor.shortcode,
      memberPartyId: null,
      memberOnly: false,
    });
    expect(fixed.items).toEqual([]);
  });

  it("lowers Purchase quality for a missing account and clears its work after assignment", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic guest vendor",
    });
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic guest member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: member.id,
    });
    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      displayLabel: "Synthetic guest purchase",
      date: "2026-09-01",
    });
    const before = (
      await loadDataQualities(ctx.db, "purchase", [purchase.id])
    ).get(purchase.id);
    expect(before?.gaps.map((gap) => gap.check)).toContain(
      "purchase_vendor_account",
    );
    const input = workQueueInput.parse({
      reason: ["purchase_vendor_account"],
    });
    const work = await readWorkQueue(ctx.db, {
      input: input,
      memberPartyId: null,
      memberOnly: false,
    });
    expect(work.items.map((item) => item.id)).toContain(purchase.shortcode);

    await updatePurchase(
      ctx.db,
      purchase.shortcode,
      { vendorAccountId: account.shortcode },
      ctx.actor,
    );
    const after = (
      await loadDataQualities(ctx.db, "purchase", [purchase.id])
    ).get(purchase.id);
    expect(after?.gaps.map((gap) => gap.check)).not.toContain(
      "purchase_vendor_account",
    );
    const fixed = await readWorkQueue(ctx.db, {
      input: input,
      memberPartyId: null,
      memberOnly: false,
    });
    expect(fixed.items.map((item) => item.id)).not.toContain(
      purchase.shortcode,
    );
  });

  it("expects no vendor account on a Purchase from a vendor with no order evidence", async () => {
    const settleUp = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic shared-expense app",
      orderEvidence: "not_expected",
    });
    const unclassified = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic unclassified vendor",
    });
    const purchaseFrom = (vendorId: typeof settleUp.id) =>
      insertWithShortcode(ctx.db, "purchase", {
        vendorId,
        displayLabel: "Synthetic settle-up",
        date: "2026-09-01",
      });
    const settleUpPurchase = await purchaseFrom(settleUp.id);
    const unclassifiedPurchase = await purchaseFrom(unclassified.id);
    const quality = await loadDataQualities(ctx.db, "purchase", [
      settleUpPurchase.id,
      unclassifiedPurchase.id,
    ]);
    expect(
      quality.get(settleUpPurchase.id)?.gaps.map((gap) => gap.check),
    ).not.toContain("purchase_vendor_account");
    expect(
      quality.get(unclassifiedPurchase.id)?.gaps.map((gap) => gap.check),
    ).toContain("purchase_vendor_account");
  });

  it("previews only each account's latest three live purchases and counts all its purchases", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic shared vendor",
    });
    const firstMember = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic member A",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const secondMember = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic member B",
      kind: "member",
    });
    const first = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: firstMember.id,
    });
    const second = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: secondMember.id,
    });
    const purchases = [];
    for (const day of [1, 2, 3, 4]) {
      purchases.push(
        await insertWithShortcode(ctx.db, "purchase", {
          vendorId: vendor.id,
          vendorAccountId: first.id,
          displayLabel: `Synthetic purchase ${day}`,
          date: `2026-09-0${day}`,
        }),
      );
    }
    const other = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: second.id,
      date: "2026-09-09",
    });
    await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-10",
    });
    await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: first.id,
      date: "2026-09-11",
      deletedAt: new Date(),
    });

    const previews = await loadRelatedPreviews(
      ctx.db,
      relatedPreviewInput.parse({
        source: "vendorAccount",
        sourceIds: [first.shortcode, second.shortcode],
        relationKeys: ["vendorAccount.purchases"],
      }),
    );
    const firstPreview = previews.find(
      (preview) => preview.sourceId === first.shortcode,
    );
    expect(firstPreview?.totalCount).toBe(4);
    expect(firstPreview?.items.map((item) => item.id)).toEqual(
      purchases
        .slice(1)
        .reverse()
        .map((purchase) => purchase.shortcode),
    );
    expect(firstPreview?.items.map((item) => item.label)).toEqual([
      "Synthetic purchase 4",
      "Synthetic purchase 3",
      "Synthetic purchase 2",
    ]);
    const secondPreview = previews.find(
      (preview) => preview.sourceId === second.shortcode,
    );
    expect(secondPreview?.totalCount).toBe(1);
    expect(secondPreview?.items.map((item) => item.id)).toEqual([
      other.shortcode,
    ]);
    expect(
      (await readVendorAccount(ctx.db, first.shortcode))?.purchaseCount,
    ).toBe(4);
    expect(
      (await readVendorAccount(ctx.db, second.shortcode))?.purchaseCount,
    ).toBe(1);
    const filtered = await vendorAccountScaffold.read(ctx.db, {
      filters: vendorAccountFiltersSchema.parse({
        purchaseId: [other.shortcode],
      }),
      sorts: [],
      pagination: { pageIndex: 0, pageSize: 10 },
    });
    expect(filtered.data.map((account) => account.id)).toEqual([
      second.shortcode,
    ]);
    const all = await getConnectedRecords(ctx.db, {
      source: { entityKind: "vendorAccount", entityId: first.shortcode },
      viewKey: "relation:purchases",
    });
    expect(all.totalCount).toBe(4);
    expect(all.items.map((item) => item.target.entityId).sort()).toEqual(
      purchases.map((purchase) => purchase.shortcode).sort(),
    );
  });
});
