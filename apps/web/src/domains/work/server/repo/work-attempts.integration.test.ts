import { userId } from "@cubby/schemas/identifiers";
import { CAPTURE_PRODUCT_KIND } from "@cubby/schemas/product-capture-research";
import {
  WORK_ATTEMPTS_LIMIT,
  workAttemptsOutput,
} from "@cubby/schemas/work-attempts";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import type { CaptureMember } from "~/domains/retailer-capture/server/repo/grants";
import { PURCHASE_REPAIR_PICK } from "~/domains/retailer-capture/server/repo/purchase-repair-priority";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  browserAgentCommand,
  decision,
  purchase,
  run,
} from "~/server/db/schema";

import { readWorkAttempts } from "./work-attempts";

type FixtureMember = CaptureMember & { shortcode: string };

describe("record casebook Run attempts", () => {
  const ctx = withTestDb();
  const now = new Date("2026-12-30T18:00:00.000Z");
  const privateUrl = "https://store.example/orders/secret-order";
  const rankingReason = "Ranked by time waiting, purchase recency and value.";

  async function member(userCode = ctx.actor.userId): Promise<FixtureMember> {
    const party = await insert(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic member",
      userId: userCode,
    });
    return {
      userId: userCode,
      ledgerPartyId: party.id,
      shortcode: party.shortcode,
    };
  }

  async function anotherMember() {
    const id = userId.parse(crypto.randomUUID());
    await getDb(ctx.db)
      .insert(user)
      .values({ id, name: "Other member", email: "other@example.test" });
    return member(id);
  }

  async function runFor(
    owner: FixtureMember,
    input: object,
    values: Partial<typeof run.$inferInsert> = {},
  ) {
    return insert(ctx.db, "run", {
      actorUserId: owner.userId,
      actorName: "Synthetic member",
      actorEmail: "",
      ledgerPartyId: owner.ledgerPartyId,
      actorLedgerPartyShortcode: owner.shortcode,
      purpose: "purchase_repair",
      coordinatorModel: "synthetic-model",
      status: "completed",
      trigger: "scheduled",
      endedAt: now,
      input: input as typeof run.$inferInsert.input,
      ...values,
    });
  }

  async function read(owner: CaptureMember, code: string) {
    return withTransactionDatabase(
      ctx.db,
      async (db) =>
        workAttemptsOutput.parse(await readWorkAttempts(db, owner, code)),
      { accessMode: "read only" },
    );
  }

  it("attributes a shared visit using its pick and exact saved-order receipt", async () => {
    const owner = await member();
    const other = await anotherMember();
    const store = await insert(ctx.db, "vendor", { name: "Synthetic store" });
    const primary = await insert(ctx.db, "purchase", {
      purchaserOverrideId: owner.ledgerPartyId,
      vendorId: store.id,
    });
    const incidental = await insert(ctx.db, "purchase", {
      purchaserOverrideId: owner.ledgerPartyId,
      vendorId: store.id,
    });
    const visit = await runFor(owner, {
      kind: "purchase_repair",
      initialUrl: privateUrl,
    });
    const q = getDb(ctx.db);
    await insertOperation(q, {
      runId: visit.id,
      operationId: PURCHASE_REPAIR_PICK,
      kind: PURCHASE_REPAIR_PICK,
      inputFingerprint: "synthetic-fingerprint",
      state: "completed",
      result: {
        outcome: { id: primary.shortcode, check: "purchase_itemization" },
        reason: rankingReason,
        score: 50,
        resource: "browser",
        step: "search",
        historical: false,
        incidental: [
          { id: incidental.shortcode, check: "purchase_itemization" },
        ],
      },
    });
    await q.insert(browserAgentCommand).values({
      runId: visit.id,
      ledgerPartyId: owner.ledgerPartyId,
      userId: owner.userId,
      generation: "synthetic-generation",
      piTaskId: "synthetic-task",
      kind: "read",
      status: "failed",
      errorCode: "other_page",
      url: privateUrl,
      expectedHost: "store.example",
      expiresAt: now,
    });
    const scoped = await read(owner, primary.shortcode);
    expect(scoped.items).toEqual([
      expect.objectContaining({
        runId: visit.shortcode,
        step: "Search order history",
        why: rankingReason,
        chrome: "Chrome could not read the page.",
        outcome: "Completed with a warning.",
      }),
    ]);
    expect(await read(other, primary.shortcode)).toEqual({
      items: [],
      more: false,
    });
    expect((await read(owner, incidental.shortcode)).items[0]?.outcome).toBe(
      "Completed with a warning.",
    );

    await q.insert(decision).values({
      subject: `repairWrite:${visit.id}`,
      channel: "assignment",
      field: "repairWrite",
      kind: "set",
      slot: "synthetic-order",
      actorKind: "member",
      actorId: owner.userId,
      value: {
        kind: "save_order_page",
        purchaseId: incidental.id,
        sourceUrl: privateUrl,
      },
    });

    const shared = await read(owner, incidental.shortcode);
    expect(shared.items).toEqual([
      expect.objectContaining({
        runId: visit.shortcode,
        why: "A different order justified this shared store visit.",
        outcome: "Order page verified and saved.",
      }),
    ]);
    expect(JSON.stringify(shared)).not.toMatch(
      /secret-order|synthetic-fingerprint|https:/,
    );
    expect(JSON.stringify(shared)).not.toContain(primary.shortcode);

    await q
      .update(purchase)
      .set({ purchaserOverrideId: other.ledgerPartyId })
      .where(eq(purchase.id, incidental.id));
    expect(await read(owner, incidental.shortcode)).toEqual({
      items: [],
      more: false,
    });
    expect(await read(other, incidental.shortcode)).toEqual({
      items: [],
      more: false,
    });
  });

  it("shows the carrier refresh window from the verified result and hides private product Runs", async () => {
    const owner = await member();
    const other = await anotherMember();
    const store = await insert(ctx.db, "vendor", { name: "Synthetic store" });
    const order = await insert(ctx.db, "purchase", {
      purchaserOverrideId: owner.ledgerPartyId,
      vendorId: store.id,
    });
    const parcel = await insert(ctx.db, "shipment", {
      name: "Synthetic parcel",
      purchaseId: order.id,
    });
    const checked = await runFor(
      owner,
      {
        kind: "browser_evidence",
        approval: { kind: "carrier_tracking", shipment: parcel.shortcode },
        result: {
          kind: "carrier_tracking",
          status: "out_for_delivery",
          finalUrl: privateUrl,
        },
      },
      { purpose: "background" },
    );

    expect((await read(owner, parcel.shortcode)).items).toEqual([
      expect.objectContaining({
        runId: checked.shortcode,
        step: "Check carrier tracking",
        outcome: "Carrier verified · Out for delivery",
        nextAt: "2026-12-30T19:00:00.000Z",
      }),
    ]);
    expect(await read(other, parcel.shortcode)).toEqual({
      items: [],
      more: false,
    });

    const product = await insert(ctx.db, "product", {
      name: "Synthetic product",
    });
    const productInput = {
      kind: CAPTURE_PRODUCT_KIND,
      productId: product.id,
      result: "sign_in",
      visit: { kind: "listing", url: privateUrl },
    };
    const visible = await runFor(owner, productInput, {
      purpose: "product_enrichment",
    });
    await runFor(other, productInput, { purpose: "product_enrichment" });
    const privateVendor = await insert(ctx.db, "vendor", {
      name: "Other synthetic store",
    });
    const privateAccount = await insert(ctx.db, "vendorAccount", {
      vendorId: privateVendor.id,
      ledgerPartyId: other.ledgerPartyId,
    });
    await runFor(owner, productInput, {
      purpose: "product_enrichment",
      vendorAccountId: privateAccount.id,
    });

    const history = await read(owner, product.shortcode);
    expect(history.items).toEqual([
      expect.objectContaining({
        runId: visible.shortcode,
        step: "Read store product listing",
        outcome: "The store requires sign-in.",
        next: "Sign in to the store in Chrome.",
      }),
    ]);
    expect(JSON.stringify(history)).not.toContain(privateUrl);

    const current = await runFor(
      owner,
      { ...productInput, result: undefined },
      {
        purpose: "product_enrichment",
        status: "running",
        endedAt: null,
        updatedAt: now,
      },
    );
    for (let index = 0; index < WORK_ATTEMPTS_LIMIT; index++)
      await runFor(owner, productInput, { purpose: "product_enrichment" });
    const recent = await read(owner, product.shortcode);
    expect(recent.more).toBe(true);
    expect(recent.items).toHaveLength(WORK_ATTEMPTS_LIMIT);
    expect(recent.items[0]?.runId).toBe(current.shortcode);
  });

  it("shows the exact Whole Foods account blocker before a Run and a safe hold after a Chrome attempt", async () => {
    const owner = await member();
    const other = await anotherMember();
    const food = await insert(ctx.db, "product", { name: "Synthetic oats" });
    const seller = await insert(ctx.db, "vendor", {
      name: "Synthetic Whole Foods Market",
      website: "https://www.wholefoodsmarket.com",
    });
    const amazon = await insert(ctx.db, "vendor", {
      name: "Synthetic Amazon",
      website: "https://www.amazon.com",
      browserDomains: ["amazon.com"],
    });
    await insert(ctx.db, "vendorAccount", {
      ledgerPartyId: other.ledgerPartyId,
      vendorId: amazon.id,
    });
    const orderId = "114-1234567-8901234";
    const order = await insert(ctx.db, "purchase", {
      vendorId: seller.id,
      purchaserOverrideId: owner.ledgerPartyId,
      orderId,
      date: "2026-12-30",
      statedTotal: 300n,
    });
    await insert(ctx.db, "expense", {
      purchaseId: order.id,
      productId: food.id,
      name: "Synthetic oats",
      date: "2026-12-30",
      cost: 300n,
      lineBasis: "item_line",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });

    const before = await read(owner, food.shortcode);
    expect(before.items).toHaveLength(0);
    expect(before.wholeFoods).toEqual([
      expect.objectContaining({
        status: "held",
        message: expect.stringContaining(
          "Link an Amazon account for this member",
        ),
        missingProof: "A linked Amazon account for this member",
      }),
    ]);
    expect(JSON.stringify(before)).not.toContain(orderId);
    expect(await read(other, food.shortcode)).toEqual({
      items: [],
      more: false,
    });

    const attempt = await runFor(
      owner,
      { kind: CAPTURE_PRODUCT_KIND, productId: food.id, result: "unresolved" },
      {
        purpose: "product_enrichment",
      },
    );
    await insertOperation(getDb(ctx.db), {
      runId: attempt.id,
      operationId: "product-capture-target",
      kind: "target_outcome",
      inputFingerprint: "synthetic-fingerprint",
      state: "completed",
      result: {
        target: {
          entityKind: "product",
          entityId: food.id,
          outcome: "researched_with_gaps",
          warning:
            "The order line shows a substitution; Cubby held listing attribution.",
        },
      },
    });
    const after = await read(owner, food.shortcode);
    expect(after.items).toEqual([
      expect.objectContaining({
        runId: attempt.shortcode,
        outcome:
          "The order line shows a substitution; Cubby held listing attribution.",
      }),
    ]);
    expect(await read(other, food.shortcode)).toEqual({
      items: [],
      more: false,
    });
  });
});
