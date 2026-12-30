import {
  dataChecksByEntity,
  scoredEntities,
} from "@cubby/schemas/data-quality";
import { shortcodeEntities } from "@cubby/schemas/entity-manifest";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { workQueueComposition } from "~/domains/work/server/service/work-queue-composition";
import { householdDaysAgo } from "~/lib/household-date";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  dataExceptionRecord,
  device,
  deviceInstall,
  expense,
  purchase,
  qualitySnapshot,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { qualityDerivedComputes } from "~/server/generic/data-quality/repo/derived";
import { exceptionReasonsFor } from "~/server/generic/data-quality/repo/exception-reasons";
import { publishQualitySnapshots } from "~/server/generic/data-quality/repo/stored";
import {
  catchUpDerivedPage,
  catchUpQualityPage,
} from "~/server/generic/derived/service/catch-up";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import {
  publishQualityFixtures,
  publishAllQualityFixtures,
} from "~/server/testing/quality.fixtures";
import { createIngredientFixture } from "~/server/testing/repo.fixtures";
import type { DirectPageClaim } from "~/server/workflows/background-tasks/direct-page";

import { readRecordWorkQueueWith, readWorkCausesWith } from "./work-queue";

describe("Work quality coverage", () => {
  const ctx = withTestDb();
  it("routes each open evaluator check once for its owning entity", async () => {
    expect(new Set(scoredEntities)).toEqual(new Set(shortcodeEntities));
    const { sources } = await workQueueComposition();
    for (const entity of scoredEntities) {
      const declared = sources
        .filter(
          (source) =>
            source.entity === entity && !source.id.startsWith("waiting:"),
        )
        .flatMap((source) =>
          source.reasons.flatMap((reason) =>
            reason.check ? [reason.check] : [],
          ),
        );
      expect(
        declared
          .filter((check) =>
            dataChecksByEntity[entity].options.some((key) => key === check),
          )
          .sort(),
      ).toEqual([...dataChecksByEntity[entity].options].sort());
    }
  });
  it("retains previously recorded image research waits when research policies change", async () => {
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic kettle",
    });
    const location = await insertFieldsFixture(ctx.db, "location", {
      name: "Kitchen",
      type: "room",
    });
    await insertFieldsFixture(ctx.db, "inventory", {
      productId: product.id,
      locationId: location.id,
      amountValue: 1,
      amountUnit: "each",
    });
    expect(exceptionReasonsFor("product_image")).not.toContain(
      "research_unresolvable",
    );
    await getDb(ctx.db).insert(dataExceptionRecord).values({
      entityId: product.id,
      entityKind: "product",
      check: "product_image",
      reason: "research_unresolvable",
      note: "Synthetic image search.",
    });
    await publishQualityFixtures(ctx.db, "product");
    const composition = await workQueueComposition();
    const page = await readWorkCausesWith(ctx.db, composition, {
      memberPartyId: null,
      memberOnly: false,
      input: { cause: "waiting:product///evidence_wait" },
    });
    expect(page.items).toMatchObject([
      { id: product.shortcode, reasonKeys: ["product_image"] },
    ]);
  });
  it("plans every quality source in member and household summaries", async () => {
    const composition = await workQueueComposition();
    const sources = composition.sources.filter(
      (source) =>
        source.id.startsWith("quality-settlement:") ||
        source.id.startsWith("quality:") ||
        source.id.startsWith("waiting:"),
    );
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Other member",
      kind: "member",
    });
    await publishAllQualityFixtures(ctx.db);
    for (const memberOnly of [true, false]) {
      const page = await readWorkCausesWith(
        ctx.db,
        { ...composition, sources },
        { memberPartyId: member.id, memberOnly, input: {} },
      );
      expect(page.causes).toContainEqual(
        expect.objectContaining({
          source: "quality:ledgerParty",
          count: memberOnly ? 1 : 2,
        }),
      );
      expect(page.coverage.incompleteSources).toEqual([]);
      expect(page.partialReason).toBeFalsy();
    }
  });

  it("keeps a member Product decision out of agent work without hiding unrelated expense gaps", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic store",
    });
    const account = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: member.id,
    });
    const order = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: account.id,
      date: householdDaysAgo(1),
    });
    const line = await insertFieldsFixture(ctx.db, "expense", {
      name: "Synthetic lamp",
      cost: 1200n,
      date: householdDaysAgo(1),
      purchaseId: order.id,
      lineKind: "principal",
      lineBasis: "item_line",
      costType: "materials",
      future: false,
    });
    const db = getDb(ctx.db);
    const assignment = {
      channel: "assignment",
      subject: "expense:" + line.id,
      slot: "productId",
      field: "productId",
      actorKind: "member",
      actorId: ctx.actor.userId,
      value: null,
    } as const;
    await db
      .insert(decision)
      .values({ ...assignment, kind: "none", at: new Date("2026-01-01") });
    await publishQualityFixtures(ctx.db, "expense");
    const composition = await workQueueComposition();
    const read = async () =>
      (
        await readRecordWorkQueueWith(ctx.db, composition, {
          id: line.shortcode,
          memberPartyId: member.id,
          memberOnly: true,
        })
      ).items.flatMap((item) =>
        item.reasonKeys.map((key) => [key, item.executor]),
      );
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Another member",
      kind: "member",
    });
    const byReason = (party = member.id, cause?: string) =>
      readWorkCausesWith(ctx.db, composition, {
        memberPartyId: party,
        memberOnly: true,
        recordsOnly: true,
        input: { reason: "expense_product_resolution", cause },
      });
    const waiting = await byReason();
    expect(waiting.causes).toMatchObject([
      { count: 1, source: "waiting:expense-product" },
    ]);
    const key = waiting.causes[0]!.key;
    const page = await byReason(member.id, key);
    expect(page.items).toMatchObject([
      {
        id: line.shortcode,
        executor: "external",
        reason: expect.stringContaining("member left"),
      },
    ]);
    expect(page.items[0]?.assessments).toContainEqual({
      check: "expense_product_resolution",
      state: "waiting",
    });
    const unrelated = await readWorkCausesWith(ctx.db, composition, {
      memberPartyId: member.id,
      memberOnly: true,
      recordsOnly: true,
      input: {
        cause: "quality:expense///agent_work",
        reason: "expense_spending_category",
      },
    });
    expect(unrelated.items[0]?.assessments).toContainEqual({
      check: "expense_product_resolution",
      state: "waiting",
    });
    expect((await byReason(other.id)).causes).toEqual([]);
    expect((await byReason(other.id, key)).items).toEqual([]);
    const held = await read();
    expect(held).toContainEqual(["expense_spending_category", "agent"]);
    expect(held).not.toContainEqual(["expense_product_resolution", "agent"]);
    expect(held).not.toContainEqual(["expense_quantity", "agent"]);
    expect(held).toContainEqual(["expense_product_resolution", "external"]);
    expect(held).toContainEqual(["expense_quantity", "external"]);
    await db
      .insert(decision)
      .values({ ...assignment, kind: "release", at: new Date("2026-01-02") });
    expect((await byReason()).causes).toMatchObject([
      { count: 1, source: "quality:expense" },
    ]);
    expect((await byReason(member.id, key)).items).toEqual([]);
    expect(await read()).toContainEqual([
      "expense_product_resolution",
      "agent",
    ]);
  });

  it("keeps planned purchase gaps waiting until due under the original authority", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Other member",
      kind: "member",
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic store",
    });
    const account = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: member.id,
    });
    const order = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: account.id,
      date: householdDaysAgo(-2),
      itemizationExpectation: "required",
    });
    const composition = await workQueueComposition();
    const summary = async (party: typeof member.id) =>
      (
        await readWorkCausesWith(
          ctx.db,
          {
            ...composition,
            sources: composition.sources.filter(
              (source) => source.id === "quality:purchase",
            ),
          },
          {
            memberPartyId: party,
            memberOnly: true,
            recordsOnly: true,
            pageSummary: true,
            input: {},
          },
        )
      ).causes.map(({ key, count }) => [key, count]);
    const rows = async (cause: string, party = member.id) =>
      (
        await readWorkCausesWith(ctx.db, composition, {
          memberPartyId: party,
          memberOnly: true,
          recordsOnly: true,
          input: { cause },
        })
      ).items;
    await publishQualityFixtures(ctx.db, "purchase");
    expect(await summary(member.id)).toEqual([
      ["quality:purchase///evidence_wait", 1],
    ]);
    expect(await summary(other.id)).toEqual([]);
    for (const source of ["quality:purchase", "quality-settlement:purchase"]) {
      const wait = source + "///evidence_wait";
      expect(await rows(wait)).toMatchObject([
        {
          id: order.shortcode,
          executor: "external",
          reason: expect.stringContaining("planned"),
        },
      ]);
      expect(await rows(wait, other.id)).toEqual([]);
      expect(await rows(source + "///agent_work")).toEqual([]);
    }
    expect(await rows("purchase-missing-items///member_hold")).toEqual([]);
    await getDb(ctx.db)
      .update(purchase)
      .set({ date: householdDaysAgo(0) })
      .where(eq(purchase.id, order.id));
    await publishQualityFixtures(ctx.db, "purchase");
    for (const source of ["quality:purchase", "quality-settlement:purchase"]) {
      expect(await rows(source + "///evidence_wait")).toEqual([]);
      expect(await rows(source + "///agent_work")).toMatchObject([
        { id: order.shortcode },
      ]);
    }
    expect(await summary(member.id)).toEqual([
      ["quality:purchase///agent_work", 1],
    ]);
    expect(await summary(other.id)).toEqual([]);
    const line = await insertFieldsFixture(ctx.db, "expense", {
      name: "Synthetic plan",
      purchaseId: order.id,
      costType: "materials",
      future: true,
    });
    await publishQualityFixtures(ctx.db, "purchase");
    expect(await rows("quality:purchase///evidence_wait")).toMatchObject([
      { id: order.shortcode },
    ]);
    expect(await rows("quality:purchase///agent_work")).toEqual([]);
    const record = await readRecordWorkQueueWith(ctx.db, composition, {
      id: order.shortcode,
      memberPartyId: member.id,
      memberOnly: true,
    });
    expect(record.items.map((item) => item.executor)).toEqual([
      "external",
      "external",
    ]);
    for (const item of record.items) {
      expect(item.reason).toContain("planned");
      expect(item.gaps.length).toBeGreaterThan(0);
    }
    await getDb(ctx.db)
      .update(expense)
      .set({ future: false })
      .where(eq(expense.id, line.id));
    await publishQualityFixtures(ctx.db, "purchase");
    expect(await rows("quality:purchase///evidence_wait")).toEqual([]);
    expect(await rows("quality:purchase///agent_work")).toMatchObject([
      { id: order.shortcode },
    ]);
  });

  it("shows ownerless planned purchase gaps without admitting settlement", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic store",
    });
    const order = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: householdDaysAgo(-1),
      itemizationExpectation: "required",
    });
    await publishQualityFixtures(ctx.db, "purchase");
    const composition = await workQueueComposition();
    const page = async (cause: string) =>
      (
        await readWorkCausesWith(ctx.db, composition, {
          memberPartyId: member.id,
          memberOnly: true,
          recordsOnly: true,
          input: { cause },
        })
      ).items;
    expect(await page("quality:purchase///evidence_wait")).toMatchObject([
      { id: order.shortcode },
    ]);
    expect(await page("quality-settlement:purchase///evidence_wait")).toEqual(
      [],
    );
  });

  it("keeps private purchases out of other members' catalog reasons, counts and details", async () => {
    const buyer = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const viewer = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic viewer",
      kind: "member",
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Amazon synthetic fixture",
    });
    const account = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: buyer.id,
    });
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic lamp",
    });
    const composition = await workQueueComposition();
    const page = async (
      party: typeof buyer,
      input: { reason?: string; cause?: string },
    ) =>
      readWorkCausesWith(ctx.db, composition, {
        memberPartyId: party.id,
        memberOnly: true,
        recordsOnly: true,
        input,
      });
    const location = await insertFieldsFixture(ctx.db, "location", {
      name: "Synthetic room",
      type: "room",
    });
    await insertFieldsFixture(ctx.db, "inventory", {
      productId: product.id,
      locationId: location.id,
      amountValue: 1,
      amountUnit: "each",
      placement: "stock",
    });
    const checks = [
      "amazon_asin",
      "vendor_order_evidence",
      "vendor_logo",
      "vendor_website",
    ];
    const publish = async () => {
      await publishQualityFixtures(ctx.db, "product");
      await publishQualityFixtures(ctx.db, "vendor");
    };
    await publish();
    for (const reason of checks)
      expect((await page(viewer, { reason })).causes).toEqual([]);
    const price = (party: typeof buyer) =>
      page(party, { reason: "product_price" }).then((p) => p.causes);
    expect(await price(viewer)).toMatchObject([{ count: 1 }]);
    for (let n = 0; n < 3; n++) {
      const order = await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: vendor.id,
        vendorAccountId: account.id,
        date: householdDaysAgo(2),
      });
      await insertFieldsFixture(ctx.db, "expense", {
        name: "Synthetic line",
        cost: 1200n,
        date: householdDaysAgo(2),
        productQuantity: 1,
        purchaseId: order.id,
        productId: product.id,
        lineKind: "principal",
        costType: "materials",
        future: false,
      });
    }
    await publish();
    for (const reason of checks) {
      const owned = await page(buyer, { reason });
      expect(owned.causes).toMatchObject([{ count: 1 }]);
      expect((await page(viewer, { reason })).causes).toEqual([]);
      const cause = owned.causes[0]!.key;
      const foreign = await page(viewer, { cause });
      for (const item of foreign.items) {
        expect(item.reasonKeys).not.toContain(reason);
        expect(item.assessments?.map((a) => a.check) ?? []).not.toContain(
          reason,
        );
      }
    }
    expect(await price(viewer)).toMatchObject([{ count: 1 }]);
    expect(await price(buyer)).toEqual([]);
    await getDb(ctx.db).insert(dataExceptionRecord).values({
      entityId: product.id,
      entityKind: "product",
      check: "amazon_asin",
      reason: "unavailable",
      note: "Synthetic search",
    });
    await publish();
    const parked = { cause: "waiting:product///evidence_wait" };
    expect((await page(buyer, parked)).items).toMatchObject([
      { reasonKeys: ["amazon_asin"] },
    ]);
    expect((await page(viewer, parked)).items).toEqual([]);
    for (const id of [product.shortcode, vendor.shortcode]) {
      const record = await readRecordWorkQueueWith(ctx.db, composition, {
        memberPartyId: viewer.id,
        memberOnly: true,
        id,
      });
      for (const item of record.items)
        expect(item.reasonKeys.filter((key) => checks.includes(key))).toEqual(
          [],
        );
    }
  });

  it("keeps private purchases and standalone bookings from reopening another member's nutrition wait", async () => {
    const buyer = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const viewer = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic viewer",
      kind: "member",
    });
    const bank = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic account",
      identity: { kind: "bank_account", accountType: "checking" },
      ledgerPartyId: buyer.id,
    });
    const day = householdDaysAgo(2);
    const charge = await seedBankTransaction(ctx.db, {
      accountId: bank.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(10),
      postedDate: day,
      transactionDate: day,
      merchant: "Synthetic food",
    });
    const ingredient = await createIngredientFixture(
      ctx.db,
      { name: "Synthetic food", aliases: [] },
      ctx.actor,
    );
    const product = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic package",
      ingredientId: ingredient.entityId,
    });
    await getDb(ctx.db)
      .insert(dataExceptionRecord)
      .values({
        entityKind: "product",
        entityId: product.id,
        check: "product_nutrition",
        reason: "unavailable",
        note: "Synthetic search",
        updatedAt: new Date("2020-01-01"),
      });
    const composition = await workQueueComposition();
    const read = async (party: typeof viewer, reason: string) =>
      (
        await readWorkCausesWith(ctx.db, composition, {
          memberOnly: true,
          memberPartyId: party.id,
          recordsOnly: true,
          input: { reason },
        })
      ).causes.map((c) => c.key);
    await publishQualityFixtures(ctx.db, "product");
    const wait = ["waiting:product///evidence_wait"];
    expect(await read(viewer, "product_nutrition")).toEqual(wait);
    await insertFieldsFixture(ctx.db, "expense", {
      name: "Synthetic booked item",
      cost: moneyToMinor(10),
      date: day,
      bookingTransactionCode: charge.shortcode,
      productQuantity: 1,
      productId: product.id,
      lineKind: "principal",
      costType: "materials",
      future: false,
    });
    await publishQualityFixtures(ctx.db, "product");
    expect(await read(viewer, "product_nutrition")).toEqual(wait);
    expect(await read(viewer, "product_package_size")).toEqual([]);
    expect(await read(buyer, "product_nutrition")).toEqual([
      "quality:product///agent_work",
    ]);
    expect(await read(buyer, "product_package_size")).toHaveLength(1);
  });

  it("keeps Shop leads separate from complete orders and surfaces broken purchase links", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic shopper",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic shop",
    });
    const order = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-02",
    });
    const mirror = (
      source: "shipment" | "email" | "shopify",
      linkedPurchaseId?: typeof order.id,
    ) =>
      insertFieldsFixture(ctx.db, "shopOrder", {
        ledgerPartyId: member.id,
        shopOrderId: "synthetic-" + source,
        source,
        displayName: "Synthetic " + source,
        rawPayload: {},
        linkedPurchaseId,
      });
    const parcel = await mirror("shipment");
    const mail = await mirror("email", order.id);
    const full = await mirror("shopify");
    const composition = await workQueueComposition();
    const scope = { memberPartyId: member.id, memberOnly: true };
    const detail = async (id: string) =>
      (
        await readRecordWorkQueueWith(ctx.db, composition, { ...scope, id })
      ).items.find((item) => item.key.startsWith("quality:shopOrder:"));
    const count = async () =>
      (
        await readWorkCausesWith(ctx.db, composition, {
          ...scope,
          input: { reason: "shop_order_purchase" },
        })
      ).causes;
    await publishQualityFixtures(ctx.db, "shopOrder");
    expect(await detail(parcel.shortcode)).toBeUndefined();
    expect((await detail(full.shortcode))?.reasonKeys).toEqual(
      expect.arrayContaining(["shop_order_purchase", "shop_order_vendor"]),
    );
    expect(await count()).toMatchObject([{ count: 1 }]);
    await getDb(ctx.db)
      .update(purchase)
      .set({ deletedAt: new Date() })
      .where(eq(purchase.id, order.id));
    await drainFixtureDerivedWrites(ctx.db);
    expect((await detail(mail.shortcode))?.reasonKeys).toContain(
      "shop_order_purchase",
    );
    expect(await count()).toMatchObject([{ count: 2 }]);
  });

  it("waits for a device version from its owner and fences retired hosts", async () => {
    const owner = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Other member",
      kind: "member",
    });
    const host = await insertFieldsFixture(ctx.db, "device", {
      name: "Synthetic phone",
      platform: "ios",
      ledgerPartyId: owner.id,
    });
    const install = await insertFieldsFixture(ctx.db, "deviceInstall", {
      deviceId: host.id,
      installationId: crypto.randomUUID(),
    });
    const composition = await workQueueComposition();
    const current = async (member: typeof owner | null) =>
      (
        await readRecordWorkQueueWith(ctx.db, composition, {
          memberPartyId: member?.id ?? null,
          memberOnly: !!member,
          id: install.shortcode,
        })
      ).items.filter((item) => item.key.startsWith("quality:deviceInstall:"));
    await publishQualityFixtures(ctx.db, "deviceInstall");
    expect(await current(owner)).toMatchObject([
      { executor: "external", reasonKeys: ["device_install_version"] },
    ]);
    expect(await current(other)).toEqual([]);
    await getDb(ctx.db)
      .update(deviceInstall)
      .set({ appVersion: "1.2.3" })
      .where(eq(deviceInstall.id, install.id));
    expect(await current(owner)).toEqual([]);
    await getDb(ctx.db)
      .update(device)
      .set({ deletedAt: new Date() })
      .where(eq(device.id, host.id));
    expect(await current(null)).toMatchObject([
      { reasonKeys: ["device_install_device"] },
    ]);
    await drainFixtureDerivedWrites(ctx.db);
    expect(await current(owner)).toEqual([]);
    expect(await current(null)).toMatchObject([
      { reasonKeys: ["device_install_device"] },
    ]);
    const result = await readWorkCausesWith(ctx.db, composition, {
      memberPartyId: null,
      memberOnly: false,
      input: { reason: "device_install_device" },
    });
    expect(result.causes).toMatchObject([{ count: 1 }]);
  });

  it("matches live gaps across pages, treating an old publication as unavailable", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic gardener",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const plant = await insertFieldsFixture(ctx.db, "plant", {
      name: "Synthetic plant",
    });
    const rows = await Promise.all(
      (["growing", "finished", "growing"] as const).map((status) =>
        insertFieldsFixture(ctx.db, "planting", { plantId: plant.id, status }),
      ),
    );
    await publishQualityFixtures(ctx.db, "planting");
    const composition = await workQueueComposition();
    const read = { memberPartyId: member.id, memberOnly: true };
    const reason = "planting_location";
    const page = (cause?: string, cursor?: string) =>
      readWorkCausesWith(ctx.db, composition, {
        ...read,
        input: { reason, cause, cursor, limit: 1 },
      });
    const summary = await page();
    expect(summary.causes).toMatchObject([{ count: 3 }]);
    const cause = summary.causes[0]!.key;
    const seen = new Set();
    let cursor: string | undefined;
    do {
      const result = await page(cause, cursor);
      expect(result.items).toHaveLength(1);
      const row = result.items[0]!;
      expect(seen.has(row.id)).toBe(false);
      seen.add(row.id);
      const record = await readRecordWorkQueueWith(ctx.db, composition, {
        ...read,
        id: row.id!,
      });
      const live = record.items.find((item) => item.key === row.key);
      expect(live?.gaps.map((g) => g.check).sort()).toEqual(
        row.gaps.map((g) => g.check).sort(),
      );
      expect(row.assessments).toEqual(
        expect.arrayContaining([
          { check: "planting_location", state: "unresolved" },
          { check: "planting_lifecycle", state: "passed" },
          {
            check: "planting_finished",
            state:
              row.id === rows[1]!.shortcode ? "unresolved" : "not_applicable",
          },
        ]),
      );
      expect(row.reasonKeys).toContain(reason);
      expect(row.reasonKeys.includes("planting_finished")).toBe(
        row.id === rows[1]!.shortcode,
      );
      cursor = result.nextCursor ?? undefined;
    } while (cursor);
    expect(seen.size).toBe(3);
    await getDb(ctx.db)
      .update(qualitySnapshot)
      .set({ rulesVersion: 0 })
      .where(eq(qualitySnapshot.entityId, rows[0]!.id));
    const stale = await page();
    expect(stale.causes).toMatchObject([
      { count: null, partialReason: "incomplete_sources" },
    ]);
    expect(stale.coverage.incompleteSources).toMatchObject([{ count: 1 }]);
    const partialPage = await page(cause);
    expect(partialPage.partialReason).toBe("incomplete_sources");
    expect(partialPage.coverage.incompleteSources).toEqual(
      stale.coverage.incompleteSources,
    );
    expect(partialPage.items).toHaveLength(1);
    expect(partialPage.nextCursor).toBeTruthy();
    const continuation = await page(cause, partialPage.nextCursor!);
    expect(continuation.coverage.incompleteSources).toEqual(
      stale.coverage.incompleteSources,
    );
    expect(continuation.nextCursor).toBeNull();
    const claim: DirectPageClaim = {
      deadline: new Date(Date.now() + 60_000),
      signal: new AbortController().signal,
      renew: async () => true,
      fence: async () => {},
      fenced: (work) => withTransactionDatabase(ctx.db, work),
    };
    const refresh = () =>
      // An exhausted deadline stops at the current kind even when it is
      // clean, leaving other seeded kinds for a continuation.
      catchUpQualityPage(
        ctx.db,
        {
          phase: "quality",
          qualityKind: "planting",
        },
        0,
      );
    const next = await refresh();
    expect(next.cursor).toMatchObject({ processed: 1 });
    expect((await page()).causes[0]?.count).toBeNull();
    if (!next.publish) throw new Error("Expected a quality publication");
    await claim.fenced(next.publish);
    expect((await page()).causes).toMatchObject([{ count: 3 }]);
    expect((await page(cause)).partialReason).toBeUndefined();
    expect((await refresh()).cursor).toMatchObject({ processed: 0 });
    // A concurrent publication can win between selection and preparation.
    const id = rows[0]!.id;
    await getDb(ctx.db)
      .update(qualitySnapshot)
      .set({ checks: { planting_location: "pass" } })
      .where(eq(qualitySnapshot.entityId, id));
    await claim.fenced(next.publish);
    expect(
      await getDb(ctx.db)
        .select({ checks: qualitySnapshot.checks })
        .from(qualitySnapshot)
        .where(eq(qualitySnapshot.entityId, id)),
    ).toEqual([{ checks: { planting_location: "pass" } }]);
    // An older Worker must not overwrite a publication from a newer release.
    await getDb(ctx.db)
      .update(qualitySnapshot)
      .set({ rulesVersion: 2 })
      .where(eq(qualitySnapshot.entityId, rows[0]!.id));
    await claim.fenced(next.publish);
    const readNewerSnapshot = () =>
      getDb(ctx.db)
        .select({
          rulesVersion: qualitySnapshot.rulesVersion,
          checks: qualitySnapshot.checks,
        })
        .from(qualitySnapshot)
        .where(eq(qualitySnapshot.entityId, id));
    const newerSnapshot = [
      { rulesVersion: 2, checks: { planting_location: "pass" } },
    ];
    expect(await readNewerSnapshot()).toEqual(newerSnapshot);
    // A delayed tombstone page can reach the writer after restoration.
    expect(
      await publishQualitySnapshots(ctx.db, {
        kind: "planting",
        ids: [rows[0]!.id],
        rows: [],
      }),
    ).toEqual([]);
    expect(await readNewerSnapshot()).toEqual(newerSnapshot);
    expect((await page()).causes[0]?.count).toBeNull();
    expect((await refresh()).cursor).toMatchObject({ processed: 0 });
    for (const daily of [true, false]) {
      const lastSearch = await catchUpDerivedPage(
        ctx.db,
        qualityDerivedComputes,
        {
          phase: "search",
          kindIndex: 1000,
          daily,
        },
        claim,
      );
      expect(lastSearch.done).toBe(true);
    }
    for (const row of rows)
      await getDb(ctx.db)
        .update(qualitySnapshot)
        .set({ rulesVersion: 0 })
        .where(eq(qualitySnapshot.entityId, row.id));
    expect(await page(cause)).toMatchObject({
      items: [],
      nextCursor: null,
      partialReason: "incomplete_sources",
      coverage: { incompleteSources: [{ count: 3 }] },
    });
  });
});
