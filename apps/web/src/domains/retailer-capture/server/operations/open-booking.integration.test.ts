import type { BrowserClipOut } from "@cubby/schemas/browser-companion";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { recordUndoneOrder } from "~/domains/purchase-money/server/repo/itemization-undo";
import { withMoneyLock } from "~/server/db/money-lock";
import { sourceOrderObservation } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { PINNED_CHROME_EXTENSION_ORIGIN } from "~/server/http/capture-origin";

import { resolveBrowserInstance } from "../repo/grants";
import { releaseHeldReceipt } from "../repo/held-receipts";
import { BROWSER_INSTANCE_HEADER } from "./capture-endpoint";
import { bookingCaptureHandlers } from "./clip-booking.fixtures";
import {
  DAY,
  HOST,
  type Household,
  itemizePurchaseFixture,
  ORDER,
  pageText,
  readingOf,
} from "./itemize-purchase.fixtures";
import { openBooking } from "./open-booking";

// Every member, store, order, item and amount here is synthetic.
describe("booking an order a member took back", () => {
  const ctx = withTestDb();
  const { q, household, bankPurchase, repairRun, stateOf, lines, ...fixture } =
    itemizePurchaseFixture(ctx);

  /** The member's browser on the order's page, as Chrome sends it. */
  async function browser() {
    const instance = crypto.randomUUID();
    await resolveBrowserInstance(ctx.db, ctx.actor.userId, instance, {
      autoRegister: true,
    });
    const { clip } = bookingCaptureHandlers(
      ctx.db,
      {
        classifyPage: async () => null,
        read: async () => readingOf().order,
      },
      { authenticateSession: async () => ctx.actor },
    );
    return async (trigger: "manual" | "passive") => {
      const response = await clip.POST({
        params: {},
        request: new Request("https://cubby.example.test/api/capture/clip", {
          method: "POST",
          headers: {
            [BROWSER_INSTANCE_HEADER]: instance,
            origin: PINNED_CHROME_EXTENSION_ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            destination: "order",
            trigger,
            orderId: ORDER,
            pageUrl: `https://${HOST}/orders/1001`,
            title: "Order details",
            compactText: pageText(),
          }),
        }),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as BrowserClipOut;
    };
  }
  const decisions = () => q().select().from(decision).orderBy(decision.id);
  const observations = () =>
    q()
      .select()
      .from(sourceOrderObservation)
      .orderBy(sourceOrderObservation.id);
  /** An undo that left no held copy, so only its decision guards the order. */
  const takeBack = (
    { vendor, party }: Household,
    target: Awaited<ReturnType<typeof bankPurchase>>,
  ) =>
    recordUndoneOrder(
      ctx.db,
      ctx.actor,
      { orderId: ORDER },
      {
        purchaseId: target.id,
        receiptRef: "synthetic",
        vendorId: vendor.id,
        ledgerPartyId: party.id,
        totalMinor: 2000,
        date: DAY,
      },
    );

  it.each(["passive", "manual"] as const)(
    "keeps the page a %s visit read and leaves the undo to the member's own request",
    async (trigger) => {
      const home = await household();
      // The charge vouches for the order, so nothing but the undo stops it.
      const target = await bankPurchase(home, { orderId: ORDER });
      await takeBack(home, target);
      const visit = await browser();
      const [money, undone] = [await stateOf(), await decisions()];

      expect(await visit(trigger)).toMatchObject({
        stage: "needs_review",
        entity: null,
        reviewReasons: ["settlement_waiting"],
      });
      const kept = await observations();
      expect(kept).toMatchObject([{ purchaseId: null }]);
      await visit(trigger);
      expect(await observations()).toEqual(kept);
      expect(await stateOf()).toEqual(money);
      expect(await decisions()).toEqual(expect.arrayContaining(undone));
      expect(
        (await decisions()).filter(({ kind }) => kind === "release"),
      ).toEqual([]);

      // Releasing the page lifts no undo. Naming the purchase does.
      const member = {
        userId: ctx.actor.userId,
        ledgerPartyId: home.party.id,
      };
      expect(
        await releaseHeldReceipt(ctx.db, ctx.actor, member, kept[0]!.id),
      ).toEqual({ released: true, purchaseId: null });
      expect(await stateOf()).toEqual(money);
      const { itemize } = await repairRun(home, target);
      fixture.applied(await itemize());
      expect(await lines(target.id)).toMatchObject(fixture.ITEMS);
    },
  );

  it("leaves an undone itemization and its hold alone on a passive visit", async () => {
    const home = await household();
    const target = await bankPurchase(home);
    const { itemize } = await repairRun(home, target);
    const receipt = fixture.applied(await itemize());
    await fixture.undo(target.id, receipt.receiptRef);
    const visit = await browser();
    const before = [await stateOf(), await decisions()];

    expect(await visit("passive")).toMatchObject({ entity: null });
    expect([await stateOf(), await decisions()]).toEqual(before);
    const held = await observations();
    expect(held).toHaveLength(1);
    await visit("passive");
    expect(await observations()).toEqual(held);
  });

  it.each([
    ["passive", { refused: "undone" }, 0],
    ["scheduled", { refused: "undone" }, 0],
    ["member", { holds: [], ownHolds: [] }, 1],
  ] as const)(
    "answers a %s request that names the undone purchase with %j",
    async (authority, answer, releases) => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      await takeBack(home, target);
      const before = await decisions();

      const opened = await withMoneyLock(ctx.db, (tx) =>
        openBooking(tx, ctx.actor, {
          authority,
          store: { vendorId: home.vendor.id, ledgerPartyId: home.party.id },
          vendorIds: [home.vendor.id],
          account: null,
          grantId: null,
          order: { orderId: ORDER, orderedAt: DAY },
          orderLocator: "",
          externalKey: "synthetic",
          aliases: [],
          target: {
            id: target.id,
            vendorId: home.vendor.id,
            receipts: [],
            totalMinor: 2000n,
          },
        }),
      );
      expect(opened).toEqual(answer);
      const after = await decisions();
      expect(after).toHaveLength(before.length + releases);
      expect(after.filter(({ kind }) => kind === "release")).toHaveLength(
        releases,
      );
    },
  );
});
