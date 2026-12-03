import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { auditLog } from "~/server/db/schema";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { startImportRunFixture } from "~/server/domains/purchase-import/service/import-run.fixtures";
import {
  listRuns,
  resolvePurchaseImportTarget,
} from "~/server/domains/run/repo/run-target";

describe("purchase import run target resolution", () => {
  const ctx = withTestDb();

  it("resolves a Purchase shortcode to the mutation run target", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Import target test member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Import target vendor ${crypto.randomUUID()}`,
      website: "https://shop.example.test",
      browserDomains: ["shop.example.test"],
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    const run = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-20",
      displayLabel: "Imported target purchase",
    });
    await getDb(ctx.db)
      .insert(auditLog)
      .values({
        runId: run.id,
        entityKind: "purchase",
        entityId: purchase.id,
        action: "create",
        changes: { displayLabel: { from: null, to: null } },
        userId: ctx.actor.userId,
        channel: "mcp",
      });
    const untouchedVendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Untouched target vendor ${crypto.randomUUID()}`,
      website: "https://other.example.test",
      browserDomains: ["other.example.test"],
    });
    const untouchedAccount = await insertWithShortcode(
      ctx.db,
      "vendorAccount",
      {
        vendorId: untouchedVendor.id,
        ledgerPartyId: party.id,
      },
    );
    await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: untouchedAccount.id,
    });

    const targetId = await resolvePurchaseImportTarget(
      ctx.db,
      purchase.shortcode,
    );
    const [mutation] = await getDb(ctx.db)
      .select({ runId: auditLog.runId })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "purchase"),
          eq(auditLog.entityId, targetId!),
        ),
      );

    expect(targetId).toBe(purchase.id);
    expect(mutation?.runId).toBe(run.id);

    const runs = await listRuns(ctx.db, party.id, targetId!);
    expect(runs.map((row) => row.id)).toEqual([run.id]);
  });
});
