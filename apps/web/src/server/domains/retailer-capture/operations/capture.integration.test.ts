import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createOperationDispatch } from "~/server/operation-runtime/operation-dispatch.server";
import { createTestRequestContext } from "~/server/testing/request-context";

import { captureTokenHash, mintCaptureToken } from "../policy/capture-token";
import {
  resolveMemberBinding,
  insertMemberGrant,
  readCaptureSettings,
  revokeMemberGrant,
} from "../repo/grants";
import { captureForDatabase } from "./capture-routes";
import { readCapturedOrder } from "./order-detail";

describe("Member-bound capture", () => {
  const ctx = withTestDb();
  it("checks ownership, replays once and refuses a revoked credential", async () => {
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
    const history = (returnStatus?: string) =>
      endpoint.history.POST({
        params: {},
        request: new Request("https://cubby.example.test/api/capture/history", {
          method: "POST",
          headers: { Authorization: "CubbyCapture " + token },
          body: JSON.stringify({
            version: 1,
            orders: [
              {
                orderId: id,
                kind: "Amazon",
                orderedAt: "2026-01-15",
                total: 10,
                products: [],
                returnStatus,
              },
            ],
          }),
        }),
      });
    expect(await (await history()).json()).toEqual({
      missing: [id],
      held: [],
      gaps: [],
    });
    expect(await readCapturedOrder(db, party.id, id)).toMatchObject({
      summary: { total: 10 },
      receipt: null,
      outcome: null,
    });
    expect(await readCapturedOrder(db, other.id, id)).toBeNull();
    expect(await (await submit()).json()).toMatchObject({ status: "ingested" });
    // A ready receipt gets one gap entry: its product page is still unread.
    expect(await (await history()).json()).toEqual({
      missing: [],
      held: [],
      gaps: [
        {
          orderId: id,
          products: ["B000000001"],
          shipment: true,
          return: false,
          gift_card: false,
          review: false,
        },
      ],
    });
    // The first request can be interrupted before the detail tab loads.
    expect(await (await history("refunded")).json()).toMatchObject({
      missing: [id],
      held: [],
      gaps: [{ orderId: id, return: true }],
    });
    expect(await (await history("refunded")).json()).toMatchObject({
      missing: [id],
      held: [],
    });
    expect(await (await submit()).json()).toMatchObject({ status: "replayed" });
    expect(await (await history("refunded")).json()).toMatchObject({
      missing: [],
      held: [],
    });
    expect(await readCapturedOrder(db, party.id, id)).toMatchObject({
      receipt: { total: 10, lines: [{ title: "Synthetic Widget" }] },
    });
    expect(await readCapturedOrder(db, other.id, id)).toBeNull();
    expect(await (await submit()).json()).toMatchObject({ status: "replayed" });
    expect(
      (await readCaptureSettings(db, member)).grants[0]?.captureCount,
    ).toBe(1);
    const product = {
      kind: "product",
      orderId: id,
      asin: "B000000001",
      title: "Synthetic Widget",
      brand: "Example",
    };
    const postProduct = async () => {
      const result = await endpoint.evidence.POST({
        params: {},
        request: new Request(
          "https://cubby.example.test/api/capture/evidence",
          {
            method: "POST",
            headers: { Authorization: "CubbyCapture " + token },
            body: JSON.stringify({ version: 1, items: [product] }),
          },
        ),
      });
      expect(result.status).toBe(200);
      return result.json();
    };
    expect(await postProduct()).toMatchObject({ saved: 1, replayed: 0 });
    expect(await postProduct()).toMatchObject({ saved: 0, replayed: 1 });
    expect(await readCapturedOrder(db, other.id, id)).toBeNull();
    const context = requireActor(
      createTestRequestContext(db, { auth: { userId: actor.userId } }),
    );
    const { handleOperationRequest } = createOperationDispatch({
      authenticate: async () =>
        systemPrincipal(context, { channel: "browser", credential: "cookie" }),
    });
    const response = await handleOperationRequest(
      new Request("https://cubby.example/api/operations/work.capturedOrder", {
        method: "POST",
        body: JSON.stringify({
          operation: "work.capturedOrder",
          input: { orderId: id },
        }),
      }),
    );
    expect(await response.json()).toMatchObject({
      ok: true,
      data: {
        receipt: { total: 10 },
        summary: { orderId: id },
        pageEvidence: [product],
      },
    });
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
    expect(await readCapturedOrder(db, party.id, paidId)).toMatchObject({
      receipt: {
        giftCardApplied: 10,
        total: 10,
        giftHold: "no_stored_value_account",
        refunds: [{ ...refund, posted: false }],
      },
    });
    await insert(db, "financialAccount", {
      name: "Synthetic stored value",
      identity: { kind: "stored_value" },
      providerVendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    expect((await submit({ ...paid, giftCardRefunds: [refund] })).status).toBe(
      200,
    );
    expect(await readCapturedOrder(db, party.id, paidId)).toMatchObject({
      receipt: { giftHold: null, refunds: [{ ...refund, posted: true }] },
      outcome: { settledAmount: 8, netSpend: 8, paymentSettled: true },
    });
    const remainder = { ...refund, reference: "credit-2", amount: 8 };
    expect(
      (await submit({ ...paid, giftCardRefunds: [refund, remainder] })).status,
    ).toBe(200);
    expect(await readCapturedOrder(db, party.id, paidId)).toMatchObject({
      outcome: {
        settledAmount: 0,
        netSpend: 0,
        paymentSettled: true,
        itemLines: 1,
      },
    });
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
    // The same external order cannot change merchants even for this member.
    expect(
      (
        await submit({
          orderId: grocery.orderId,
          pageUrl:
            "https://www.amazon.com/your-orders/order-details?orderID=" +
            grocery.orderId,
        })
      ).status,
    ).toBe(409);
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
    const mixed = () =>
      endpoint.history.POST({
        params: {},
        request: new Request("https://cubby.example.test/api/capture/history", {
          method: "POST",
          headers: {
            Authorization: "CubbyCapture " + token,
            origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
          },
          body: JSON.stringify({
            version: 1,
            orders: [
              { orderId: id, kind: "Amazon" },
              { orderId: grocery.orderId, kind: "Whole Foods" },
              { orderId: freshId, kind: "Fresh" },
            ].map((o) => ({
              ...o,
              orderedAt: "2026-01-15",
              total: 10,
              products: ["B000000001"],
            })),
          }),
        }),
      });
    expect(await (await mixed()).json()).toMatchObject({
      missing: [freshId],
      held: [],
      gaps: [{ orderId: id }, { orderId: grocery.orderId }],
    });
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
    expect((await submit({ ...fresh, grandTotal: 11 })).status).toBe(422);
    expect(await (await submit(fresh)).json()).toMatchObject({
      status: "ingested",
    });
    expect(await (await mixed()).json()).toMatchObject({
      missing: [],
      held: [],
      gaps: [
        { orderId: id },
        { orderId: grocery.orderId },
        { orderId: freshId },
      ],
    });
    expect(await readCapturedOrder(db, party.id, freshId)).toMatchObject({
      summary: { kind: "Fresh" },
      receipt: {
        merchant: "Amazon Fresh",
        total: 10,
        lines: [{ amount: 8 }, { amount: 2, kind: "tip" }],
      },
    });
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
    expect((await history()).status).toBe(401);
    expect(
      await repositoryQueries(db)
        .select({ id: sourceOrderObservation.id })
        .from(sourceOrderObservation),
    ).toHaveLength(4);
  });
});
