import { startPurchaseInvestigationInput } from "@cubby/schemas/browser-repair";
import { runEntityId, userId } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import type { GmailMessage } from "~/domains/purchase-import/server/repo/gmail/types";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { saveBrowserRepairProposal } from "~/domains/retailer-capture/server/operations/browser-repair";
import { readInvestigationTarget } from "~/domains/retailer-capture/server/repo/investigation-target";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { browserRepairProposal } from "~/server/db/browser-companion-schema";
import {
  purchase,
  run,
  runOperation,
  shipmentSourceCapture,
  shopOrder,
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
