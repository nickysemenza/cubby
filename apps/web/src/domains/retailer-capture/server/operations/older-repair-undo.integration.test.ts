import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { parcelRevision } from "~/domains/shipment/server/repo/parcel-receipt";
import { updateShipmentRowWithIdentity } from "~/domains/shipment/server/repo/shipment-identity-writer";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  browserOrderLocator,
  browserProductEvidence,
  browserRepairProposal,
  expense,
  orderMailEvent,
  product,
  purchase,
  shipment,
  shipmentItem,
} from "~/server/db/schema";

import { undoBrowserRepairProposal } from "./browser-repair";
import { type OlderChange, storeOlderRepair } from "./older-repair.fixtures";

const DAY = "2026-01-02";
const ORDER = "TEST-495";
const PAGE = `https://store.example/orders/${ORDER}`;

// Runs once changed purchases through a report. Nothing writes those reports
// today, but a member can still undo each kind of change they hold. The cover
// kind is covered beside the other cover tests in agent-services.
describe("undoing what an older repair Run applied", () => {
  const ctx = withTestDb();
  const q = () => repositoryQueries(ctx.db);

  async function household() {
    const party = await insert(ctx.db, "ledgerParty", {
      kind: "member",
      userId: ctx.actor.userId,
      name: "Synthetic member",
    });
    const vendor = await insert(ctx.db, "vendor", {
      name: "Synthetic ceramics",
    });
    const account = await insert(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    const order = await insert(ctx.db, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: account.id,
      date: DAY,
    });
    const owned = await insert(ctx.db, "run", {
      purpose: "purchase_repair",
      status: "completed",
      trigger: "manual",
      agentSessionId: crypto.randomUUID(),
      actorName: party.name,
      actorEmail: "member@example.test",
      actorUserId: ctx.actor.userId,
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: party.kind,
      ledgerPartyId: party.id,
    });
    const line = (productId: typeof product.$inferSelect.id | null) =>
      insert(ctx.db, "expense", {
        name: "Pine cup",
        purchaseId: order.id,
        productId,
        productQuantity: productId ? 2 : null,
        lineKind: "principal",
        cost: 1000n,
        date: DAY,
        costType: "materials",
        trade: "other",
      });
    const store = (
      changes: OlderChange[],
      status?: Parameters<typeof storeOlderRepair>[4],
    ) =>
      storeOlderRepair(
        ctx.db,
        owned,
        { purchaseId: order.id },
        changes,
        status,
      );
    const undo = (proposalId: string) =>
      undoBrowserRepairProposal(
        ctx.db,
        ctx.actor,
        {
          ...party,
          shortcode: parseShortcodeFor("ledgerParty", party.shortcode),
        },
        owned.shortcode,
        { proposalId },
      );
    const editOrder = (change: Partial<typeof purchase.$inferInsert>) =>
      q().update(purchase).set(change).where(eq(purchase.id, order.id));
    const readOrder = async () => {
      const [row] = await q()
        .select({ orderId: purchase.orderId, notes: purchase.notes })
        .from(purchase)
        .where(eq(purchase.id, order.id));
      return row!;
    };
    const addMail = async (number: string) => {
      const mail = await syntheticRetainedMail(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId: "repair-test",
        messageId: "synthetic-order",
        vendorId: vendor.id,
        sender: "receipt@example.test",
        subject: "Synthetic order",
        receivedAt: new Date(),
        rawChecksum: "a".repeat(64),
        content: {
          bodyText: `Order ${number}`,
          bodyHtml: null,
          snippet: null,
        },
      });
      return {
        orderMailId: mail.id,
        event: "placed" as const,
        orderId: number,
        sourceKey: "older-repair",
      };
    };
    const giveAway = async () => {
      const other = await insert(ctx.db, "ledgerParty", {
        kind: "member",
        name: "Synthetic new purchaser",
      });
      await editOrder({ purchaserOverrideId: other.id });
    };
    return {
      party,
      vendor,
      order,
      code: parseShortcodeFor("purchase", order.shortcode),
      line,
      store,
      undo,
      editOrder,
      readOrder,
      addMail,
      giveAway,
    };
  }

  it.each([
    ["untouched", 1, "deleted"],
    ["product edited", 1, "kept"],
    ["product in use", 1, "kept"],
    ["quantity edited", 0, "kept"],
    ["purchase given away", 0, "kept"],
  ] as const)(
    "unlinks a line and removes only an untouched new Product (%s)",
    async (since, undoneCount, fate) => {
      const { party, order, code, line, store, undo, giveAway } =
        await household();
      const created = await insert(ctx.db, "product", { name: "Pine cup" });
      const item = await line(created.id);
      const onProduct = eq(product.id, created.id);
      const [{ updatedAt } = created] = await q()
        .select({ updatedAt: product.updatedAt })
        .from(product)
        .where(onProduct);
      const proposalId = await store([
        {
          kind: "link_expense_product",
          purchaseShortcode: code,
          expenseShortcode: item.shortcode,
          createProduct: { name: created.name },
          undo: {
            purchaseShortcode: order.shortcode,
            expenseShortcode: item.shortcode,
            productShortcode: created.shortcode,
            createdProductShortcode: created.shortcode,
            createdProductUpdatedAt: updatedAt.toISOString(),
            before: {
              productId: null,
              productShortcode: null,
              productQuantity: null,
            },
            after: { productId: created.id, productQuantity: 2 },
          },
        },
      ]);
      if (since === "product edited")
        await q()
          .update(product)
          .set({
            notes: "Later edit",
            updatedAt: new Date(updatedAt.getTime() + 1000),
          })
          .where(onProduct);
      if (since === "product in use")
        await insert(ctx.db, "device", {
          name: "Synthetic device",
          platform: "ios",
          ledgerPartyId: party.id,
          productId: created.id,
        });
      if (since === "quantity edited")
        await q()
          .update(expense)
          .set({ productQuantity: 3 })
          .where(eq(expense.id, item.id));
      if (since === "purchase given away") await giveAway();
      expect(await undo(proposalId)).toMatchObject({ undoneCount });
      const [now] = await q()
        .select({ productId: expense.productId })
        .from(expense)
        .where(eq(expense.id, item.id));
      expect(now!.productId).toBe(undoneCount ? null : created.id);
      const [kept] = await q()
        .select({ deletedAt: product.deletedAt })
        .from(product)
        .where(onProduct);
      expect(kept!.deletedAt ? "deleted" : "kept").toBe(fate);
    },
  );

  it("links a line back to the Product and quantity it had", async () => {
    const { order, code, line, store, undo } = await household();
    const [first, second] = [
      await insert(ctx.db, "product", { name: "Pine cup" }),
      await insert(ctx.db, "product", { name: "Oak cup" }),
    ];
    const item = await line(second.id);
    const proposalId = await store([
      {
        kind: "link_expense_product",
        purchaseShortcode: code,
        expenseShortcode: item.shortcode,
        existingProductShortcode: second.shortcode,
        undo: {
          purchaseShortcode: order.shortcode,
          expenseShortcode: item.shortcode,
          productShortcode: second.shortcode,
          before: {
            productId: first.id,
            productShortcode: first.shortcode,
            productQuantity: 1,
          },
          after: { productId: second.id, productQuantity: 2 },
        },
      },
    ]);
    expect(await undo(proposalId)).toMatchObject({
      undoneCount: 1,
      status: "reverted",
    });
    expect(
      await q()
        .select({
          productId: expense.productId,
          quantity: expense.productQuantity,
        })
        .from(expense)
        .where(eq(expense.id, item.id)),
    ).toEqual([{ productId: first.id, quantity: 1 }]);
    expect(
      await q().$count(product, sql`${product.deletedAt} is not null`),
    ).toBe(0);
  });

  it.each([false, true])(
    "restores a Product's name, brand and notes unless edited since (%s)",
    async (edited) => {
      const { vendor, store, undo } = await household();
      const after = {
        name: "Pine cup 12 oz",
        brandId: vendor.id,
        notes: "Original\n\nListing checked",
      };
      const item = await insert(ctx.db, "product", after);
      const proposalId = await store([
        {
          kind: "update_product_metadata",
          productShortcode: parseShortcodeFor("product", item.shortcode),
          name: after.name,
          brand: vendor.name,
          notes: "Listing checked",
          undo: {
            productShortcode: item.shortcode,
            before: { name: "Pine cup", brandId: null, notes: "Original" },
            after,
          },
        },
      ]);
      if (edited)
        await q()
          .update(product)
          .set({ notes: "Member note" })
          .where(eq(product.id, item.id));
      expect(await undo(proposalId)).toMatchObject({
        undoneCount: edited ? 0 : 1,
        failedCount: edited ? 1 : 0,
      });
      expect(
        await q()
          .select({
            name: product.name,
            brandId: product.brandId,
            notes: product.notes,
          })
          .from(product)
          .where(eq(product.id, item.id)),
      ).toEqual([
        edited
          ? { ...after, notes: "Member note" }
          : { name: "Pine cup", brandId: null, notes: "Original" },
      ]);
    },
  );

  const fillNumber = (code: ReturnType<typeof purchaseCode>): OlderChange => ({
    kind: "update_purchase_metadata",
    purchaseShortcode: code,
    orderId: ORDER,
    undo: {
      purchaseShortcode: code,
      before: { orderId: null, notes: null },
      after: { orderId: ORDER, notes: null },
    },
  });
  const purchaseCode = (code: string) => parseShortcodeFor("purchase", code);

  it.each([
    ["untouched", true],
    ["notes edited", true],
    ["unrelated mail", true],
    ["number edited", false],
    ["vendor changed", false],
    ["mail for this order", false],
    ["purchase given away", false],
  ] as const)(
    "takes an order number back only while nothing rests on it (%s)",
    async (since, undone) => {
      const home = await household();
      const { party, vendor, code, store, undo, editOrder, addMail } = home;
      await editOrder({ orderId: ORDER });
      const change = fillNumber(code);
      change.undo.vendorId = vendor.id;
      const proposalId = await store([change]);
      if (since === "notes edited") await editOrder({ notes: "Keep this" });
      if (since === "number edited") await editOrder({ orderId: "MEMBER-1" });
      if (since === "vendor changed") {
        const next = await insert(ctx.db, "vendor", { name: "Replacement" });
        const account = await insert(ctx.db, "vendorAccount", {
          vendorId: next.id,
          ledgerPartyId: party.id,
        });
        await editOrder({ vendorId: next.id, vendorAccountId: account.id });
      }
      if (since === "unrelated mail" || since === "mail for this order")
        await q()
          .insert(orderMailEvent)
          .values(
            await addMail(since === "unrelated mail" ? "OTHER-1" : ORDER),
          );
      if (since === "purchase given away") await home.giveAway();
      expect(await undo(proposalId)).toMatchObject({
        undoneCount: undone ? 1 : 0,
        failedCount: undone ? 0 : 1,
      });
      expect(await home.readOrder()).toEqual({
        orderId: undone ? null : since === "number edited" ? "MEMBER-1" : ORDER,
        notes: since === "notes edited" ? "Keep this" : null,
      });
    },
  );

  it("keeps the number when Mail for it arrives during the undo", async () => {
    const { order, code, store, undo, editOrder, addMail } = await household();
    await editOrder({ orderId: ORDER });
    const proposalId = await store([fillNumber(code)]);
    const snapshot = async () => ({
      order: await q()
        .select({ orderId: purchase.orderId, updatedAt: purchase.updatedAt })
        .from(purchase)
        .where(eq(purchase.id, order.id)),
      audits: await q().$count(auditLog, eq(auditLog.entityId, order.id)),
    });
    const before = await snapshot();
    const mail = await addMail(ORDER);
    // SHARE permits the undo's row lock and first check. Release its UPDATE
    // only once PostgreSQL confirms that it waits for this connection.
    const ready = Promise.withResolvers<void>();
    const arrival = getDb(ctx.db).transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE "Purchase" IN SHARE MODE`);
      await tx.insert(orderMailEvent).values(mail);
      ready.resolve();
      await expect
        .poll(
          async () => {
            const rows = await tx.execute(
              sql`SELECT 1 FROM pg_locks
                WHERE relation='"Purchase"'::regclass AND mode='RowExclusiveLock'
                  AND NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`,
              "objects",
            );
            return rows.length;
          },
          { timeout: 5000 },
        )
        .toBe(1);
    });
    await Promise.race([ready.promise, arrival]);
    const [, result] = await Promise.all([arrival, undo(proposalId)]);
    expect(result).toMatchObject({ failedCount: 1, undoneCount: 0 });
    expect(await snapshot()).toEqual(before);
  });

  it.each([
    ["update_purchase_metadata", "existing", true],
    ["update_purchase_metadata", "new", true],
    ["record_browser_evidence", "existing", true],
    ["record_browser_evidence", "new", true],
    ["update_purchase_metadata", "order edited", false],
    ["record_browser_evidence", "order edited", false],
    ["record_browser_evidence", "link replaced", false],
  ] as const)(
    "restores an order link saved by %s (%s)",
    async (kind, prior, undone) => {
      const { party, vendor, order, code, store, undo, editOrder } =
        await household();
      await editOrder({ orderId: ORDER });
      const verifiedAt = new Date("2026-02-01T00:00:00Z");
      const orderKey = `order:${ORDER}`;
      await q().insert(browserOrderLocator).values({
        ledgerPartyId: party.id,
        vendorId: vendor.id,
        purchaseId: order.id,
        orderKey,
        orderId: ORDER,
        detailUrl: PAGE,
        verifiedAt,
      });
      const undoRecord: OlderChange["undo"] = {
        purchaseShortcode: code,
        vendorId: vendor.id,
        orderKey,
        before: {
          locatorDetailUrl: null,
          locatorVerifiedAt: null,
          locatorPurchaseId: prior === "existing" ? order.id : null,
          locatorOrderId: prior === "existing" ? ORDER : null,
          locatorExisted: prior === "existing",
        },
        after: {
          locatorDetailUrl: PAGE,
          locatorVerifiedAt: verifiedAt.toISOString(),
          locatorPurchaseId: order.id,
          locatorOrderId: ORDER,
        },
      };
      const proposalId = await store([
        kind === "update_purchase_metadata"
          ? {
              kind,
              purchaseShortcode: code,
              orderLocatorUrl: PAGE,
              undo: undoRecord,
            }
          : {
              kind,
              purchaseShortcode: code,
              detailUrl: PAGE,
              undo: undoRecord,
            },
      ]);
      if (prior === "order edited") await editOrder({ orderId: "MEMBER-1" });
      if (prior === "link replaced")
        await q()
          .update(browserOrderLocator)
          .set({ detailUrl: `${PAGE}?page=2` });
      expect(await undo(proposalId)).toMatchObject({
        undoneCount: undone ? 1 : 0,
        failedCount: undone ? 0 : 1,
      });
      expect(
        await q()
          .select({ detailUrl: browserOrderLocator.detailUrl })
          .from(browserOrderLocator),
      ).toEqual(
        prior === "new"
          ? []
          : [
              {
                detailUrl: undone
                  ? null
                  : prior === "link replaced"
                    ? `${PAGE}?page=2`
                    : PAGE,
              },
            ],
      );
    },
  );

  it.each([false, true])(
    "forgets a Product's saved listing unless it changed since (%s)",
    async (changed) => {
      const { party, vendor, code, store, undo } = await household();
      const item = await insert(ctx.db, "product", { name: "Pine cup" });
      const url = "https://store.example/products/cup";
      await q().insert(browserProductEvidence).values({
        ledgerPartyId: party.id,
        vendorId: vendor.id,
        productId: item.id,
        url,
        sku: "CUP-1",
      });
      const proposalId = await store([
        {
          kind: "record_browser_evidence",
          purchaseShortcode: code,
          productEvidence: [
            { productShortcode: item.shortcode, url, sku: "CUP-1" },
          ],
          undo: {
            purchaseShortcode: code,
            vendorId: vendor.id,
            productEvidence: [{ productId: item.id, url, sku: "CUP-1" }],
          },
        },
      ]);
      if (changed)
        await q().update(browserProductEvidence).set({ sku: "CUP-2" });
      expect(await undo(proposalId)).toMatchObject({
        undoneCount: changed ? 0 : 1,
      });
      expect(
        await q()
          .select({ sku: browserProductEvidence.sku })
          .from(browserProductEvidence),
      ).toEqual(changed ? [{ sku: "CUP-2" }] : []);
    },
  );

  it.each(["applied", "proposed"] as const)(
    "unwinds two notes in reverse, once (%s)",
    async (status) => {
      const { code, store, undo, editOrder, readOrder } = await household();
      const notes = [null, "First", "First\n\nSecond"];
      await editOrder({ notes: notes[2] });
      const proposalId = await store(
        [0, 1].map((step) => ({
          kind: "note_financial_discrepancy",
          purchaseShortcode: code,
          note: step ? "Second" : "First",
          undo: {
            purchaseShortcode: code,
            before: { notes: notes[step] },
            after: { notes: notes[step + 1] },
          },
        })),
        status,
      );
      await editOrder({ notes: "Member note" });
      expect(await undo(proposalId)).toMatchObject({
        undoneCount: 0,
        failedCount: 2,
      });
      expect((await readOrder()).notes).toBe("Member note");
      await editOrder({ notes: notes[2] });
      // A report that still waited for its member kept what Cubby had applied.
      expect(await undo(proposalId)).toMatchObject({
        undoneActionIds: ["change-1", "change-0"],
        status: status === "applied" ? "reverted" : "proposed",
      });
      expect((await readOrder()).notes).toBeNull();
      expect(await undo(proposalId)).toMatchObject({ undoneCount: 0 });
      expect(
        await q().$count(
          auditLog,
          and(
            eq(auditLog.writeSource, "repair_undo"),
            sql`${auditLog.runId} = (select ${browserRepairProposal.runId} from ${browserRepairProposal} where ${browserRepairProposal.id} = ${proposalId})`,
          ),
        ),
      ).toBe(2);
    },
  );

  it.each(["primary", "alternate"] as const)(
    "empties a parcel once, only while its contents are the same (%s number cited)",
    async (cited) => {
      const { order, code, line, store, undo, editOrder, giveAway } =
        await household();
      const item = await insert(ctx.db, "product", { name: "Pine cup" });
      const booked = await line(item.id);
      const trackingNumber = "TESTTRACKA";
      const { shipmentIds } = await recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "tracking_page",
            url: `https://tracking.example/${trackingNumber}`,
            externalKey: trackingNumber,
            capturedAt: `${DAY}T19:00:00Z`,
            content: "Synthetic tracking evidence",
          },
          purchaseId: order.shortcode,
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
                  sourceEventKey: "pickup",
                  kind: "carrier_possession",
                  timeBasis: "stated_event",
                  time: { kind: "date", value: DAY },
                  rawStatus: "Picked up",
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
      const [recorded] = await q()
        .select()
        .from(shipment)
        .where(eq(shipment.shortcode, shipmentIds[0]!));
      const parcel =
        cited === "primary"
          ? recorded
          : await updateShipmentRowWithIdentity(ctx.db, recorded!.id, {
              trackingNumber: "FIRSTLEG",
              extraTrackingNumbers: [
                { trackingNumber, carrierId: null, carrierName: null },
              ],
            });
      await q().insert(shipmentItem).values({
        shipmentId: parcel!.id,
        productId: item.id,
        expenseId: booked.id,
        quantity: 2,
      });
      const facts = {
        purchaseShortcode: code,
        shipmentShortcode: parseShortcodeFor("shipment", parcel!.shortcode),
        expenseShortcode: parseShortcodeFor("expense", booked.shortcode),
        productShortcode: parseShortcodeFor("product", item.shortcode),
        trackingNumber,
        quantity: 2,
      };
      const { revision } = await parcelRevision(ctx.db, parcel!);
      const proposalId = await store([
        {
          ...facts,
          kind: "attach_parcel_line",
          sourceUrl: PAGE,
          evidenceQuote: `2 Pine cup in ${trackingNumber}`,
          undo: { parcel: { ...facts, revision } },
        },
      ]);
      const contents = () =>
        q().select({ quantity: shipmentItem.quantity }).from(shipmentItem);
      // A member corrects the cited number after the change. Undo still owns the
      // exact contents, and must leave the corrected numbers alone.
      if (cited === "alternate")
        await updateShipmentRowWithIdentity(ctx.db, parcel!.id, {
          extraTrackingNumbers: [],
        });
      await giveAway();
      expect(await undo(proposalId)).toMatchObject({ failedCount: 1 });
      await editOrder({ purchaserOverrideId: null });
      await q().update(shipmentItem).set({ quantity: 1 });
      expect(await undo(proposalId)).toMatchObject({ failedCount: 1 });
      expect(await contents()).toEqual([{ quantity: 1 }]);
      await q().update(shipmentItem).set({ quantity: 2 });
      expect(await undo(proposalId)).toMatchObject({
        undoneActionIds: ["change-0"],
      });
      expect(await contents()).toEqual([]);
      expect(
        await q()
          .select({
            number: shipment.trackingNumber,
            others: shipment.extraTrackingNumbers,
          })
          .from(shipment),
      ).toEqual([
        {
          number: cited === "primary" ? trackingNumber : "FIRSTLEG",
          others: [],
        },
      ]);
      expect(await undo(proposalId)).toMatchObject({ undoneCount: 0 });
    },
  );
});
