import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  storedImportFix,
  importSourceKind,
  type ExtractedOrderCandidate,
} from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, or, inArray, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import {
  insertPurchaseEventRows,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { loadExpenseAllocations } from "~/domains/household-contribution/server/repo/allocation";
import { acceptedOrders } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import {
  auditLog,
  email,
  expense,
  expenseAttribution,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  importSourceClaim,
  importSourceOrder,
  importSourceProduct,
  inventoryEntry,
  purchase,
  purchasePaymentEvidence,
  sourceOrderObservation,
} from "~/server/db/schema";
import {
  decision,
  decisionCurrentState,
} from "~/server/db/tables/field-provenance";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { encodeAuditCursor } from "~/server/generic/audit-log/repo/audit-log";
import { executeProblem } from "~/server/generic/problems/service/problem-execution.service";
import { createMcpServer } from "~/server/mcp/server";
import {
  callMcpTool,
  kernelRequestContext,
} from "~/server/testing/mcp-test-utils";
import {
  createProductIdentityFixture,
  makeProductInput,
  dollarExpenseColumns,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";
import { seedRunFinding } from "~/server/testing/run-finding.fixtures";
import {
  patchRunFindingData,
  runFinding,
} from "~/server/testing/run-finding.fixtures";

import {
  memberImport,
  retainedMailFixture,
} from "../operations/order-import.fixtures";
import { startImportRunFixture } from "../service/import-run.fixtures";
import { reviewImportEvidence } from "./findings";
import { prepareSourceOrderReconciliation } from "./reconciliation";
import {
  recordSourceOrderObservation,
  reconciliationFingerprint,
} from "./reconciliation-observations";

// The prepare/commit seam and real PostgreSQL readback guard the accepted
// source, spend ledger and settlement together; no mocked writer can prove it.
describe("accepted source financial reconciliation", () => {
  const ctx = withTestDb();
  afterEach(() => vi.restoreAllMocks());
  const candidate: ExtractedOrderCandidate = {
    orderId: "SYNTHETIC-RECONCILE-1",
    orderedAt: "2026-09-01T18:00:00Z",
    merchant: "Synthetic workshop",
    currency: "USD",
    printedGrandTotal: 40,
    lines: [{ title: "Workshop admission", amount: 40, lineKind: "principal" }],
    payments: [{ amount: 40, chargedAt: "2026-09-02T12:00:00Z" }],
    allShipmentsDelivered: false,
  };

  // A free reward must reduce spend once, remain a discount on replay, and
  // never become a synthetic payment or alter the receipt's stated total.
  it("imports and replays a receipt reward as one signed discount", async () => {
    await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic reward member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic rewards shop",
    });
    const rewardReceipt: ExtractedOrderCandidate = {
      ...candidate,
      orderId: "SYNTHETIC-FREE-REWARD",
      printedGrandTotal: 196.57,
      lines: [
        { title: "Synthetic goods", amount: 201.57, lineKind: "principal" },
        { title: "Free receipt reward", amount: -5, lineKind: "discount" },
      ],
      payments: [{ amount: 196.57, chargedAt: "2026-09-02T12:00:00Z" }],
    };
    const submit = () =>
      memberImport(ctx.db, ctx.actor, {
        key: "synthetic-free-reward",
        orders: [
          {
            stableOrderId: "synthetic-free-reward",
            vendorId: vendor.shortcode,
            source: {
              kind: "receipt_photo",
              externalKey: "synthetic:free-reward",
              checksum: "b".repeat(64),
            },
            extraction: { status: "ready", candidate: rewardReceipt },
          },
        ],
      });
    await submit();
    await submit();
    const database = getDb(ctx.db);
    const [recorded] = await database
      .select()
      .from(purchase)
      .where(eq(purchase.orderId, rewardReceipt.orderId!))
      .limit(1);
    if (!recorded) throw new Error("Synthetic reward Purchase missing");
    expect(recorded.statedTotal).toBe(19657n);
    const lines = await database
      .select(dollarExpenseColumns())
      .from(expense)
      .where(eq(expense.purchaseId, recorded.id));
    expect(lines).toHaveLength(2);
    expect(lines.find((line) => line.lineKind === "discount")).toMatchObject({
      cost: -5,
      name: "Free receipt reward",
    });
    expect(
      lines.reduce(
        (total, line) => total + Math.round((line.cost ?? 0) * 100),
        0,
      ),
    ).toBe(19657);
    const payments = await database
      .select()
      .from(purchasePaymentEvidence)
      .where(
        or(
          eq(purchasePaymentEvidence.purchaseId, recorded.id),
          inArray(
            purchasePaymentEvidence.orderObservationId,
            database
              .select({ id: acceptedOrders.id })
              .from(acceptedOrders)
              .where(eq(acceptedOrders.purchaseId, recorded.id)),
          ),
        ),
      );
    expect(payments).toHaveLength(1);
    expect(payments[0]?.amountMinor).toBe(19657n);
  });

  async function world(
    firstKind:
      | "vendor_export"
      | "receipt_photo"
      | "mail_message" = "vendor_export",
  ) {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic reconciliation member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    // Its order mail comes from its own website domain (seller-bound).
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic reconciliation vendor",
      website: "https://workshop.example",
    });
    const card = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic reconciliation account",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });
    await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(40),
      postedDate: "2026-09-02",
      merchant: "SYNTHETIC WORKSHOP",
    });
    const submit = async (
      key: string,
      checksum: string,
      proposed = candidate,
      source: {
        kind: "vendor_export" | "receipt_photo" | "mail_message";
        externalKey: string;
      } = { kind: "vendor_export", externalKey: "synthetic:workshop:order" },
    ) => {
      if (source.kind === "mail_message") {
        const mail = await retainedMailFixture(ctx.db, {
          ledgerPartyId: party.id,
          mailboxId: "synthetic-reconciliation-mailbox",
          messageId: key,
          checksum: checksum,
          sender: "orders@workshop.example",
          subject: "Synthetic order receipt",
          receivedAt: new Date("2026-09-02T12:00:00Z"),
          content: {
            snippet: null,
            bodyText: "Synthetic workshop admission",
            bodyHtml: null,
          },
        });
        if (!mail) throw new Error("Synthetic retained Email missing");
        source = {
          kind: "mail_message",
          externalKey: `gmail:${mail.mailboxId}:${mail.messageId}`,
        };
      }
      return memberImport(ctx.db, ctx.actor, {
        key,
        orders: [
          {
            stableOrderId: key,
            vendorId: vendor.shortcode,
            source: {
              ...source,
              checksum,
            },
            extraction: { status: "ready", candidate: proposed },
          },
        ],
      });
    };
    await submit("accepted", "a".repeat(64), candidate, {
      kind: firstKind,
      externalKey: "synthetic:workshop:order",
    });
    const database = getDb(ctx.db);
    const [accepted] = await database
      .select()
      .from(purchase)
      .where(eq(purchase.orderId, candidate.orderId!))
      .limit(1);
    if (!accepted) throw new Error("Synthetic accepted Purchase missing");
    const state = async () => ({
      purchase: (
        await database
          .select()
          .from(purchase)
          .where(eq(purchase.id, accepted.id))
          .limit(1)
      )[0],
      source: await database.select().from(importSourceClaim),
      orders: await database.select().from(importSourceOrder),
      payments: await database.select().from(purchasePaymentEvidence),
      allocations: await database.select().from(financialTransactionAllocation),
      expenses: await database
        .select(dollarExpenseColumns())
        .from(expense)
        .where(eq(expense.purchaseId, accepted.id)),
    });
    const initial = await state();
    expect(initial.payments).toHaveLength(1);
    expect(initial.allocations).toHaveLength(1);
    expect(initial.expenses.map((row) => row.cost)).toEqual([40]);
    return { submit, state, initial, accepted, database };
  }

  /** Stored predecessor work is seeded explicitly; its review still uses the real command and money guards. */
  async function retainedReviewWorld() {
    const w = await world();
    const [original] = await w.database.select().from(sourceOrderObservation);
    if (!original?.ledgerPartyId || !original.runId)
      throw new Error("Synthetic retained source owner is missing");
    const [claim] = await w.database
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: original.ledgerPartyId,
        kind: original.sourceKind,
        externalKey: original.sourceExternalKey,
        checksum: original.checksum,
        firstRunId: original.runId,
        lastRunId: original.runId,
      })
      .returning();
    if (!claim) throw new Error("Synthetic retained source claim is missing");
    await w.database
      .update(sourceOrderObservation)
      .set({ sourceClaimId: claim.id, purchaseId: w.accepted.id })
      .where(eq(sourceOrderObservation.id, original.id));
    const [association] = await w.database
      .insert(importSourceOrder)
      .values({
        sourceClaimId: claim.id,
        orderKey: original.orderKey,
        purchaseId: w.accepted.id,
        checksum: original.checksum,
        outputFingerprint: "2".repeat(64),
        acceptedObservationId: original.id,
        originalOrder: {
          checksum: original.checksum,
          extraction: original.extraction,
        },
      })
      .returning();
    if (!association || !w.initial.expenses[0])
      throw new Error("Synthetic retained order is missing");
    await w.database.insert(importSourceProduct).values({
      sourceOrderId: association.id,
      lineIndex: 0,
      expenseId: w.initial.expenses[0].id,
      productId: w.initial.expenses[0].productId,
    });
    await w.database
      .update(purchasePaymentEvidence)
      .set({
        sourceClaimId: claim.id,
        purchaseId: w.accepted.id,
        orderObservationId: null,
      })
      .where(eq(purchasePaymentEvidence.orderObservationId, original.id));
    const sourceRunId = original.runId;
    type SourceIdentity = {
      kind: "vendor_export" | "receipt_photo" | "mail_message";
      externalKey: string;
    };
    const capture = async (
      checksum: string,
      proposed: ExtractedOrderCandidate,
      identity?: SourceIdentity,
    ) => {
      const source = {
        ...(identity ?? {
          kind: importSourceKind.parse(original.sourceKind),
          externalKey: original.sourceExternalKey,
        }),
        checksum,
      };
      let [owner] = await w.database
        .select()
        .from(importSourceClaim)
        .where(
          and(
            eq(importSourceClaim.ledgerPartyId, claim.ledgerPartyId),
            eq(importSourceClaim.kind, source.kind),
            eq(importSourceClaim.externalKey, source.externalKey),
          ),
        );
      if (!owner)
        [owner] = await w.database
          .insert(importSourceClaim)
          .values({
            ledgerPartyId: claim.ledgerPartyId,
            kind: source.kind,
            externalKey: source.externalKey,
            checksum,
            firstRunId: sourceRunId,
            lastRunId: sourceRunId,
          })
          .returning();
      if (!owner)
        throw new Error("Synthetic captured source ownership is missing");
      const observation = await withTransaction(ctx.db, (tx) =>
        recordSourceOrderObservation(
          tx,
          {
            sourceClaimId: owner.id,
            orderKey: association.orderKey,
            purchaseId: w.accepted.id,
          },
          {
            vendorId: original.vendorId,
            runId: sourceRunId,
            source,
            extraction: { status: "ready", candidate: proposed },
            primaryDocumentImageId: null,
            screenshotImageId: null,
          },
        ),
      );
      return { source, owner, observation };
    };
    const propose = async (
      key: string,
      checksum: string,
      proposed: ExtractedOrderCandidate,
      identity?: SourceIdentity,
    ) => {
      const { source, owner, observation } = await capture(
        checksum,
        proposed,
        identity,
      );
      const [acceptedSource] = await w.database
        .select()
        .from(importSourceOrder)
        .where(
          and(
            eq(importSourceOrder.sourceClaimId, owner.id),
            eq(importSourceOrder.orderKey, association.orderKey),
          ),
        );
      return seedRunFinding(ctx.db, {
        runId: sourceRunId,
        ledgerPartyId: claim.ledgerPartyId,
        entityKind: "purchase",
        entityId: w.accepted.id,
        kind: "source_financial_changed",
        summary: `Synthetic retained review ${key}`,
        evidenceFingerprint: await reconciliationFingerprint({
          source,
          orderKey: association.orderKey,
          observationId: observation.id,
          purchaseId: w.accepted.id,
        }),
        proposedFix: {
          kind: "reconcile_source_order",
          purchaseId: w.accepted.id,
          source,
          orderKey: association.orderKey,
          acceptedChecksum: acceptedSource?.checksum ?? null,
          proposedExtraction: observation.extraction,
          observationId: observation.id,
          reviewedFingerprint: "0".repeat(64),
        },
      });
    };
    const acceptSibling = async (
      checksum: string,
      proposed: ExtractedOrderCandidate,
      identity: SourceIdentity,
    ) => {
      const { source, owner, observation } = await capture(
        checksum,
        proposed,
        identity,
      );
      const [sibling] = await w.database
        .insert(importSourceOrder)
        .values({
          sourceClaimId: owner.id,
          orderKey: association.orderKey,
          purchaseId: w.accepted.id,
          checksum,
          outputFingerprint: "3".repeat(64),
          acceptedObservationId: observation.id,
          originalOrder: {
            checksum: source.checksum,
            extraction: observation.extraction,
          },
        })
        .returning();
      if (!sibling)
        throw new Error("Synthetic retained sibling source is missing");
      return sibling;
    };
    return { ...w, initial: await w.state(), propose, acceptSibling };
  }

  it.each([false, true])(
    "preserves only proven receipt correspondences on replacement (item changed: %s)",
    async (itemChanged) => {
      const w = await retainedReviewWorld();
      await w.acceptSibling("c".repeat(64), candidate, {
        kind: "receipt_photo",
        externalKey: "synthetic:sibling-receipt",
      });
      const sibling = (await w.database.select().from(importSourceOrder)).find(
        (row) => row.id !== w.initial.orders[0]!.id,
      );
      if (!sibling) throw new Error("Synthetic sibling receipt missing");
      const item = w.initial.expenses[0]!;
      await w.database
        .insert(importSourceProduct)
        .values({
          sourceOrderId: sibling.id,
          lineIndex: 0,
          expenseId: item.id,
          productId: null,
        })
        .onConflictDoUpdate({
          target: [
            importSourceProduct.sourceOrderId,
            importSourceProduct.lineIndex,
          ],
          set: { expenseId: item.id },
        });
      const originals = Object.fromEntries(
        (await w.database.select().from(importSourceOrder)).map((row) => [
          row.id,
          row.originalOrder,
        ]),
      );
      await w.propose("review-replacement", "d".repeat(64), {
        ...candidate,
        orderedAt: "2026-09-02T18:00:00Z",
        lines: itemChanged
          ? [{ ...candidate.lines[0]!, title: "Synthetic replacement item" }]
          : candidate.lines,
      });
      const finding = (await w.database.select().from(runFinding)).find(
        (row) =>
          storedImportFix.parse(row.proposedFix)?.kind ===
          "reconcile_source_order",
      );
      if (!finding) throw new Error("Synthetic replacement review missing");
      const review = await prepareSourceOrderReconciliation(
        ctx.db,
        {
          id: finding.id,
          resolution: {
            kind: "replace_lines",
            expenseIds: [parseShortcodeFor("expense", item.shortcode)],
            lines: [
              {
                lineIndex: 0,
                expenseId: parseShortcodeFor("expense", item.shortcode),
                productId: null,
              },
            ],
          },
        },
        ctx.actor,
      );
      await reviewImportEvidence(
        ctx.db,
        {
          id: finding.id,
          action: "apply",
          reviewedFingerprint: review.reviewedFingerprint,
        },
        ctx.actor,
      );
      const bindings = await w.database.select().from(importSourceProduct);
      expect(bindings).toHaveLength(2);
      expect(bindings.map((row) => row.expenseId)).toEqual([
        itemChanged ? null : item.id,
        itemChanged ? null : item.id,
      ]);
      const after = await w.state();
      expect(after.expenses).toHaveLength(1);
      expect(after.expenses[0]).toMatchObject({ id: item.id, cost: 40 });
      expect(
        Object.fromEntries(
          after.orders.map((row) => [row.id, row.originalOrder]),
        ),
      ).toEqual(originals);
    },
  );

  it("previews the project cleared when a retained Expense becomes a fee", async () => {
    const w = await retainedReviewWorld();
    const item = w.initial.expenses[0]!;
    const project = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic reconciliation project",
    });
    await expect(
      w.database
        .update(expense)
        .set({ lineKind: "unclassified", projectId: project.id })
        .where(eq(expense.id, item.id)),
    ).rejects.toMatchObject({
      cause: { constraint: "Expense_classification_lineKind_projectId_check" },
    });
    await w.database
      .update(expense)
      .set({ projectId: project.id })
      .where(eq(expense.id, item.id));
    const finding = await w.propose("synthetic-fee", "d".repeat(64), {
      ...candidate,
      lines: [{ ...candidate.lines[0]!, lineKind: "fee" }],
    });
    const expenseId = parseShortcodeFor("expense", item.shortcode);
    const review = await prepareSourceOrderReconciliation(
      ctx.db,
      {
        id: finding.id,
        resolution: {
          kind: "replace_lines",
          expenseIds: [expenseId],
          lines: [{ lineIndex: 0, expenseId, productId: null }],
        },
      },
      ctx.actor,
    );
    const [before] = await w.database
      .select()
      .from(expense)
      .where(eq(expense.id, item.id));
    expect(before).toMatchObject({ projectId: project.id });
    expect(review.classificationChanges).toContain(
      `${expenseId} will lose its recorded Project.`,
    );
    await reviewImportEvidence(
      ctx.db,
      {
        id: finding.id,
        action: "apply",
        reviewedFingerprint: review.reviewedFingerprint,
      },
      ctx.actor,
    );
    const [after] = await w.database
      .select()
      .from(expense)
      .where(eq(expense.id, item.id));
    expect(after).toMatchObject({
      projectId: null,
      lineKind: "fee",
      cost: before?.cost,
    });
  });

  it("commits an explicitly reviewed cost correction once and retains the first extraction", async () => {
    const { submit, state, accepted, database } = await world();
    const [original] = await database
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.checksum, "a".repeat(64)));
    if (!original?.ledgerPartyId || !original.runId)
      throw new Error("Synthetic retained source owner missing");
    // Seed the actual retained predecessor shape: an accepted association and
    // an unfinished source review, not a second current import path.
    const [claim] = await database
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: original.ledgerPartyId,
        kind: original.sourceKind,
        externalKey: original.sourceExternalKey,
        checksum: original.checksum,
        firstRunId: original.runId,
        lastRunId: original.runId,
      })
      .returning();
    if (!claim) throw new Error("Synthetic retained source claim missing");
    await database
      .update(sourceOrderObservation)
      .set({
        sourceClaimId: claim.id,
        purchaseId: accepted.id,
        contentFingerprint: "1".repeat(64),
      })
      .where(eq(sourceOrderObservation.id, original.id));
    const [association] = await database
      .insert(importSourceOrder)
      .values({
        sourceClaimId: claim.id,
        orderKey: original.orderKey,
        purchaseId: accepted.id,
        checksum: original.checksum,
        outputFingerprint: "2".repeat(64),
        acceptedObservationId: original.id,
        originalOrder: {
          checksum: original.checksum,
          extraction: original.extraction,
        },
      })
      .returning();
    if (!association) throw new Error("Synthetic retained association missing");
    const before = await state();
    await database.insert(importSourceProduct).values({
      sourceOrderId: association.id,
      lineIndex: 0,
      expenseId: before.expenses[0]!.id,
      productId: null,
    });
    await database
      .update(purchasePaymentEvidence)
      .set({ sourceClaimId: claim.id, purchaseId: accepted.id })
      .where(eq(purchasePaymentEvidence.orderObservationId, original.id));
    const initial = await state();
    await submit("corrected-cost", "d".repeat(64), {
      ...candidate,
      printedGrandTotal: 45,
      // A source-stated cost type replaces the reviewed line's old one.
      lines: [{ ...candidate.lines[0]!, amount: 45, costType: "services" }],
      // The original settlement stays valid until separately corrected.
      payments: candidate.payments,
    });
    const [proposal] = await database
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.checksum, "d".repeat(64)));
    if (!proposal)
      throw new Error("Synthetic retained proposed extraction missing");
    await database
      .update(sourceOrderObservation)
      .set({
        sourceClaimId: claim.id,
        purchaseId: accepted.id,
        contentFingerprint: "3".repeat(64),
      })
      .where(eq(sourceOrderObservation.id, proposal.id));
    const finding = await seedRunFinding(ctx.db, {
      runId: proposal.runId,
      ledgerPartyId: original.ledgerPartyId,
      entityKind: "purchase",
      entityId: accepted.id,
      kind: "source_financial_changed",
      summary: "Synthetic retained cost correction",
      evidenceFingerprint: "4".repeat(64),
      proposedFix: {
        kind: "reconcile_source_order",
        purchaseId: accepted.id,
        source: {
          kind: proposal.sourceKind,
          externalKey: proposal.sourceExternalKey,
          checksum: proposal.checksum,
        },
        orderKey: proposal.orderKey,
        acceptedChecksum: original.checksum,
        proposedExtraction: proposal.extraction,
        reviewedFingerprint: "0".repeat(64),
        observationId: proposal.id,
      },
    });
    const pendingFacts = await database.select().from(sourceOrderObservation);
    const pending = await state();
    expect(pending.expenses).toEqual(initial.expenses);
    expect(pending.allocations).toEqual(initial.allocations);
    expect(pending.payments).toEqual(expect.arrayContaining(initial.payments));
    const preview = await prepareSourceOrderReconciliation(
      ctx.db,
      {
        id: finding.id,
        resolution: {
          kind: "replace_lines",
          expenseIds: initial.expenses.map((row) =>
            parseShortcodeFor("expense", row.shortcode),
          ),
          lines: [
            {
              lineIndex: 0,
              expenseId: parseShortcodeFor(
                "expense",
                initial.expenses[0]!.shortcode,
              ),
              productId: null,
            },
          ],
          attributionTargets: [
            { role: "beneficiary", partyId: null, amount: 45 },
            { role: "funder", partyId: null, amount: 45 },
          ],
        },
      },
      ctx.actor,
    );
    expect(preview).toMatchObject({
      spend: { before: 40, after: 45, delta: 5 },
    });
    expect(await state()).toEqual(pending);
    const input = {
      id: finding.id,
      action: "apply" as const,
      reviewedFingerprint: preview.reviewedFingerprint,
    };
    await expect(
      reviewImportEvidence(
        ctx.db,
        { ...input, reviewedFingerprint: "f".repeat(64) },
        ctx.actor,
      ),
    ).rejects.toThrow("Review the replacement again");
    expect(await state()).toEqual(pending);
    expect(await reviewImportEvidence(ctx.db, input, ctx.actor)).toMatchObject({
      status: "applied",
    });
    const after = await state();
    expect(after.expenses.map((row) => row.cost)).toEqual([45]);
    expect(after.expenses[0]!.id).toBe(initial.expenses[0]!.id);
    const [corrected] = await database
      .select({ costType: expense.costType })
      .from(expense)
      .where(eq(expense.id, initial.expenses[0]!.id));
    expect(corrected?.costType).toBe("services");
    expect(after.orders[0]!.originalOrder).toEqual(
      initial.orders[0]!.originalOrder,
    );
    expect(after.orders).toEqual(
      initial.orders.map((order) => ({
        ...order,
        checksum: "d".repeat(64),
        acceptedObservationId: after.orders[0]!.acceptedObservationId,
        updatedAt: after.orders[0]!.updatedAt,
        outputFingerprint: after.orders[0]!.outputFingerprint,
      })),
    );
    expect(after.orders[0]!.outputFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(after.orders[0]!.outputFingerprint).not.toBe(
      initial.orders[0]!.outputFingerprint,
    );
    expect(after.orders[0]!.acceptedObservationId).not.toBe(
      initial.orders[0]!.acceptedObservationId,
    );
    expect(after.orders[0]!.updatedAt.getTime()).toBeGreaterThanOrEqual(
      initial.orders[0]!.updatedAt.getTime(),
    );
    expect(after.payments).toEqual(expect.arrayContaining(initial.payments));
    const retained = await database
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, original.id));
    expect(retained[0]?.extraction).toEqual(original.extraction);
    expect(after.allocations).toEqual(initial.allocations);
    // Expiry prevents a new application, not replay of an applied receipt.
    await patchRunFindingData(ctx.db, finding.id, {
      expiresAt: new Date("2000-01-01T00:00:00.000Z"),
    });
    expect(await reviewImportEvidence(ctx.db, input, ctx.actor)).toMatchObject({
      status: "applied",
    });
    expect(await state()).toEqual(after);
    const observations = await database.select().from(sourceOrderObservation);
    // Acceptance reuses the reviewed capture; choices belong to Decisions.
    expect(observations).toEqual(pendingFacts);
    expect(
      observations.find((row) => row.checksum === "a".repeat(64))!.extraction
        .candidate!.printedGrandTotal,
    ).toBe(40);
    expect(after.orders[0]!.acceptedObservationId).toBe(proposal.id);
    expect(
      await database
        .select({ purchaseId: acceptedOrders.purchaseId })
        .from(acceptedOrders)
        .where(eq(acceptedOrders.id, proposal.id)),
    ).toEqual([{ purchaseId: accepted.id }]);
    expect(proposal.extraction.candidate?.printedGrandTotal).toBe(45);
  });

  it("rejects a reviewed correction after a human changes its ledger", async () => {
    const { propose, state, initial, accepted, database } =
      await retainedReviewWorld();
    await propose("stale-cost", "e".repeat(64), {
      ...candidate,
      lines: [{ ...candidate.lines[0]!, title: "Corrected admission" }],
    });
    const [finding] = await database
      .select()
      .from(runFinding)
      .where(eq(runFinding.entityId, accepted.id));
    const preview = await prepareSourceOrderReconciliation(
      ctx.db,
      {
        id: finding!.id,
        resolution: {
          kind: "replace_lines",
          expenseIds: [
            parseShortcodeFor("expense", initial.expenses[0]!.shortcode),
          ],
          lines: [
            {
              lineIndex: 0,
              expenseId: parseShortcodeFor(
                "expense",
                initial.expenses[0]!.shortcode,
              ),
              productId: null,
            },
          ],
        },
      },
      ctx.actor,
    );
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { cost: 4200n },
      eq(expense.id, initial.expenses[0]!.id),
    );
    const changed = await state();
    await expect(
      reviewImportEvidence(
        ctx.db,
        {
          id: finding!.id,
          action: "apply",
          reviewedFingerprint: preview.reviewedFingerprint,
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/changed|stale/u);
    expect(await state()).toEqual(changed);
  });

  it("refuses accepted payment changes that disagree with a statement allocation", async () => {
    const { propose, state, initial, accepted, database } =
      await retainedReviewWorld();
    await propose("payment-conflict", "f".repeat(64), {
      ...candidate,
      payments: [{ amount: 45, chargedAt: "2026-09-02T12:00:00Z" }],
    });
    const [finding] = await database
      .select()
      .from(runFinding)
      .where(eq(runFinding.entityId, accepted.id));
    await expect(
      prepareSourceOrderReconciliation(
        ctx.db,
        {
          id: finding!.id,
          resolution: {
            kind: "attach_only",
            lines: [
              {
                lineIndex: 0,
                expenseId: parseShortcodeFor(
                  "expense",
                  initial.expenses[0]!.shortcode,
                ),
                productId: null,
              },
            ],
          },
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/allocation/u);
    expect(await state()).toEqual(initial);
  });

  it("keeps recorded spending for changed extraction from the same immutable source bytes", async () => {
    const { submit, state, initial, database } = await retainedReviewWorld();
    const result = await submit("same-bytes-correction", "a".repeat(64), {
      ...candidate,
      lines: [{ ...candidate.lines[0]!, title: "Reviewed admission identity" }],
    });
    expect(result.committed.items[0]).toMatchObject({
      outcome: "conflict",
      findingCount: 1,
    });
    expect(await state()).toEqual(initial);
    const [finding] = await database.select().from(runFinding);
    expect(finding).toMatchObject({
      status: "open",
      resolvedByUserId: null,
    });
    const observations = await database.select().from(sourceOrderObservation);
    expect(observations).toHaveLength(2);
    expect(new Set(observations.map((row) => row.checksum)).size).toBe(1);
    expect(
      new Set(observations.map((row) => row.contentFingerprint)).size,
    ).toBe(2);
  });

  it.each([
    {
      change: "card number",
      payment: { ...candidate.payments[0]!, cardLastFour: "2222" },
    },
    {
      change: "stored-value tender",
      payment: { ...candidate.payments[0]!, tender: "stored_value" as const },
    },
  ])(
    "refuses a changed $change even when payment and allocation amounts agree",
    async ({ payment }) => {
      const { propose, state, accepted, database } =
        await retainedReviewWorld();
      await database
        .update(financialAccount)
        .set({
          cardNumbers: [
            {
              last4: "1111",
              kind: "primary",
              note: null,
              validFrom: null,
              validTo: null,
            },
          ],
        })
        .where(eq(financialAccount.name, "Synthetic reconciliation account"));
      const before = await state();
      await propose("wrong-card-correction", "7".repeat(64), {
        ...candidate,
        payments: [payment],
      });
      const [finding] = await database
        .select()
        .from(runFinding)
        .where(eq(runFinding.entityId, accepted.id));
      await expect(
        prepareSourceOrderReconciliation(
          ctx.db,
          {
            id: finding!.id,
            resolution: {
              kind: "attach_only",
              lines: [
                {
                  lineIndex: 0,
                  expenseId: parseShortcodeFor(
                    "expense",
                    before.expenses[0]!.shortcode,
                  ),
                  productId: null,
                },
              ],
            },
          },
          ctx.actor,
        ),
      ).rejects.toThrow(/allocation/u);
      expect(await state()).toEqual(before);
    },
  );

  it("preserves exact beneficiary and funder cents when splitting an accepted allocation aggregate", async () => {
    const { propose, state, initial, accepted, database } =
      await retainedReviewWorld();
    const parties = await Promise.all(
      ["Synthetic beneficiary A", "Synthetic beneficiary B"].map((name) =>
        insertWithShortcode(ctx.db, "ledgerParty", { name, kind: "member" }),
      ),
    );
    const original = initial.expenses[0]!;
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { lineBasis: "allocation" },
      eq(expense.id, original.id),
    );
    await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
      {
        expenseId: original.id,
        role: "beneficiary",
        ledgerPartyId: parties[0]!.id,
        weight: 1333,
      },
      {
        expenseId: original.id,
        role: "beneficiary",
        ledgerPartyId: parties[1]!.id,
        weight: 2667,
      },
      {
        expenseId: original.id,
        role: "funder",
        ledgerPartyId: parties[0]!.id,
        weight: 1999,
      },
      {
        expenseId: original.id,
        role: "funder",
        ledgerPartyId: parties[1]!.id,
        weight: 2001,
      },
    ]);
    const proposed = {
      ...candidate,
      lines: [
        {
          title: "Admission portion A",
          amount: 13.33,
          lineKind: "principal" as const,
        },
        {
          title: "Admission portion B",
          amount: 26.67,
          lineKind: "principal" as const,
        },
      ],
    };
    await propose("split-with-cents", "6".repeat(64), proposed);
    const [finding] = await database
      .select()
      .from(runFinding)
      .where(eq(runFinding.entityId, accepted.id));
    const preview = await prepareSourceOrderReconciliation(
      ctx.db,
      {
        id: finding!.id,
        resolution: {
          kind: "replace_lines",
          expenseIds: [parseShortcodeFor("expense", original.shortcode)],
          lines: proposed.lines.map((_, lineIndex) => ({
            lineIndex,
            expenseId: parseShortcodeFor("expense", original.shortcode),
            productId: null,
          })),
        },
      },
      ctx.actor,
    );
    expect(preview.spend).toEqual({ before: 40, after: 40, delta: 0 });
    // The reviewed split names LedgerParties by shortcode, never uuid, both in
    // the response and in the stored proposal the commit replays.
    expect(new Set(preview.attributions.map((row) => row.partyId))).toEqual(
      new Set(parties.map((party) => party.shortcode)),
    );
    expect(preview.attributions.some((row) => "partyCode" in row)).toBe(false);
    const [prepared] = await database
      .select()
      .from(runFinding)
      .where(eq(runFinding.id, finding!.id));
    const storedFix = storedImportFix.parse(prepared!.proposedFix);
    expect(
      storedFix?.kind === "reconcile_source_order"
        ? storedFix.review?.attributions
        : null,
    ).toEqual(preview.attributions);
    await reviewImportEvidence(
      ctx.db,
      {
        id: finding!.id,
        action: "apply",
        reviewedFingerprint: preview.reviewedFingerprint,
      },
      ctx.actor,
    );
    const after = await state();
    expect(
      after.expenses
        .filter((row) => !row.deletedAt)
        .map((row) => row.cost)
        .sort((a, b) => (a ?? 0) - (b ?? 0)),
    ).toEqual([13.33, 26.67]);
    expect(after.expenses.find((row) => row.id === original.id)).toMatchObject({
      id: original.id,
      deletedAt: null,
      lineBasis: "item_line",
    });
    expect(
      after.expenses
        .filter((row) => !row.deletedAt)
        .map((row) => row.lineBasis),
    ).toEqual(["item_line", "item_line"]);
    const allocations = await loadExpenseAllocations(ctx.db, {
      expenseIds: after.expenses
        .filter((row) => !row.deletedAt)
        .map((row) => row.id),
      includeFuture: true,
    });
    const totals = new Map<string, bigint>();
    for (const row of allocations) {
      const key = `${row.role}:${row.ledgerPartyId}`;
      totals.set(key, (totals.get(key) ?? 0n) + row.cents);
    }
    expect(totals.get(`beneficiary:${parties[0]!.id}`)).toBe(1333n);
    expect(totals.get(`beneficiary:${parties[1]!.id}`)).toBe(2667n);
    expect(totals.get(`funder:${parties[0]!.id}`)).toBe(1999n);
    expect(totals.get(`funder:${parties[1]!.id}`)).toBe(2001n);
    expect(totals.size).toBe(4);
    expect(after.payments).toEqual(initial.payments);
    expect(after.allocations).toEqual(initial.allocations);
  });

  it("retains the first competing observation when a later observation is explicitly accepted", async () => {
    const { propose, state, accepted, database } = await retainedReviewWorld();
    const source = {
      kind: "receipt_photo" as const,
      externalKey: "synthetic:changing-receipt",
    };
    for (const [checksum, amount] of [
      ["8", 45],
      ["9", 50],
    ] as const)
      await propose(
        `competing-${amount}`,
        checksum.repeat(64),
        {
          ...candidate,
          printedGrandTotal: amount,
          lines: [{ ...candidate.lines[0]!, amount }],
        },
        source,
      );
    const findings = await database
      .select()
      .from(runFinding)
      .where(eq(runFinding.entityId, accepted.id));
    const finding = findings.find((row) => {
      const fix = storedImportFix.parse(row.proposedFix);
      return (
        fix?.kind === "reconcile_source_order" &&
        fix.source.checksum === "9".repeat(64)
      );
    })!;
    const before = await state();
    const preview = await prepareSourceOrderReconciliation(
      ctx.db,
      {
        id: finding.id,
        resolution: {
          kind: "replace_lines",
          expenseIds: [
            parseShortcodeFor("expense", before.expenses[0]!.shortcode),
          ],
          lines: [
            {
              lineIndex: 0,
              expenseId: parseShortcodeFor(
                "expense",
                before.expenses[0]!.shortcode,
              ),
              productId: null,
            },
          ],
          attributionTargets: [
            { role: "beneficiary", partyId: null, amount: 50 },
            { role: "funder", partyId: null, amount: 50 },
          ],
        },
      },
      ctx.actor,
    );
    await reviewImportEvidence(
      ctx.db,
      {
        id: finding.id,
        action: "apply",
        reviewedFingerprint: preview.reviewedFingerprint,
      },
      ctx.actor,
    );
    const after = await state();
    const association = after.orders.find(
      (row) => row.checksum === "9".repeat(64),
    )!;
    expect(association.originalOrder?.checksum).toBe("8".repeat(64));
    expect(
      association.originalOrder?.extraction.candidate?.printedGrandTotal,
    ).toBe(45);
    const [observation] = await database
      .select()
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.id, association.acceptedObservationId!))
      .limit(1);
    expect(observation?.checksum).toBe("9".repeat(64));
    expect(after.expenses[0]!.cost).toBe(50);
  });

  it("refuses to attach two proposed lines to the same Expense", async () => {
    const { propose, state, accepted, database } = await retainedReviewWorld();
    await propose("double-binding", "5".repeat(64), {
      ...candidate,
      printedGrandTotal: 80,
      lines: [
        candidate.lines[0]!,
        { ...candidate.lines[0]!, title: "Second admission" },
      ],
    });
    const [finding] = await database
      .select()
      .from(runFinding)
      .where(eq(runFinding.entityId, accepted.id));
    const before = await state();
    await expect(
      prepareSourceOrderReconciliation(
        ctx.db,
        {
          id: finding!.id,
          resolution: {
            kind: "attach_only",
            lines: [
              {
                lineIndex: 0,
                expenseId: parseShortcodeFor(
                  "expense",
                  before.expenses[0]!.shortcode,
                ),
                productId: null,
              },
            ],
          },
        },
        ctx.actor,
      ),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      reason: "PURCHASE_IMPORT_REVIEW_INVALID",
      message: "Review exactly one binding for each proposed order line.",
    });
    await expect(
      prepareSourceOrderReconciliation(
        ctx.db,
        {
          id: finding!.id,
          resolution: {
            kind: "attach_only",
            lines: [0, 1].map((lineIndex) => ({
              lineIndex,
              expenseId: parseShortcodeFor(
                "expense",
                before.expenses[0]!.shortcode,
              ),
              productId: null,
            })),
          },
        },
        ctx.actor,
      ),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      reason: "PURCHASE_IMPORT_REVIEW_INVALID",
      message:
        "Attach-only bindings require a distinct Expense for each proposed line.",
    });
    expect(await state()).toEqual(before);
  });

  it("refuses a same-total replacement that moves existing party cents", async () => {
    const { propose, state, initial, accepted, database } =
      await retainedReviewWorld();
    const owner = initial.source[0]!.ledgerPartyId;
    await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
      {
        expenseId: initial.expenses[0]!.id,
        role: "beneficiary",
        ledgerPartyId: owner,
        weight: 1,
      },
      {
        expenseId: initial.expenses[0]!.id,
        role: "funder",
        ledgerPartyId: owner,
        weight: 1,
      },
    ]);
    await propose("same-total-party-change", "4".repeat(64), {
      ...candidate,
      lines: [{ ...candidate.lines[0]!, title: "Reviewed title" }],
    });
    const [finding] = await database
      .select()
      .from(runFinding)
      .where(eq(runFinding.entityId, accepted.id));
    const before = await state();
    await expect(
      prepareSourceOrderReconciliation(
        ctx.db,
        {
          id: finding!.id,
          resolution: {
            kind: "replace_lines",
            expenseIds: [
              parseShortcodeFor("expense", initial.expenses[0]!.shortcode),
            ],
            lines: [
              {
                lineIndex: 0,
                expenseId: parseShortcodeFor(
                  "expense",
                  initial.expenses[0]!.shortcode,
                ),
                productId: null,
              },
            ],
            attributionTargets: [
              { role: "beneficiary", partyId: null, amount: 40 },
              { role: "funder", partyId: null, amount: 40 },
            ],
          },
        },
        ctx.actor,
      ),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      reason: "PURCHASE_IMPORT_REVIEW_INVALID",
      message:
        "Same-total replacements must preserve each party's beneficiary and funder cents.",
    });
    expect(await state()).toEqual(before);
  });

  it("records a competing independent source without accepting its payments or attachment", async () => {
    const { submit, state, initial, accepted, database } = await world();
    const imported = await submit(
      "competing-receipt",
      "9".repeat(64),
      {
        ...candidate,
        printedGrandTotal: 45,
        lines: [{ ...candidate.lines[0]!, amount: 45 }],
        payments: [{ ...candidate.payments[0]!, amount: 45 }],
      },
      { kind: "receipt_photo", externalKey: "synthetic:competing:receipt" },
    );
    const after = await state();
    expect(after.expenses).toEqual(initial.expenses);
    expect(after.payments).toEqual(expect.arrayContaining(initial.payments));
    const captured = after.payments.filter(
      (row) => !initial.payments.some((prior) => prior.id === row.id),
    );
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      amountMinor: 4500n,
      orderObservationId: expect.any(String),
    });
    expect(after.allocations).toEqual(initial.allocations);
    expect(after.orders).toEqual(initial.orders);
    expect(imported.committed.items[0]).toMatchObject({
      outcome: "conflict",
      findingCount: 1,
    });
    const [finding] = await database
      .select()
      .from(runFinding)
      .where(eq(runFinding.entityId, accepted.id));
    expect(finding).toMatchObject({
      status: "open",
      resolvedByUserId: null,
    });
    expect(finding!.proposedFix).toMatchObject({
      kind: "reconcile_source_order",
      observationId: expect.any(String),
    });
    expect(await database.select().from(sourceOrderObservation)).toHaveLength(
      2,
    );
  });

  it("reviews orphan spending and preserves disposals when importing a later purchase", async () => {
    const { database } = await world();
    const good = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic admission pass" }),
      ctx.actor,
    );
    const unlinked = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Workshop admission",
      cost: 4000n,
      costType: "materials",
      date: "2026-09-01",
      productId: good.entityId,
      productQuantity: 1,
      lineKind: "principal",
      lineBasis: "item_line",
      trade: "other",
    });
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic pass seller",
    });
    const before = await database.select(dollarExpenseColumns()).from(expense);
    const imported = await memberImport(ctx.db, ctx.actor, {
      key: "unlinked-pass",
      orders: [
        {
          stableOrderId: "unlinked-pass",
          vendorId: seller.shortcode,
          source: {
            kind: "vendor_export",
            externalKey: "synthetic:unlinked:pass",
            checksum: "8".repeat(64),
          },
          extraction: {
            status: "ready",
            candidate: {
              ...candidate,
              orderId: "SYNTHETIC-PASS-2",
              payments: [],
            },
          },
          resolutions: [{ kind: "existing", productId: good.id }],
        },
      ],
    });
    expect(await database.select(dollarExpenseColumns()).from(expense)).toEqual(
      before,
    );
    expect(imported.committed.items[0]).toMatchObject({
      outcome: "conflict",
      findingCount: 1,
    });
    const [finding] = await database.select().from(runFinding);
    const preview = await prepareSourceOrderReconciliation(
      ctx.db,
      {
        id: finding!.id,
        resolution: {
          kind: "attach_only",
          lines: [
            {
              lineIndex: 0,
              expenseId: parseShortcodeFor("expense", unlinked.shortcode),
              productId: good.id,
            },
          ],
        },
      },
      ctx.actor,
    );
    expect(preview.spend).toEqual({ before: 40, after: 40, delta: 0 });
    await reviewImportEvidence(
      ctx.db,
      {
        id: finding!.id,
        action: "apply",
        reviewedFingerprint: preview.reviewedFingerprint,
      },
      ctx.actor,
    );
    const after = await database.select(dollarExpenseColumns()).from(expense);
    expect(after).toHaveLength(before.length);
    expect(after.find((row) => row.id === unlinked.id)).toMatchObject({
      cost: 40,
      productId: good.entityId,
      purchaseId: finding!.entityId,
    });

    const { output: disposal } = await createRepoEntity(ctx, "expense", {
      name: "Discarded synthetic pass",
      notes: "Member recorded the old item as discarded.",
      cost: 0,
      costType: "materials",
      date: "2026-09-15",
      productId: good.id,
      productQuantity: -1,
      lineKind: "principal",
      lineBasis: "item_line",
      trade: "other",
    });
    const [disposalBefore] = await database
      .select(dollarExpenseColumns())
      .from(expense)
      .where(eq(expense.shortcode, disposal.id));
    const inventoryBefore = await database.select().from(inventoryEntry);
    const { output: header } = await createRepoEntity(ctx, "purchase", {
      vendorId: seller.shortcode,
      orderId: "SYNTHETIC-PASS-3",
      date: "2026-10-01",
      statedTotal: 40,
      notes: "Synthetic retained header note",
      defaultTrade: "other",
    });
    // Settlement compares createdAt with the import transaction's start.
    // Model a retained header independently of the host and Postgres clocks.
    await database
      .update(purchase)
      .set({ createdAt: sql`transaction_timestamp() - interval '1 day'` })
      .where(eq(purchase.shortcode, header.id));
    const repurchase = await memberImport(ctx.db, ctx.actor, {
      key: "unlinked-pass-repurchase",
      orders: [
        {
          stableOrderId: "unlinked-pass-repurchase",
          vendorId: seller.shortcode,
          targetPurchaseId: header.id,
          source: {
            kind: "vendor_export",
            externalKey: "synthetic:unlinked:pass:repurchase",
            checksum: "9".repeat(64),
          },
          extraction: {
            status: "ready",
            candidate: {
              ...candidate,
              orderId: "SYNTHETIC-PASS-3",
              orderedAt: "2026-10-01",
              payments: [],
            },
          },
          resolutions: [{ kind: "existing", productId: good.id }],
        },
      ],
    });
    expect(repurchase.committed.items[0]).toMatchObject({
      outcome: "updated",
      purchaseId: header.id,
      findingCount: 0,
    });
    const [laterPurchase] = await database
      .select()
      .from(purchase)
      .where(eq(purchase.shortcode, header.id));
    expect(laterPurchase).toMatchObject({
      date: "2026-10-01",
      statedTotal: 4000n,
      notes: "Synthetic retained header note",
    });
    expect(
      await database
        .select(dollarExpenseColumns())
        .from(expense)
        .where(eq(expense.purchaseId, laterPurchase!.id)),
    ).toMatchObject([{ cost: 40, productId: good.entityId }]);
    expect(
      await database
        .select(dollarExpenseColumns())
        .from(expense)
        .where(eq(expense.shortcode, disposal.id)),
    ).toEqual([disposalBefore]);
    expect(await database.select().from(inventoryEntry)).toEqual(
      inventoryBefore,
    );
  });

  async function itemizeLateReceipt(bankOnly: boolean, newerShare = false) {
    const { party, vendor, account, run, database } = await (async () => {
      const party = await insertWithShortcode(ctx.db, "ledgerParty", {
        kind: "member",
        name: "Synthetic balanced auto member",
        userId: ctx.actor.userId,
      });
      const vendor = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic balanced vendor",
      });
      const account = await insertWithShortcode(ctx.db, "vendorAccount", {
        vendorId: vendor.id,
        ledgerPartyId: party.id,
      });
      const run = await startImportRunFixture(ctx.db, {
        vendorAccountId: account.id,
        ledgerPartyId: party.id,
      });
      return { party, vendor, account, run, database: getDb(ctx.db) };
    })();

    const project = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic balanced project",
    });
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic balanced category",
    });
    const boundProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic bound item" }),
      ctx.actor,
    );

    const recorded = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      vendorAccountId: bankOnly ? null : account.id,
      orderId: "SYN-BALANCED-TAX-1",
      purchaserOverrideId: party.id,
      date: "2026-09-02",
    });
    const aggregate = await createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId: recorded.id,
      name: "Synthetic categorized charge",
      cost: 4000n,
      costType: "materials",
      date: "2026-09-02",
      lineBasis: "allocation",
      lineKind: "principal",
      projectId: project.id,
      spendingCategoryId: category.id,
    });
    if (!bankOnly)
      await insertPurchaseEventRows(ctx.db, "ExpenseAttribution", [
        {
          expenseId: aggregate.id,
          role: "beneficiary",
          ledgerPartyId: party.id,
          weight: 1,
        },
        {
          expenseId: aggregate.id,
          role: "funder",
          ledgerPartyId: party.id,
          weight: 1,
        },
      ]);
    const card = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic balanced card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });
    const charge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      kind: "purchase",
      status: "posted",
      amount: 4000n,
      postedDate: "2026-09-02",
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", [
      {
        transactionId: charge.id,
        purchaseId: recorded.id,
        amountMinor: 4000n,
      },
    ]);

    if (bankOnly)
      await updatePurchaseEventWhere(
        ctx.db,
        "expense",
        { bookingTransactionCode: charge.shortcode },
        eq(expense.id, aggregate.id),
        ctx.actor,
      );
    const settlement = () =>
      database
        .select()
        .from(financialTransactionAllocation)
        .innerJoin(
          financialTransaction,
          eq(
            financialTransactionAllocation.transactionId,
            financialTransaction.id,
          ),
        )
        .where(eq(financialTransactionAllocation.purchaseId, recorded.id));
    const before = await settlement();
    expect(before).toHaveLength(1);
    const priorShares = await database
      .select()
      .from(expenseAttribution)
      .where(eq(expenseAttribution.expenseId, aggregate.id));
    // Email received AFTER purchase.createdAt (late receipt).
    const checksum = "d".repeat(64);
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-balanced-mailbox",
      messageId: "synthetic-balanced-message",
      receivedAt: new Date(Date.now() + 86_400_000),
      checksum,
    });
    const [original] = await database
      .select()
      .from(email)
      .where(eq(email.orderMailId, mail.id));
    const source = {
      kind: "mail_message" as const,
      externalKey:
        "gmail:synthetic-balanced-mailbox:synthetic-balanced-message",
      checksum,
    };
    const [claim] = await database
      .insert(importSourceClaim)
      .values({
        ...source,
        ledgerPartyId: party.id,
        vendorAccountId: account.id,
        firstRunId: run.id,
        lastRunId: run.id,
      })
      .returning();

    const observation = await withTransaction(ctx.db, (tx) =>
      recordSourceOrderObservation(
        tx,
        {
          sourceClaimId: claim!.id,
          orderKey: "SYN-BALANCED-TAX-1",
          purchaseId: recorded.id,
        },
        {
          vendorId: vendor.id,
          runId: run.id,
          source,
          extraction: {
            status: "ready",
            candidate: {
              ...candidate,
              orderId: "SYN-BALANCED-TAX-1",
              printedGrandTotal: 40,
              lines: [
                {
                  title: "Sales tax",
                  amount: 4,
                  lineKind: "tax",
                },
                {
                  ...candidate.lines[0]!,
                  title: "Synthetic bound item",
                  amount: 36,
                  lineKind: "principal",
                },
              ],
              payments: [{ ...candidate.payments[0]!, amount: 40 }],
            },
          },
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ),
    );
    await database
      .update(sourceOrderObservation)
      .set({
        emailId: original!.id,
        productBindings: [
          {
            lineIndex: 1,
            productId: boundProduct.entityId,
            stableLineId: "line-1",
            createProduct: false,
          },
        ],
      })
      .where(eq(sourceOrderObservation.id, observation.id));

    const { publishSourceOrderReconciliation } =
      await import("./reconciliation-publication");
    await publishSourceOrderReconciliation(
      ctx.db,
      {
        observationId: observation.id,
        purchaseId: recorded.id,
        runId: run.id,
      },
      ctx.actor,
    );
    if (newerShare) {
      const naturalKey = `review:${observation.id}:1:funder:${party.id}`;
      const slot = `record:ExpenseAttribution:${naturalKey}`;
      await database.insert(decision).values({
        channel: "assignment",
        kind: "none",
        actorKind: "member",
        actorId: ctx.actor.userId,
        field: slot,
        slot,
        subject: `purchaseEvent:purchase:${recorded.id}`,
        at: new Date(Date.now() + 60_000),
      });
    }
    const [finding] = await database
      .select()
      .from(runFinding)
      .where(eq(runFinding.entityId, recorded.id));
    const expenseId = parseShortcodeFor("expense", aggregate.shortcode);
    const review = await prepareSourceOrderReconciliation(
      ctx.db,
      {
        id: finding!.id,
        resolution: {
          kind: "replace_lines",
          expenseIds: [expenseId],
          lines: [
            { lineIndex: 0, expenseId, productId: null },
            {
              lineIndex: 1,
              expenseId,
              productId: boundProduct.id,
            },
          ],
        },
      },
      ctx.actor,
    );
    const applied = await reviewImportEvidence(
      ctx.db,
      {
        id: finding!.id,
        action: "apply",
        reviewedFingerprint: review.reviewedFingerprint,
      },
      ctx.actor,
    ).catch((error: Error) => error);
    if (applied instanceof Error && !newerShare) throw applied;

    const live = await database
      .select()
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, recorded.id),
          sql`${expense.deletedAt} IS NULL`,
        ),
      );
    const result = {
      applied,
      account,
      live,
      charge,
      priorShares,
      recorded,
      observation,
      aggregate,
      settlement,
      before,
      database,
    };
    if (newerShare) return result;
    expect(live).toHaveLength(2);
    const principal = live.find((row) => row.lineKind === "principal");
    const tax = live.find((row) => row.lineKind === "tax");
    expect(principal).toMatchObject({
      cost: 3600n,
      productId: boundProduct.entityId,
      projectId: project.id,
      spendingCategoryId: category.id,
    });
    expect(tax).toMatchObject({
      cost: 400n,
      productId: null,
      projectId: null,
      spendingCategoryId: null,
    });
    // A competing "none" at the same timestamp can win the decision-id tie.
    const assignments = await database
      .select({ kind: decision.kind, value: decision.value })
      .from(decision)
      .where(
        and(
          eq(decision.channel, "assignment"),
          inArray(decision.field, ["line-record:0", "line-record:line-1"]),
        ),
      );
    expect(assignments).toHaveLength(2);
    expect(assignments).toEqual(
      expect.arrayContaining(
        live.map((row) => ({ kind: "set", value: row.id })),
      ),
    );
    const recordedShares = await database
      .select({ id: sql<string>`${decision.value}->'values'->>'expenseId'` })
      .from(decision)
      .where(
        sql`${decision.field} LIKE ${"record:ExpenseAttribution:review:" + observation.id + ":%"}`,
      );
    const shares = await database
      .select()
      .from(expenseAttribution)
      .where(
        inArray(
          expenseAttribution.expenseId,
          live.map((row) => row.id),
        ),
      );
    expect(recordedShares).toHaveLength(4);
    expect.soft(recordedShares.map((s) => s.id).sort()).toEqual(
      shares
        .filter((s) => !s.deletedAt)
        .map((s) => s.expenseId)
        .sort(),
    );
    for (const prior of priorShares)
      expect.soft(shares).toContainEqual(
        expect.objectContaining({
          id: prior.id,
          expenseId: prior.expenseId,
          ledgerPartyId: prior.ledgerPartyId,
          role: prior.role,
          weight: prior.weight,
          deletedAt: expect.any(Date),
        }),
      );
    expect(await settlement()).toEqual(before);
    return result;
  }

  it("rolls back receipt itemization when a newer share decision overrides publication", async () => {
    const {
      applied,
      live,
      aggregate,
      settlement,
      before,
      database,
      priorShares,
      observation,
    } = await itemizeLateReceipt(false, true);
    expect(applied).toBeInstanceOf(Error);
    expect(live).toEqual([
      expect.objectContaining({
        id: aggregate.id,
        cost: 4000n,
        lineBasis: "allocation",
      }),
    ]);
    expect(await settlement()).toEqual(before);
    expect(
      await database
        .select()
        .from(expenseAttribution)
        .where(eq(expenseAttribution.expenseId, aggregate.id)),
    ).toEqual(expect.arrayContaining(priorShares));
    expect(
      await database
        .select()
        .from(decision)
        .where(
          sql`${decision.field} LIKE ${"record:ExpenseAttribution:review:" + observation.id + ":%"}`,
        ),
    ).toHaveLength(1);
  });
  it("itemizes a balanced late receipt with its Product and tax line on a categorized aggregate", async () => {
    const { priorShares } = await itemizeLateReceipt(false);
    expect(priorShares).toHaveLength(2);
  });
  it("keeps dangling reviewed shares visible after line assignments have been resolved", async () => {
    const { recorded, observation } = await itemizeLateReceipt(false);
    const db = getDb(ctx.db);
    const read = async () =>
      (await executeProblem(ctx.db, "conflictingOrderLineDecisions", {})).items;
    expect(await read()).toEqual([]);
    const originals = await db
      .select()
      .from(decision)
      .where(
        sql`${decision.field} LIKE ${"record:ExpenseAttribution:review:" + observation.id + ":%"}`,
      )
      .limit(2);
    expect(originals).toHaveLength(2);
    const append = async (broken: boolean, offset: number) => {
      for (const original of originals)
        await db.insert(decision).values({
          ...original,
          id: crypto.randomUUID(),
          at: new Date(original.at.getTime() + offset),
          value: broken
            ? sql`jsonb_set(${JSON.stringify(original.value)}::jsonb,'{values,expenseId}',to_jsonb(gen_random_uuid()))`
            : original.value,
        });
    };
    await append(true, 1000);
    expect(await read()).toMatchObject([
      { purchaseId: recorded.shortcode, expenseId: null, missingShares: 2 },
    ]);
    await append(false, 2000);
    expect(await read()).toEqual([]);
    await append(true, 3000);
    expect(await read()).toHaveLength(1);
  });

  it.each([
    "restore",
    "later decision",
    "allocation drift",
    "superseded source",
  ])(
    "corrects only paired receipt references and checks undo against %s",
    async (scenario) => {
      const {
        live,
        database,
        account,
        recorded,
        observation,
        settlement,
        before,
      } = await itemizeLateReceipt(false);
      const item = live.find((e) => e.lineKind === "principal")!;
      const original = await database
        .select()
        .from(decision)
        .where(
          or(
            eq(decision.slot, "line-record:line-1"),
            sql`${decision.slot} LIKE ${"record:ExpenseAttribution:review:" + observation.id + ":1:%"}`,
          ),
        );
      expect(original).toHaveLength(3);
      const line = original.find((d) => d.slot === "line-record:line-1")!;
      const provisional = crypto.randomUUID();
      const [instant] = await database
        .select({ at: sql<string>`clock_timestamp()::timestamp::text` })
        .from(decision)
        .limit(1);
      const stamp = {
        actorKind: "agent" as const,
        actorId: "synthetic-review",
        at: sql`${instant!.at}::timestamp`,
      };
      await database.insert(decision).values([
        {
          ...line,
          ...stamp,
          id: crypto.randomUUID(),
          kind: "none",
          value: null,
        },
        ...original.map((d) => ({
          ...d,
          ...stamp,
          id: crypto.randomUUID(),
          value:
            d === line
              ? d.value
              : sql`jsonb_set(${JSON.stringify(d.value)}::jsonb,'{values,expenseId}',to_jsonb(${provisional}::text))`,
        })),
      ]);
      const read = async () =>
        (await executeProblem(ctx.db, "conflictingOrderLineDecisions", {}))
          .items;
      const effective = () =>
        database
          .select({
            slot: decisionCurrentState.slot,
            kind: decisionCurrentState.kind,
            value: decisionCurrentState.value,
          })
          .from(decisionCurrentState)
          .where(
            inArray(
              decisionCurrentState.slot,
              original.map((d) => d.slot),
            ),
          )
          .orderBy(decisionCurrentState.slot);
      const prior = await effective();
      const conflicts = await read();
      expect(conflicts).toHaveLength(2);
      const entityKernel = entityKernelContextSchema.parse(
        createTestRequestContext(ctx.db, {
          auth: { userId: ctx.actor.userId },
        }),
      );
      const change = (
        undoEntryKey?: string,
        missingShares = 2,
        vendorAccountId: string = account.shortcode,
      ) =>
        callMcpTool(
          createMcpServer(),
          "entity",
          {
            action: "update",
            input: {
              entity: "purchase",
              id: recorded.shortcode,
              data: {
                lineReferenceCorrection: {
                  vendorAccountId,
                  lines: [
                    {
                      lineIndex: 1,
                      expenseId: item.shortcode,
                      name: item.name,
                      amount: 36,
                      missingShares,
                    },
                  ],
                  ...(undoEntryKey ? { undoEntryKey } : {}),
                },
              },
            },
          },
          kernelRequestContext(entityKernel),
          { entityKernel },
        );
      expect((await change(undefined, 1)).isError).toBe(true);
      expect((await change(undefined, 2, "VACCT-ABCDE")).isError).toBe(true);
      expect(await read()).toEqual(conflicts);
      if (scenario === "superseded source") {
        const head = "source-head:" + observation.sourceClaimId;
        await database.insert(decision).values({
          ...line,
          subject: "purchaseEvent:order:source:replacement",
          id: crypto.randomUUID(),
          field: head,
          slot: head,
          value: {
            observationId: crypto.randomUUID(),
            supersedes: [observation.id],
          },
        });
      }
      const applied = await change();
      expect(Boolean(applied.isError)).toBe(scenario === "superseded source");
      if (scenario === "superseded source") return;
      expect(await read()).toEqual([]);
      const corrected = await effective();
      expect(corrected).toEqual(
        original
          .map(({ slot, kind, value }) => ({ slot, kind, value }))
          .sort((a, b) => a.slot.localeCompare(b.slot)),
      );
      expect((await change()).isError).toBe(true);
      const entries = await database
        .select()
        .from(auditLog)
        .where(eq(auditLog.entityId, recorded.id));
      const key = encodeAuditCursor(
        entries.find((e) => e.changes?.lineReferenceCorrection)!,
      );
      if (scenario === "later decision")
        await database.insert(decision).values({
          ...line,
          id: crypto.randomUUID(),
          at: new Date(Date.now() + 10000),
        });
      if (scenario === "allocation drift")
        await database
          .update(expenseAttribution)
          .set({ weight: 77 })
          .where(eq(expenseAttribution.expenseId, item.id));
      expect(Boolean((await change(key)).isError)).toBe(scenario !== "restore");
      expect((await change(key)).isError).toBe(true);
      expect(await read()).toEqual(scenario === "restore" ? conflicts : []);
      expect(await effective()).toEqual(
        scenario === "restore" ? prior : corrected,
      );
      expect(await settlement()).toEqual(before);
      expect(
        await database.select().from(expense).where(eq(expense.id, item.id)),
      ).toEqual([item]);
    },
  );

  it("retains the bank booking on each receipt line without a saved vendor account", async () => {
    const { live, charge, priorShares } = await itemizeLateReceipt(true);
    expect(priorShares).toHaveLength(0);
    expect(live.map((row) => row.bookingTransactionCode)).toEqual([
      charge.shortcode,
      charge.shortcode,
    ]);
  });

  it("commits a zero-delta source-order reconciliation atomically over member MCP without prior preview", async () => {
    const { propose, initial, accepted, database } =
      await retainedReviewWorld();
    await propose("direct-mcp-apply", "a".repeat(63) + "1", {
      ...candidate,
      lines: [
        { ...candidate.lines[0]!, title: "Direct atomic split A", amount: 15 },
        { ...candidate.lines[0]!, title: "Direct atomic split B", amount: 25 },
      ],
    });
    const [finding] = await database
      .select()
      .from(runFinding)
      .where(eq(runFinding.entityId, accepted.id));
    const expenseCode = parseShortcodeFor(
      "expense",
      initial.expenses[0]!.shortcode,
    );
    const replacement = {
      kind: "replace_lines" as const,
      expenseIds: [expenseCode],
      lines: [
        { lineIndex: 0, expenseId: expenseCode, productId: null },
        { lineIndex: 1, expenseId: expenseCode, productId: null },
      ],
    };
    // Pi remains refused.
    await expect(
      reviewImportEvidence(
        ctx.db,
        {
          id: finding!.id,
          action: "apply",
          reviewedReplacement: replacement,
        },
        { ...ctx.actor, channel: "mcp", agentId: "pi:synthetic" },
      ),
    ).rejects.toThrow("requires a household member");

    // Authenticated member MCP actor commits directly in a single atomic call without calling prepare first.
    const applied = await reviewImportEvidence(
      ctx.db,
      {
        id: finding!.id,
        action: "apply",
        reviewedReplacement: replacement,
      },
      {
        ...ctx.actor,
        channel: "mcp",
        agentId: "member-session:synthetic-mcp",
        oauthClientId: "synthetic-mcp",
      },
    );
    expect(applied).toMatchObject({ id: finding!.id, status: "applied" });
    const live = await database
      .select()
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, accepted.id),
          sql`${expense.deletedAt} IS NULL`,
        ),
      );
    expect(
      live
        .map((row) => row.cost)
        .sort((a, b) =>
          (a ?? 0n) < (b ?? 0n) ? -1 : (a ?? 0n) > (b ?? 0n) ? 1 : 0,
        ),
    ).toEqual([1500n, 2500n]);
  });
});
