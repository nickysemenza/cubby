import {
  entityReportOut,
  type EntityReportOut,
  type ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { buildStoredRecord } from "@cubby/schemas/stored-record";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  purchaseForOrderAliases,
  retainOrderAliases,
} from "~/domains/purchase-money/server/repo/order-aliases";
import { deletePurchases } from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { entityExternalId, purchase } from "~/server/db/schema";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import { buildOperatorBaseline } from "~/server/generic/entity-report/repo/operator-baseline";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { createTestRequestContext } from "~/server/testing/request-context";

import { shopHandlers } from "../operations/shop.server";
import { mapShopOrder } from "../policy/order";
import { shopOrderFixture } from "../policy/order.fixtures";
import { shopOrderOperatorReport } from "./report-shop-order-operator";

// Synthetic only: invented members, vendors, orders and aliases.
describe("shopOrder.operator soft-deleted linked Purchase visibility", () => {
  const ctx = withTestDb();

  function identityRows(report: EntityReportOut): ReportRecordRow[] {
    const block = report.blocks.find(
      (candidate) =>
        candidate.kind === "records" && candidate.key === "operator:identity",
    );
    if (!block || block.kind !== "records") {
      throw new Error("The Shop operator report has no Order identity block");
    }
    return block.rows;
  }

  async function seedMemberAndVendor() {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic Shop operator member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Shop merchant",
    });
    return { member, vendor };
  }

  it("keeps the status token available to matching and out of member reads", async () => {
    const token = "synthetic-shop-status-token";
    const statusUrl = `https://shop.example/orders/${token}`;
    const { member, vendor } = await seedMemberAndVendor();
    const linked = await insertFieldsFixture(ctx.db, "purchase", {
      date: "2026-09-03",
      vendorId: vendor.id,
    });
    const { row, candidate } = await mapShopOrder({
      ...shopOrderFixture(),
      permalink_url: statusUrl,
    });
    expect(row.orderStatusToken).toBe(token);
    const aliases = candidate?.orderAliases ?? [];
    expect(aliases).toContainEqual({
      source: "shopify",
      kind: "order_status_token",
      value: token,
    });
    await retainOrderAliases(ctx.db, linked.id, aliases);
    await getDb(ctx.db)
      .update(entityExternalId)
      .set({ url: statusUrl })
      .where(
        and(
          eq(entityExternalId.entityId, linked.id),
          eq(entityExternalId.kind, "order_status_token"),
        ),
      );
    expect(
      await purchaseForOrderAliases(
        ctx.db,
        aliases.filter((alias) => alias.kind === "order_status_token"),
      ),
    ).toBe(linked.id);

    const order = await insertFieldsFixture(ctx.db, "shopOrder", {
      ledgerPartyId: member.id,
      vendorId: vendor.id,
      linkedPurchaseId: linked.id,
      shopOrderId: row.shopOrderId,
      source: row.source,
      displayName: row.displayName,
      orderStatusToken: row.orderStatusToken,
      // Existing stored payloads can still contain the original links.
      rawPayload: {
        permalink_url: statusUrl,
        nested: [{ href: `https://shop.example/path?sig=${token}&locale=en` }],
      },
    });
    const id = parseShortcodeFor("shopOrder", order.shortcode);
    const context = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const [{ item: record }, payload, baseline, inspector] = await Promise.all([
      executeEntityAs(context, "get", {
        entity: "shopOrder",
        id,
        missing: "error",
      }),
      shopHandlers.operations.orderPayload({
        data: { id },
        request: {
          principal: systemPrincipal(context),
          headers: new Headers(),
          signal: new AbortController().signal,
        },
      }),
      buildOperatorBaseline(ctx.db, "purchase", linked.shortcode),
      shopOrderOperatorReport(ctx.db, id),
    ]);
    expect("orderStatusToken" in (record ?? {})).toBe(false);
    const stored = buildStoredRecord("shopOrder", record ?? {});
    expect("orderStatusToken" in stored.fields).toBe(false);
    if (!payload.ok) throw new Error("Expected a Shop order payload");
    expect(payload.data.rawPayload).toEqual({
      nested: [{ href: "https://shop.example/path?locale=en" }],
    });
    const baselineAliases = baseline.blocks.flatMap((block) =>
      block.kind === "records" && block.title === "Identity and convergence"
        ? block.rows
        : [],
    );
    expect(baselineAliases).toContainEqual(
      expect.objectContaining({
        title: "shopify · order_status_token",
        trailing: "Recorded",
        lines: [{ text: "Recorded", tone: "muted" }],
      }),
    );
    expect(identityRows(inspector)).toContainEqual(
      expect.objectContaining({
        title: "shopify · order_status_token",
        trailing: "Recorded",
      }),
    );
    expect(
      JSON.stringify([record, payload, baseline, inspector, stored]),
    ).not.toContain(token);
  });

  it.each(["same", "changed", "email"] as const)(
    "reports a deleted link without disclosing purchase details (%s)",
    async (mode) => {
      const { member, vendor } = await seedMemberAndVendor();
      const linked = await insertFieldsFixture(ctx.db, "purchase", {
        date: "2026-09-03",
        vendorId: vendor.id,
        orderId: "SYNTHETIC-DELETED-ORDER-9001",
      });
      await retainOrderAliases(ctx.db, linked.id, [
        {
          source: "shopify",
          kind: "platform_order_id",
          value: "SYNTHETIC-DELETED-ALIAS-9001",
        },
      ]);
      const order = await insertFieldsFixture(ctx.db, "shopOrder", {
        ledgerPartyId: member.id,
        vendorId: mode === "email" ? null : vendor.id,
        linkedPurchaseId: linked.id,
        shopOrderId: "synthetic-shop-deleted",
        source: mode === "email" ? "email" : "shopify",
        displayName: "#SYN-100",
        financialChecksum: mode === "same" ? "a".repeat(64) : null,
        rawPayload: {},
      });

      if (mode === "email") {
        // Keep a stale alias live to test the report's own visibility check.
        await updatePurchaseEventWhere(
          ctx.db,
          "purchase",
          { deletedAt: new Date() },
          eq(purchase.id, linked.id),
        );
      } else {
        await deletePurchases(
          ctx.db,
          [parseShortcodeFor("purchase", linked.shortcode)],
          ctx.actor,
        );
      }
      const report = entityReportOut.parse(
        await shopOrderOperatorReport(ctx.db, order.shortcode),
      );
      expect(report.operator?.health).toBe("warning");
      expect(report.operator?.summary).toContain("Linked Purchase deleted");
      expect(report.operator?.summary).not.toMatch(
        /not booked|unresolved|ambiguous/iu,
      );
      const rows = identityRows(report);
      expect(rows).toContainEqual({
        entity: null,
        id: null,
        key: "purchase:deleted",
        title: "Linked Purchase",
        trailing: null,
        state: { kind: "warning", label: "Deleted" },
        lines: [
          {
            text: expect.stringContaining("keeps the link for review"),
            tone: "warning",
          },
        ],
      });
      expect(
        rows.some(
          (row) => row.entity === "purchase" || row.key === "purchase:none",
        ),
      ).toBe(false);
      const serialized = JSON.stringify(report);
      for (const value of [
        linked.shortcode,
        linked.id,
        "SYNTHETIC-DELETED-ORDER-9001",
        "SYNTHETIC-DELETED-ALIAS-9001",
      ])
        expect(serialized).not.toContain(value);
    },
  );

  it("keeps live linked Purchases healthy and still warns on genuinely unlinked Shopify orders", async () => {
    const { member, vendor } = await seedMemberAndVendor();
    const live = await insertFieldsFixture(ctx.db, "purchase", {
      date: "2026-09-05",
      vendorId: vendor.id,
      orderId: "SYNTHETIC-LIVE-ORDER-1001",
    });
    await retainOrderAliases(ctx.db, live.id, [
      {
        source: "shopify",
        kind: "platform_order_id",
        value: "SYNTHETIC-LIVE-ALIAS-1001",
      },
    ]);
    const [liveOrder, unlinkedOrder] = await Promise.all([
      insertFieldsFixture(ctx.db, "shopOrder", {
        ledgerPartyId: member.id,
        vendorId: vendor.id,
        linkedPurchaseId: live.id,
        shopOrderId: "synthetic-shop-live",
        source: "shopify",
        displayName: "#SYN-LIVE",
        financialChecksum: "b".repeat(64),
        rawPayload: {},
      }),
      insertFieldsFixture(ctx.db, "shopOrder", {
        ledgerPartyId: member.id,
        vendorId: vendor.id,
        linkedPurchaseId: null,
        shopOrderId: "synthetic-shop-unbooked",
        source: "shopify",
        displayName: "#SYN-UNBOOKED",
        financialChecksum: "c".repeat(64),
        rawPayload: {},
      }),
    ]);

    const liveReport = entityReportOut.parse(
      await shopOrderOperatorReport(ctx.db, liveOrder.shortcode),
    );
    expect(liveReport.operator?.health).toBe("ok");
    expect(identityRows(liveReport)).toContainEqual(
      expect.objectContaining({
        entity: "purchase",
        id: live.shortcode,
        title: "Order SYNTHETIC-LIVE-ORDER-1001",
      }),
    );
    expect(identityRows(liveReport)).toContainEqual(
      expect.objectContaining({
        title: "shopify · platform_order_id",
        trailing: "SYNTHETIC-LIVE-ALIAS-1001",
      }),
    );

    const unlinkedReport = entityReportOut.parse(
      await shopOrderOperatorReport(ctx.db, unlinkedOrder.shortcode),
    );
    expect(unlinkedReport.operator?.health).toBe("warning");
    expect(unlinkedReport.operator?.summary).toContain(
      "Shopify order not booked yet",
    );
    expect(identityRows(unlinkedReport)).toContainEqual(
      expect.objectContaining({
        entity: null,
        id: null,
        key: "purchase:none",
        title: "No linked Purchase",
        state: { kind: "warning", label: "Unlinked" },
        lines: [{ text: "Shopify order not booked yet", tone: "warning" }],
      }),
    );
  });
});
