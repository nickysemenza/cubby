import { startPurchaseInvestigationInput } from "@cubby/schemas/browser-repair";
import { runEntityId, userId } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import * as gmail from "~/domains/purchase-import/server/repo/gmail/provider";
import type { GmailMessage } from "~/domains/purchase-import/server/repo/gmail/types";
import { setHouseholdReceiptLookup } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { saveBrowserRepairProposal } from "~/domains/retailer-capture/server/operations/browser-repair";
import { readInvestigationTarget } from "~/domains/retailer-capture/server/repo/investigation-target";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { browserRepairProposal } from "~/server/db/browser-companion-schema";
import {
  email,
  purchase,
  run,
  runOperation,
  shipmentSourceCapture,
  shopOrder,
  vendor,
} from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { requireActor } from "~/server/http/request-context";
import { createMcpServer } from "~/server/mcp/server";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

import { searchInvestigationMail } from "./investigation-mail";
import {
  investigationCalls,
  investigationFixture,
  plainMailPart,
  syntheticGmail,
} from "./investigation.fixtures";

describe("one-off order investigation", () => {
  const ctx = withTestDb();
  const {
    q,
    household,
    runRow,
    pages,
    queued,
    addMember,
    agentHost,
    connectMailbox,
    startInvestigation,
  } = investigationFixture(ctx);

  const shopLead = (
    shopOrderId: string,
    displayName: string,
    links: Pick<
      typeof shopOrder.$inferInsert,
      "ledgerPartyId" | "linkedPurchaseId" | "vendorId"
    >,
  ) =>
    insertWithShortcode(ctx.db, "shopOrder", {
      ...links,
      shopOrderId,
      displayName,
      source: "shopify",
      rawPayload: {},
    });

  const publishDetachedReport = (
    id: typeof run.$inferSelect.id,
    generation: string,
  ) =>
    saveBrowserRepairProposal(ctx.db, id, {
      proposalId: crypto.randomUUID(),
      generation,
      piTaskId: "1",
      proposal: {
        summary: "This report should not be published.",
        findings: [],
      },
    });

  it("follows an unnumbered preorder across household records and owner-granted mail", async () => {
    const home = await household();
    const owner = testUserId("synthetic-preorder-owner");
    const party = await addMember(
      owner,
      "Synthetic buyer",
      "buyer@example.test",
    );
    const title = "Northwind Quarterly";
    const day = "2026-06-03";
    await q()
      .update(vendor)
      .set({ aliases: ["Northwind Press"] })
      .where(eq(vendor.id, home.vendor.id));
    const shop = await insertWithShortcode(ctx.db, "shopOrder", {
      ledgerPartyId: party.id,
      shopOrderId: "synthetic-magazine-preorder",
      source: "shopify",
      displayName: "Magazine preorder",
      sellerName: "Northwind Press",
      sellerDomain: "store.example",
      vendorId: home.vendor.id,
      placedAt: new Date(`${day}T19:00:00Z`),
      currency: "USD",
      total: 1450n,
      rawPayload: { line_items: [{ item: { title } }] },
    });
    const booked = await insertWithShortcode(ctx.db, "purchase", {
      purchaserOverrideId: party.id,
      vendorId: home.vendor.id,
      date: day,
      statedTotal: 1450n,
    });
    await insertWithShortcode(ctx.db, "expense", {
      name: title,
      cost: 1450n,
      date: day,
      purchaseId: booked.id,
      lineKind: "principal",
      costType: "materials",
      trade: "other",
    });
    await connectMailbox("preorder-own", ctx.actor.userId);
    const mailboxId = "preorder-shared";
    const connectionId = await connectMailbox(mailboxId, owner);
    const share = (enabled: boolean) =>
      setHouseholdReceiptLookup(
        ctx.db,
        { mailboxId, enabled },
        { userId: owner, ledgerPartyId: party.id },
      );
    const mail = (
      id: string,
      subject: string,
      body: string,
      authenticated = true,
      domain = "store.example",
    ) =>
      ({
        id,
        internalDate: String(Date.parse("2026-06-04T19:00:00Z")),
        payload: {
          ...plainMailPart(body),
          headers: [
            {
              name: "From",
              value: `${domain === "store.example" ? "Northwind Press" : "Orders"} <orders@${domain}>`,
            },
            { name: "Subject", value: subject },
            {
              name: "Authentication-Results",
              value: `mx.google.com; dmarc=${authenticated ? "pass" : "fail"} header.from=${domain}`,
            },
          ],
        },
      }) satisfies GmailMessage;
    const update = mail(
      "shipping-update",
      "Your preorder shipping update",
      `Shipping update for ${title}: Your order will ship in October.\nUnrelated synthetic private note.`,
    );
    const receipt = mail(
      "receipt",
      "Your receipt",
      [
        "Order date: June 3, 2026",
        title,
        "$12.00",
        "Subtotal $12.00",
        "Shipping & handling",
        "$1.50",
        "Estimated tax $0.50",
        "Service fee $0.50",
        "Grand total $14.50",
        "Private reimbursement note $60.00",
        "Private account note",
        "$80.00",
      ].join("\n"),
    );
    const unrelated = mail(
      "private",
      "Our call",
      `Discuss ${title} on our call.`,
    );
    const spoof = mail(
      "spoof",
      "Your order receipt",
      `Receipt for ${title}`,
      false,
    );
    const otherReceipt = mail(
      "other-receipt",
      "Your order receipt",
      "Another item\nGrand total $14.50",
      true,
      "unrelated.example",
    );
    const originals = [update, receipt, unrelated, spoof, otherReceipt];
    const queries: string[] = [];
    const own = syntheticGmail(
      async () => ({ messages: [] }),
      async () => unrelated,
    );
    const shared = syntheticGmail(
      async ({ query }) => {
        queries.push(query);
        return { messages: originals };
      },
      async (id) => originals.find((message) => message.id === id)!,
    );
    const connect = vi
      .spyOn(gmail, "gmailProviderForUser")
      .mockImplementation(async (_db, _userId, mailbox) =>
        mailbox === mailboxId ? shared : own,
      );
    try {
      const { runId } = await startInvestigation(home.party, {
        target: { entity: "shopOrder", id: shop.shortcode },
        intent: "find_purchase",
        mode: "repair",
      });
      const { dispatchEventId } = await runRow(runId);
      await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
      const call = investigationCalls(
        () => agentHost(runId),
        runId,
        dispatchEventId!,
      );
      const context = await call("run_read", "repair_context", {});
      expect(context.structuredContent).toMatchObject({
        investigation: {
          anchors: [],
          clues: {
            merchant: "Northwind Press",
            aliases: ["Northwind Press"],
            date: day,
            amount: 14.5,
            items: [title],
            readOnly: true,
          },
        },
      });
      const search = (terms: string[]) =>
        call("run_read", "investigation_mail_search", {
          anchor: { kind: "receipt", terms, from: day, to: "2026-06-10" },
        });
      expect((await search([title])).structuredContent).toMatchObject({
        candidates: [],
        purchases: [
          { id: booked.shortcode, order: null, items: [title], readOnly: true },
        ],
      });
      expect(queries).toEqual([]);
      await share(true);
      const result = await search([title]);
      expect(result.structuredContent).toMatchObject({
        candidates: [
          {
            subject: update.payload.headers[1]!.value,
            text: expect.stringContaining("will ship in October"),
          },
          {
            subject: "Your receipt",
            text: expect.stringContaining("Grand total $14.50"),
          },
        ],
      });
      const body = JSON.stringify(result.structuredContent);
      expect(body).not.toContain("Unrelated synthetic private note");
      expect(body).not.toContain(connectionId);
      expect(body).not.toContain(mailboxId);
      const byMerchant = await search(["Northwind Press"]);
      expect(byMerchant.structuredContent).toMatchObject({
        candidates: expect.arrayContaining([
          {
            candidate: expect.any(String),
            sender: expect.stringContaining("Northwind Press"),
            subject: "Your receipt",
            receivedAt: expect.any(String),
            text: [
              "Order date: June 3, 2026",
              title,
              "$12.00",
              "Subtotal $12.00",
              "Shipping & handling",
              "$1.50",
              "Estimated tax $0.50",
              "Service fee $0.50",
              "Grand total $14.50",
            ].join("\n"),
          },
        ]),
      });
      const refined = await search(["$14.50"]);
      const { candidates } = refined.structuredContent as {
        candidates: { candidate: string }[];
      };
      expect(candidates).toHaveLength(1);
      expect(queries.at(-1)).toContain('"$14.50"');
      expect(
        (
          await call("run", "investigation_mail_acquire", {
            candidate: candidates[0]!.candidate,
            importOrder: true,
          })
        ).isError,
      ).toBe(true);
      await share(false);
      expect((await search([title])).structuredContent).toMatchObject({
        candidates: [],
      });
      expect(await q().select().from(email)).toHaveLength(0);
      expect(
        await q()
          .select({ linked: shopOrder.linkedPurchaseId })
          .from(shopOrder),
      ).toEqual([{ linked: null }]);
    } finally {
      connect.mockRestore();
    }
  });

  it("starts an unlinked parcel, follows verified mail leads and reports without writing a Purchase", async () => {
    const home = await household();
    const tracking = "940010000000001";
    const shop = await shopLead(
      "synthetic-parcel",
      "Shipped with Synthetic Carrier",
      {
        ledgerPartyId: home.party.id,
        linkedPurchaseId: null,
        vendorId: null,
      },
    );
    const {
      shipmentIds: [shipmentId],
    } = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "tracking_page",
          url: "https://tracking.example/package",
          externalKey: "synthetic-package",
          capturedAt: "2026-06-06T09:00:00Z",
          content: `Synthetic pickup ${tracking}`,
        },
        purchaseId: null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: tracking,
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "Synthetic Parcel Carrier",
            trackingNumber: tracking,
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "scan-one",
                kind: "carrier_possession",
                timeBasis: "stated_event",
                time: { kind: "instant", value: "2026-06-03T09:00:00Z" },
                rawStatus: "Synthetic pickup",
                location: null,
                carrierId: null,
                carrierName: "Synthetic Parcel Carrier",
                trackingNumber: tracking,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const input = startPurchaseInvestigationInput.parse({
      target: { entity: "shipment", id: shipmentId },
      intent: "find_purchase",
    });
    const { party } = home;
    const actor = { userId: ctx.actor.userId, name: party.name, email: null };
    const start = () => startInvestigation(party, input);
    const { runId, runShortcode } = await start();
    expect(await start()).toMatchObject({ runId, created: false });
    expect(queued).toHaveBeenCalledTimes(1);
    const { dispatchEventId: generation } = await runRow(runId);
    expect(await pages(runId)).toEqual([]);

    await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
    const host = agentHost(runId);
    const call = investigationCalls(() => host, runId, generation!);

    const anchor = { kind: "tracking" as const, value: tracking };
    const order = { kind: "order" as const, value: "TEST-1001" };
    const context = await call("run_read", "repair_context", {});
    expect(context).not.toHaveProperty("isError", true);
    expect(context.structuredContent).toMatchObject({
      targetKind: "investigation",
      purchase: null,
      mode: "investigate",
      investigation: { intent: "find_purchase", anchors: [anchor] },
    });
    const forged = await call("run_read", "investigation_mail_search", {
      anchor: { kind: "order", value: "OTHER-1234" },
    });
    expect(forged.isError).toBe(true);
    expect(
      await call("run_read", "investigation_mail_search", { anchor }),
    ).toHaveProperty("structuredContent", { candidates: [], purchases: [] });

    const connectionId = await connectMailbox(
      "synthetic-mailbox",
      actor.userId,
    );
    const message = {
      id: "synthetic-message",
      internalDate: String(Date.parse("2026-06-03T09:00:00Z")),
      payload: {
        ...plainMailPart(`Tracking ${tracking} Order #${order.value}`),
        headers: [
          { name: "From", value: "orders@retailer.example" },
          { name: "Subject", value: "Your order shipped" },
        ],
      },
    } satisfies GmailMessage;
    const queries: string[] = [];
    const provider = syntheticGmail(
      async ({ query }) => {
        queries.push(query);
        return {
          messages: query.includes(tracking) ? [{ id: message.id }] : [],
        };
      },
      async () => message,
    );
    const member = { ledgerPartyId: party.id, userId: actor.userId };
    // Seed the same link the Shop detail page reads for this parcel.
    await q()
      .update(shipmentSourceCapture)
      .set({ shopOrderId: shop.id })
      .where(
        eq(
          shipmentSourceCapture.sourceKey,
          `tracking_page:${ctx.actor.userId}:https://tracking.example/package:synthetic-package`,
        ),
      );
    const shopScope = await readInvestigationTarget(ctx.db, member, {
      entity: "shopOrder",
      id: shop.shortcode,
    });
    expect(shopScope.anchors).toEqual([anchor]);
    const evidence = {
      id: runEntityId.parse(runId),
      generation: generation!,
      member,
      scope: await readInvestigationTarget(ctx.db, member, input.target),
    };
    const search = (request: Parameters<typeof searchInvestigationMail>[2]) =>
      searchInvestigationMail(
        { db: ctx.db, userId: actor.userId, connect: async () => provider },
        evidence,
        request,
        (work) => work(ctx.db, evidence),
      );
    const result = await search({ anchor });
    expect(result).toMatchObject({
      candidates: [{ text: expect.stringContaining(order.value) }],
      purchases: [],
    });
    expect(JSON.stringify(result)).not.toContain(connectionId);
    const { candidate } = result.candidates[0]!;
    await expect(
      search({ candidate, anchor: { ...order, value: "OTHER-1234" } }),
    ).rejects.toThrow("unavailable");
    await expect(search({ candidate, anchor: order })).resolves.toEqual({
      candidates: [],
      purchases: [],
    });
    expect(queries).toEqual([
      expect.stringContaining(tracking),
      expect.stringContaining(order.value),
    ]);

    const denied = await call("run", "investigation_mail_acquire", {
      candidate,
    });
    expect(denied.isError).toBe(true);
    const summary =
      "The shipping email named order TEST-1001. No Purchase was verified.";
    const finding = {
      severity: "info" as const,
      title: "Order reference found",
      detail:
        "The shipping email names TEST-1001. No live Purchase matched it.",
    };
    await host.saveBrowserRepairProposal({
      proposalId: crypto.randomUUID(),
      generation: generation!,
      piTaskId: "1",
      proposal: { summary, findings: [{ id: "order-reference", ...finding }] },
    });
    expect(await q().$count(browserRepairProposal)).toBe(0);
    expect(
      await q()
        .select()
        .from(runOperation)
        .where(eq(runOperation.kind, "repair_report")),
    ).toMatchObject([
      {
        runId,
        state: "completed",
        result: {
          generation,
          proposal: {
            summary,
            findings: [{ id: "order-reference", ...finding }],
          },
        },
      },
    ]);
    const readSnapshot = (memberId = actor.userId) =>
      callMcpTool(
        createMcpServer(),
        "run_read",
        { action: "work_snapshot", input: { runId: runShortcode } },
        requireActor(
          createTestRequestContext(ctx.db, { auth: { userId: memberId } }),
        ),
      );
    const ownerSnapshot = await readSnapshot();
    expect(ownerSnapshot.isError).not.toBe(true);
    expect(ownerSnapshot.structuredContent).toHaveProperty("repair", {
      status: "findings_only",
      summary,
      findings: [finding],
    });

    const foreignUserId = userId.parse("synthetic-other-investigator");
    await addMember(
      foreignUserId,
      "Other synthetic investigator",
      "other-investigator@example.test",
    );
    const foreignSnapshot = await readSnapshot(foreignUserId);
    expect(foreignSnapshot.isError).not.toBe(true);
    expect(foreignSnapshot.structuredContent).not.toHaveProperty(
      "repair.status",
    );
    expect(JSON.stringify(foreignSnapshot)).not.toContain(summary);
    expect(JSON.stringify(foreignSnapshot)).not.toContain(finding.detail);

    await q()
      .update(run)
      .set({ dispatchEventId: crypto.randomUUID() })
      .where(eq(run.id, runEntityId.parse(runId)));
    const nextSnapshot = await readSnapshot();
    expect(nextSnapshot.isError).not.toBe(true);
    expect(nextSnapshot.structuredContent).not.toHaveProperty("repair.status");
    expect(JSON.stringify(nextSnapshot)).not.toContain(summary);
    expect(JSON.stringify(nextSnapshot)).not.toContain(finding.detail);
    expect(await q().$count(purchase)).toBe(0);
  });

  it("uses a household Shop order as a lead without the other member's Purchase authority", async () => {
    const home = await household();
    const seller = home.vendor;
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Other synthetic member",
    });
    const otherPurchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: seller.id,
      purchaserOverrideId: other.id,
      orderId: "TEST-2002",
    });
    const shop = await shopLead("synthetic-shop-order", "TEST-2002", {
      ledgerPartyId: other.id,
      linkedPurchaseId: otherPurchase.id,
      vendorId: seller.id,
    });
    const { party } = home;
    const input = startPurchaseInvestigationInput.parse({
      target: { entity: "shopOrder", id: shop.shortcode },
      intent: "find_receipt",
      mode: "repair",
    });
    const result = await startInvestigation(party, input);
    expect(await runRow(result.runId)).toMatchObject({
      ledgerPartyId: party.id,
      input: {
        targetKind: "investigation",
        allowedOrigins: [],
        mode: "repair",
        investigation: { target: input.target },
      },
    });
    expect(await pages(result.runId)).toEqual([]);
  });

  it("refuses a detached report when the investigation target was deleted before publication", async () => {
    const { party } = await household();
    const shop = await shopLead("synthetic-deleted-shop-order", "TEST-3003", {
      ledgerPartyId: party.id,
    });
    const started = await startInvestigation(
      party,
      startPurchaseInvestigationInput.parse({
        target: { entity: "shopOrder", id: shop.shortcode },
        intent: "find_receipt",
      }),
    );
    const id = runEntityId.parse(started.runId);
    const { dispatchEventId } = await runRow(id);
    await q()
      .update(shopOrder)
      .set({ deletedAt: new Date() })
      .where(eq(shopOrder.id, shop.id));

    await expect(publishDetachedReport(id, dispatchEventId!)).rejects.toThrow(
      "This investigation target is unavailable",
    );
    expect(
      await q().$count(runOperation, eq(runOperation.kind, "repair_report")),
    ).toBe(0);
  });

  it.each([
    ["deleted", "This investigation target is unavailable"],
    ["reassigned", "The linked Purchase changed"],
  ])(
    "refuses a linked report when its Shop order was %s before publication",
    async (change, message) => {
      const { party, vendor } = await household();
      const original = await insertWithShortcode(ctx.db, "purchase", {
        purchaserOverrideId: party.id,
        vendorId: vendor.id,
        orderId: "TEST-4004",
      });
      const shop = await shopLead("synthetic-linked-shop-order", "TEST-4004", {
        ledgerPartyId: party.id,
        linkedPurchaseId: original.id,
        vendorId: vendor.id,
      });
      const started = await startInvestigation(
        party,
        startPurchaseInvestigationInput.parse({
          target: { entity: "shopOrder", id: shop.shortcode },
          intent: "find_receipt",
        }),
      );
      const id = runEntityId.parse(started.runId);
      const startedRun = await runRow(id);
      expect(startedRun.input).toMatchObject({
        targetKind: "purchase",
        purchaseId: original.id,
        investigation: { target: { entity: "shopOrder", id: shop.shortcode } },
      });

      const shopRow = eq(shopOrder.id, shop.id);
      if (change === "deleted") {
        await q()
          .update(shopOrder)
          .set({ deletedAt: new Date() })
          .where(shopRow);
      } else {
        const replacement = await insertWithShortcode(ctx.db, "purchase", {
          purchaserOverrideId: party.id,
          vendorId: vendor.id,
          orderId: "TEST-5005",
        });
        await q()
          .update(shopOrder)
          .set({ linkedPurchaseId: replacement.id })
          .where(shopRow);
      }

      await expect
        .soft(publishDetachedReport(id, startedRun.dispatchEventId!))
        .rejects.toThrow(message);
      expect(
        await q().$count(
          browserRepairProposal,
          eq(browserRepairProposal.runId, id),
        ),
      ).toBe(0);
    },
  );
});
