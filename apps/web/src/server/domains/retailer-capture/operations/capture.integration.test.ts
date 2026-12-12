import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";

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
                lines: [{ title: "Synthetic Widget", quantity: 1, amount: 10 }],
                ...overrides,
                extractorVersion: "amazon-1",
              },
            }),
          },
        ),
      });
    expect(await (await submit()).json()).toMatchObject({ status: "ingested" });
    expect(await (await submit()).json()).toMatchObject({ status: "replayed" });
    expect(
      (await readCaptureSettings(db, member)).grants[0]?.captureCount,
    ).toBe(1);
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
      website: "https://www.wholefoodsmarket.com/",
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
    const second = await insert(db, "vendor", {
      name: "Second grocery fixture",
      website: "https://wholefoodsmarket.com/",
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
    ).toHaveLength(2);
  });
});
