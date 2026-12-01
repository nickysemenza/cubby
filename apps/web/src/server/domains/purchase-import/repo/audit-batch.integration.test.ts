import {
  parseEntityId,
  parseShortcodeFor,
  userId,
} from "@cubby/schemas/identifiers";
import { and, eq, inArray } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  auditLog,
  expense,
  run,
  runOperation,
  user,
  importSourceClaim,
  purchasePaymentEvidence,
} from "~/server/db/schema";
import { updateExpense } from "~/server/domains/expense/repo/crud";
import { updatePurchaseEventWhere } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { auditImportBatch } from "~/server/domains/purchase-import/operations/run-review";
import { resolveRunFinding } from "~/server/domains/purchase-import/repo/findings";
import { withAuditReceipts } from "~/server/generic/audit-log/repo/audit-receipts";
import { runFinding } from "~/server/testing/run-finding.fixtures";

import { importedPurchaseFixture } from "../service/import-run.fixtures";
import { loadPurchaseAuditBatch } from "./audit-batch";

describe("purchase audit restart recovery", () => {
  const ctx = withTestDb();
  const successorFor = async (
    f: Awaited<ReturnType<typeof importedPurchaseFixture>>,
  ) => {
    return await insertWithShortcode(ctx.db, "run", {
      purpose: "mail_import",
      trigger: "manual",
      status: "running",
      agentSessionId: "synthetic-audit-agent",
      predecessorRunId: f.parent.id,
      ledgerPartyId: f.party.id,
      actorUserId: ctx.actor.userId,
      actorName: f.party.name,
      actorEmail: "import@example.test",
      actorLedgerPartyShortcode: f.party.shortcode,
      actorLedgerPartyName: f.party.name,
      actorLedgerPartyKind: "member",
    });
  };

  it("scopes only an explicit missing Product effect to its Expense", async () => {
    const f = await importedPurchaseFixture(ctx.db, ctx.actor, {
      auditLogged: true,
    });
    const successor = await successorFor(f);
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      {
        productId: null,
        productQuantity: null,
        costType: "materials",
      },
      eq(expense.purchaseId, f.order.id),
    );
    const [row] = await loadPurchaseAuditBatch(ctx.db, successor.id);
    const item = row?.expenses[0];
    if (!item) throw new Error("Synthetic item missing");
    await auditImportBatch(
      ctx.db,
      {
        runId: successor.id,
        operationId: "synthetic-product-audit",
        offset: 0,
      },
      async () => ({
        findings: [
          {
            kind: "product_unresolved" as const,
            targetPurchaseId: f.order.id,
            summary: "The item has no Product.",
            probability: 0.9,
            proposedFix: null,
            missingProductExpenseId: parseEntityId("expense", item.id),
          },
          {
            kind: "product_unresolved" as const,
            targetPurchaseId: f.order.id,
            summary: "The package quantity needs review.",
            probability: 0.9,
            proposedFix: null,
            missingProductExpenseId: null,
          },
        ],
      }),
    );
    const findings = await getDb(ctx.db)
      .select()
      .from(runFinding)
      .where(eq(runFinding.runId, successor.id));
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entityKind: "expense",
          entityId: item.id,
          evidenceFingerprint: expect.stringMatching(
            /^audit:missing-product:/u,
          ),
        }),
        expect.objectContaining({
          entityKind: "purchase",
          entityId: f.order.id,
          summary: "The package quantity needs review.",
        }),
      ]),
    );
    await auditImportBatch(
      ctx.db,
      { runId: successor.id, operationId: "synthetic-raced-audit", offset: 0 },
      async () => {
        await updatePurchaseEventWhere(
          ctx.db,
          "expense",
          { productId: f.item.entityId },
          eq(expense.id, parseEntityId("expense", item.id)),
        );
        return {
          findings: [
            {
              kind: "product_unresolved" as const,
              targetPurchaseId: f.order.id,
              summary: "The item was linked while the audit ran.",
              probability: 0.9,
              proposedFix: null,
              missingProductExpenseId: parseEntityId("expense", item.id),
            },
          ],
        };
      },
    );
    const after = await getDb(ctx.db)
      .select()
      .from(runFinding)
      .where(eq(runFinding.runId, successor.id));
    expect(after).toHaveLength(findings.length);
  });

  it("reopens a missing Product question after unlinking the Product", async () => {
    const f = await importedPurchaseFixture(ctx.db, ctx.actor, {
      auditLogged: true,
    });
    const successor = await successorFor(f);
    const [item] = await getDb(ctx.db)
      .select()
      .from(expense)
      .where(eq(expense.purchaseId, f.order.id));
    if (!item) throw new Error("Synthetic item missing");
    const itemCode = parseShortcodeFor("expense", item.shortcode);
    await updateExpense(ctx.db, itemCode, { productId: null }, ctx.actor);
    const assess = async () => ({
      findings: [
        {
          kind: "product_unresolved" as const,
          targetPurchaseId: f.order.id,
          summary: "The item has no Product.",
          probability: 0.9,
          proposedFix: null,
          missingProductExpenseId: parseEntityId("expense", item.id),
        },
      ],
    });
    const audit = (operationId: string) =>
      auditImportBatch(
        ctx.db,
        {
          runId: successor.id,
          operationId,
          offset: 0,
        },
        assess,
      );
    await audit("first-audit");
    await updateExpense(ctx.db, itemCode, { productId: f.item.id }, ctx.actor);
    await updateExpense(ctx.db, itemCode, { productId: null }, ctx.actor);
    await audit("second-audit");
    await audit("replay-audit");
    const findings = await getDb(ctx.db)
      .select()
      .from(runFinding)
      .where(eq(runFinding.runId, successor.id));
    expect(findings).toHaveLength(2);
    const open = findings.filter((finding) => finding.status === "open");
    expect(open).toHaveLength(1);
    if (!open[0]) throw new Error("Reopened finding missing");
    await resolveRunFinding(
      ctx.db,
      { id: open[0].id, action: "dismiss" },
      ctx.actor,
    );
    await audit("dismissed-audit");
    const afterDismissal = await getDb(ctx.db)
      .select()
      .from(runFinding)
      .where(eq(runFinding.runId, successor.id));
    expect(afterDismissal).toHaveLength(2);
    expect(afterDismissal.every((finding) => finding.status !== "open")).toBe(
      true,
    );
    await updateExpense(ctx.db, itemCode, { productId: f.item.id }, ctx.actor);
    await updateExpense(ctx.db, itemCode, { productId: null }, ctx.actor);
    await audit("new-unlink-audit");
    const afterNewUnlink = await getDb(ctx.db)
      .select()
      .from(runFinding)
      .where(eq(runFinding.runId, successor.id));
    expect(afterNewUnlink).toHaveLength(3);
    expect(
      afterNewUnlink.filter((finding) => finding.status === "open"),
    ).toHaveLength(1);
  });

  it("includes unaudited predecessor purchases when the successor has no new writes", async () => {
    const f = await importedPurchaseFixture(ctx.db, ctx.actor, {
      auditLogged: true,
    });
    const successor = await successorFor(f);
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { productId: null, productQuantity: null, costType: "services" },
      eq(expense.purchaseId, f.order.id),
    );
    const [claim] = await getDb(ctx.db)
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: f.party.id,
        kind: "mail_message",
        externalKey: "synthetic-audit-payment",
        checksum: "a".repeat(64),
        firstRunId: f.parent.id,
        lastRunId: f.parent.id,
      })
      .returning();
    if (!claim) throw new Error("Synthetic payment source missing");
    await getDb(ctx.db).insert(purchasePaymentEvidence).values({
      purchaseId: f.order.id,
      sourceClaimId: claim.id,
      evidenceIndex: 0,
      amountMinor: 2401n,
    });
    const batch = await loadPurchaseAuditBatch(ctx.db, successor.id);
    expect(batch.map((row) => row.id)).toEqual([f.order.id]);
    expect(batch[0]?.paymentEvidence).toMatchObject([
      { amount: 24.01, tender: "unknown" },
    ]);
    expect(batch[0]?.expenses).toHaveLength(1);
    expect(batch[0]?.expenses[0]?.amount).toBe(24);
    expect(batch[0]?.expenses[0]).toMatchObject({
      product: null,
      costType: "services",
    });
  });

  it("keeps unique stable pages across repeated writes and a malformed retry cycle", async () => {
    const f = await importedPurchaseFixture(ctx.db, ctx.actor, {
      auditLogged: true,
    });
    const successor = await successorFor(f);
    const ids = [f.order.id];
    for (let index = 0; index < 26; index++) {
      const order = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: f.order.vendorId,
        orderId: `SYNTHETIC-RETRY-${index}`,
        date: "2026-09-01",
      });
      ids.push(order.id);
      await getDb(ctx.db).insert(auditLog).values({
        entityKind: "purchase",
        entityId: order.id,
        action: "create",
        channel: "mcp",
        userId: ctx.actor.userId,
        runId: f.parent.id,
      });
    }
    await getDb(ctx.db).insert(auditLog).values({
      entityKind: "purchase",
      entityId: f.order.id,
      action: "update",
      channel: "mcp",
      userId: ctx.actor.userId,
      runId: successor.id,
    });
    await getDb(ctx.db)
      .update(run)
      .set({ predecessorRunId: successor.id })
      .where(eq(run.id, f.parent.id));
    const first = await loadPurchaseAuditBatch(ctx.db, successor.id);
    const second = await loadPurchaseAuditBatch(ctx.db, successor.id, 25);
    expect(first).toHaveLength(25);
    expect(second).toHaveLength(2);
    expect([...first, ...second].map((row) => row.id)).toEqual(ids.sort());
    expect(await loadPurchaseAuditBatch(ctx.db, successor.id, 50)).toEqual([]);
  });

  it.each([
    "owner",
    "actor",
    "account",
    "vendor",
    "purpose",
    "audited",
    "deleted",
  ] as const)(
    "does not inherit predecessor writes across the %s boundary",
    async (boundary) => {
      const f = await importedPurchaseFixture(ctx.db, ctx.actor, {
        auditLogged: true,
      });
      const successor = await successorFor(f);
      const foreignOwner = await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Other audit owner",
        kind: "member",
      });
      const foreignVendor = await insertWithShortcode(ctx.db, "vendor", {
        name: "Other audit shop",
        website: null,
      });
      const account = await insertWithShortcode(ctx.db, "vendorAccount", {
        ledgerPartyId: f.party.id,
        vendorId: foreignVendor.id,
      });
      const foreignActor = userId.parse(crypto.randomUUID());
      await getDb(ctx.db)
        .insert(user)
        .values({
          id: foreignActor,
          name: "Other audit actor",
          email: `${foreignActor}@example.test`,
        });
      const patch: Partial<typeof run.$inferInsert> =
        boundary === "owner"
          ? { ledgerPartyId: foreignOwner.id }
          : boundary === "actor"
            ? { actorUserId: foreignActor }
            : boundary === "account"
              ? { vendorAccountId: account.id }
              : boundary === "vendor"
                ? { vendorId: foreignVendor.id }
                : boundary === "purpose"
                  ? { purpose: "product_enrichment" }
                  : boundary === "audited"
                    ? { auditedAt: new Date() }
                    : { deletedAt: new Date() };
      await getDb(ctx.db).update(run).set(patch).where(eq(run.id, f.parent.id));
      expect(await loadPurchaseAuditBatch(ctx.db, successor.id)).toEqual([]);
    },
  );

  it("retains inherited findings without granting a fix on predecessor records", async () => {
    const f = await importedPurchaseFixture(ctx.db, ctx.actor, {
      auditLogged: true,
    });
    const successor = await successorFor(f);
    const batch = await loadPurchaseAuditBatch(ctx.db, successor.id);
    const expenseId = batch[0]?.expenses[0]?.id;
    if (!expenseId) throw new Error("Synthetic inherited expense missing");
    const assess = async () => ({
      findings: [
        {
          kind: "wrong_product" as const,
          targetPurchaseId: f.order.id,
          summary: "Inherited line needs member investigation",
          probability: 0.5,
          proposedFix: {
            kind: "relink_product" as const,
            expenseId,
            productId: f.item.entityId,
          },
        },
      ],
    });
    await auditImportBatch(
      ctx.db,
      {
        runId: successor.id,
        operationId: "synthetic-audit",
        offset: 0,
      },
      assess,
    );
    const findings = await getDb(ctx.db)
      .select()
      .from(runFinding)
      .where(eq(runFinding.runId, successor.id));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      status: "open",
      proposedFix: null,
      summary: "Inherited line needs member investigation",
    });
  });
  it("audits a member import without a coordinator and keeps inherited expense fixes report-only", async () => {
    const f = await importedPurchaseFixture(ctx.db, ctx.actor, {
      auditLogged: true,
    });
    const successor = await successorFor(f);
    // Member-driven imports have a retained actor and owner, but no coordinator.
    await getDb(ctx.db)
      .update(run)
      .set({ purpose: "file_import", agentSessionId: null })
      .where(inArray(run.id, [f.parent.id, successor.id]));
    const writable = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: f.order.vendorId,
      orderId: "SYNTHETIC-SUCCESSOR",
      date: "2026-09-01",
    });
    const { auditIds } = await withAuditReceipts(() =>
      createPurchaseEventRecord(ctx.db, "expense", {
        purchaseId: writable.id,
        name: "Synthetic judged item",
        cost: 100n,
        date: "2026-09-01",
        lineKind: "principal",
        costType: "materials",
      }),
    );
    const itemReceipts = await getDb(ctx.db)
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(
        and(inArray(auditLog.id, auditIds), eq(auditLog.entityKind, "expense")),
      );
    expect(itemReceipts.length).toBeGreaterThan(0);
    await getDb(ctx.db)
      .insert(runOperation)
      .values({
        runId: successor.id,
        operationId: "synthetic-receipted-commit",
        kind: "commit_purchase_import",
        inputFingerprint: "synthetic-input",
        state: "completed",
        result: { auditIds: itemReceipts.map((row) => row.id) },
        completedAt: new Date(),
      });
    const batch = await loadPurchaseAuditBatch(ctx.db, successor.id);
    const expenseId = batch.find((row) => row.id === f.order.id)?.expenses[0]
      ?.id;
    if (!expenseId) throw new Error("Synthetic inherited expense missing");
    await auditImportBatch(
      ctx.db,
      {
        runId: successor.id,
        operationId: "synthetic-mismatched-audit",
        offset: 0,
      },
      async () => ({
        findings: [
          {
            kind: "wrong_product" as const,
            targetPurchaseId: writable.id,
            summary: "Mismatched inherited target",
            probability: 0.5,
            proposedFix: {
              kind: "relink_product" as const,
              expenseId,
              productId: f.item.entityId,
            },
          },
        ],
      }),
    );
    const findings = await getDb(ctx.db)
      .select()
      .from(runFinding)
      .where(eq(runFinding.runId, successor.id));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      entityKind: "purchase",
      entityId: writable.id,
      proposedFix: null,
    });
  });
});
