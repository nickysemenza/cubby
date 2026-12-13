import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { purchase, sourceOrderObservation } from "~/server/db/schema";
import { readCaptureConvergenceReceipt } from "~/server/domains/purchase-import/operations/capture-convergence";

import { captureTokenHash, mintCaptureToken } from "../policy/capture-token";
import {
  resolveMemberBinding,
  insertMemberGrant,
  readCaptureSettings,
  revokeMemberGrant,
} from "../repo/grants";
import { captureForDatabase } from "./capture-routes";

describe("Member-bound capture", () => {
  const ctx = withTestDb();
  it("checks ownership, replays once, keeps printed refunds and refuses a revoked credential", async () => {
    const { db, actor } = ctx;
    const party = await insert(db, "ledgerParty", {
      kind: "member",
      userId: actor.userId,
      name: "Synthetic member",
    });
    const other = await insert(db, "ledgerParty", {
      kind: "member",
      name: "Other member",
    });
    const vendor = await insert(db, "vendor", {
      name: "Synthetic retailer",
      website: "https://www.amazon.com",
    });
    const account = await insert(db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: vendor.id,
    });
    const foreign = await insert(db, "vendorAccount", {
      ledgerPartyId: other.id,
      vendorId: vendor.id,
    });
    const member = { userId: actor.userId, ledgerPartyId: party.id };
    expect(
      await resolveMemberBinding(db, member, "amazon", { id: foreign.id }),
    ).toBeNull();
    const binding = await resolveMemberBinding(db, member, "amazon", {
      id: account.id,
    });
    if (!binding) throw new Error("Missing test account");
    const token = mintCaptureToken();
    const grant = await insertMemberGrant(
      db,
      binding,
      await captureTokenHash(token),
    );
    const endpoint = captureForDatabase(db);
    const submit = (overrides: Record<string, unknown> = {}) =>
      endpoint.retailer.POST({
        params: {},
        request: new Request(
          "https://cubby.example.test/api/capture/retailer",
          {
            method: "POST",
            headers: {
              Authorization: "CubbyCapture " + token,
              origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              version: 1,
              client: "chrome_extension",
              order: {
                retailer: "amazon",
                orderId: "111-0000000-0000001",
                pageUrl:
                  "https://www.amazon.com/gp/your-account/order-details?orderID=111-0000000-0000001",
                orderedAt: "2026-01-15",
                currency: "USD",
                grandTotal: 10,
                lines: [
                  {
                    title: "Synthetic Widget",
                    quantity: 1,
                    amount: 10,
                    productUrl: "https://www.amazon.com/dp/B000000001",
                  },
                ],
                ...overrides,
                extractorVersion: "amazon-1",
              },
            }),
          },
        ),
      });
    const id = "111-0000000-0000001";
    const observations = (orderId: string) =>
      repositoryQueries(db)
        .select({
          party: sourceOrderObservation.ledgerPartyId,
          extraction: sourceOrderObservation.extraction,
        })
        .from(sourceOrderObservation)
        .where(
          eq(sourceOrderObservation.sourceExternalKey, "amazon:" + orderId),
        );
    const outcomes = async (orderId: string) =>
      (
        await readCaptureConvergenceReceipt(db, {
          externalKeys: ["amazon:" + orderId],
          includeItems: true,
        })
      ).items ?? [];
    expect(await (await submit()).json()).toMatchObject({ status: "ingested" });
    expect(await (await submit()).json()).toMatchObject({ status: "replayed" });
    expect(await (await submit()).json()).toMatchObject({ status: "replayed" });
    expect(await observations(id)).toEqual([
      expect.objectContaining({
        party: party.id,
        extraction: expect.objectContaining({
          candidate: expect.objectContaining({
            printedGrandTotal: 10,
            lines: [expect.objectContaining({ title: "Synthetic Widget" })],
          }),
        }),
      }),
    ]);
    expect(
      (await readCaptureSettings(db, member)).grants[0]?.captureCount,
    ).toBe(1);
    const paidId = "111-0000000-0000003";
    const paid = {
      orderId: paidId,
      pageUrl:
        "https://www.amazon.com/your-orders/order-details?orderID=" + paidId,
      grandTotal: 0,
      giftCardApplied: 10,
    };
    const refund = {
      reference: "credit-1",
      amount: 2,
      creditedAt: "2026-01-18",
    };
    expect((await submit({ ...paid, giftCardRefunds: [refund] })).status).toBe(
      200,
    );
    expect((await submit(paid)).status).toBe(200);
    // With no stored value account the credit is held, yet it stays on the
    // immutable observation that printed it; a later page without it does
    // not erase it.
    const candidates = (await observations(paidId)).map(
      (row) => row.extraction.candidate,
    );
    expect(candidates).toHaveLength(2);
    expect(candidates).toContainEqual(
      expect.objectContaining({
        printedGrandTotal: 10,
        storedValueRefunds: [refund],
      }),
    );
    expect(
      candidates.filter((candidate) => !candidate?.storedValueRefunds),
    ).toHaveLength(1);
    await insert(db, "financialAccount", {
      name: "Synthetic stored value",
      identity: { kind: "stored_value" },
      providerVendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    expect((await submit({ ...paid, giftCardRefunds: [refund] })).status).toBe(
      200,
    );
    expect(await outcomes(paidId)).toContainEqual(
      expect.objectContaining({
        settledAmount: 8,
        netSpend: 8,
        paymentSettled: true,
      }),
    );
    const remainder = { ...refund, reference: "credit-2", amount: 8 };
    expect(
      (await submit({ ...paid, giftCardRefunds: [refund, remainder] })).status,
    ).toBe(200);
    expect(await outcomes(paidId)).toContainEqual(
      expect.objectContaining({
        settledAmount: 0,
        netSpend: 0,
        paymentSettled: true,
        itemLines: 1,
      }),
    );
    const grocery = {
      orderId: "111-0000000-0000002",
      pageUrl:
        "https://www.amazon.com/fopo/order-details?orderID=111-0000000-0000002",
      lines: [
        { title: "Synthetic produce", quantity: 0.5, unit: "lb", amount: 10 },
      ],
    };
    expect((await submit(grocery)).status).toBe(409);
    const store = await insert(db, "vendor", {
      name: "Fixture grocery",
      website: "www.wholefoodsmarket.com/stores/example",
    });
    await insert(db, "vendorAccount", {
      ledgerPartyId: other.id,
      vendorId: store.id,
    });
    expect((await submit(grocery)).status).toBe(409);
    await insert(db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: store.id,
    });
    expect(await (await submit(grocery)).json()).toMatchObject({
      status: "ingested",
    });
    expect(await (await submit(grocery)).json()).toMatchObject({
      status: "replayed",
    });
    // Amazon and Whole Foods Market are sibling retailers: the member's
    // Amazon page of the same order converges on the Whole Foods Purchase.
    expect(
      (
        await submit({
          orderId: grocery.orderId,
          pageUrl:
            "https://www.amazon.com/your-orders/order-details?orderID=" +
            grocery.orderId,
        })
      ).status,
    ).toBe(200);
    expect(
      await repositoryQueries(db)
        .select({ vendorId: purchase.vendorId })
        .from(purchase)
        .where(eq(purchase.orderId, grocery.orderId)),
    ).toEqual([{ vendorId: store.id }]);
    const rows = await repositoryQueries(db)
      .select()
      .from(sourceOrderObservation);
    expect(
      rows.find((row) => row.vendorId === store.id)?.extraction.candidate
        ?.lines[0],
    ).toMatchObject({
      quantity: 0.5,
      amount: 10,
      title: "Synthetic produce (0.5 lb)",
    });
    const freshId = "111-0000000-0000004";
    const fresh = {
      orderId: freshId,
      pageUrl:
        "https://www.amazon.com/uff/your-account/order-details?orderID=" +
        freshId,
      lines: [
        { title: "Synthetic fruit", amount: 8, quantity: 2.5, unit: "lb" },
      ],
      charges: [{ kind: "tip", label: "Driver tip", amount: 2 }],
    };
    const unbalanced = await submit({ ...fresh, grandTotal: 11 });
    expect(unbalanced.status).toBe(422);
    expect(await unbalanced.json()).toMatchObject({
      issues: [
        {
          path: "order",
          message: expect.stringContaining("incomplete_receipt"),
        },
      ],
    });
    expect(await (await submit(fresh)).json()).toMatchObject({
      status: "ingested",
    });
    expect(
      (await observations(freshId))[0]?.extraction.candidate,
    ).toMatchObject({
      merchant: "Amazon Fresh",
      printedGrandTotal: 10,
      lines: [{ amount: 8 }, { amount: 2, lineKind: "tip" }],
    });
    // An order whose Purchase is booked to another member's account at the
    // Vendor is refused, not re-filed under this capture key's account.
    const bookedId = "111-0000000-0000005";
    await insert(db, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: foreign.id,
      orderId: bookedId,
      date: "2026-01-15",
    });
    expect(
      (
        await submit({
          orderId: bookedId,
          pageUrl:
            "https://www.amazon.com/gp/your-account/order-details?orderID=" +
            bookedId,
        })
      ).status,
    ).toBe(409);
    expect(await observations(bookedId)).toEqual([]);
    const second = await insert(db, "vendor", {
      name: "Second grocery fixture",
      browserDomains: ["wholefoodsmarket.com"],
    });
    await insert(db, "vendorAccount", {
      ledgerPartyId: party.id,
      vendorId: second.id,
    });
    expect((await submit(grocery)).status).toBe(409);
    expect(await revokeMemberGrant(db, actor.userId, grant.id)).toBe(true);
    expect((await submit()).status).toBe(401);
    expect(
      await repositoryQueries(db)
        .select({ id: sourceOrderObservation.id })
        .from(sourceOrderObservation),
    ).toHaveLength(7);
  });
});
