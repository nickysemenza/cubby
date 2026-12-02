import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  type ExtractedOrderCandidate,
  commitPurchaseImportInput,
  importWriterInput,
  proposedImportFix,
} from "@cubby/schemas/purchase-import";
import { shipmentEvidence } from "@cubby/schemas/shipment-evidence";
import { testShortcode } from "@cubby/schemas/testing";
import {
  moneyToMinor,
  nullableWholeCentToMinor,
  nullableMinorToMoney,
} from "@cubby/shared";
import { sha256Hex } from "@cubby/shared/sha256";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { seedEmailLinkDecision } from "tooling/shared-suggestion-fixtures";
import { withTestDb } from "tooling/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DecisionPort } from "~/server/ai/decision-model";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { holdFieldsValues } from "~/server/ai/fields/repo/field-decisions";
import { expenseCostDollarsSql } from "~/server/db/computed/expense-aggregate-sql";
import {
  getDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  evidenceBinding,
  factKey,
  manualEntry,
  recordKey,
} from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  auditLog,
  entityAttachment,
  entityExternalId,
  expense,
  externalSource,
  financialTransactionAllocation,
  importPreparedOrder,
  importSourceClaim,
  inventoryEntry,
  email as emailTable,
  orderMail,
  orderMailAttachment,
  orderMailEvent,
  product,
  productCategory,
  project,
  purchase,
  purchasePaymentEvidence,
  run,
  runOperation,
  sourceOrderObservation,
  shipment,
  shipmentObservation,
} from "~/server/db/schema";
import { readEmailPurchaseEvidence } from "~/server/domains/email/repo/email-purchase-links";
import { effectiveExpenseTradeSql } from "~/server/domains/expense/repo/expense-inheritance";
import { seedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import { updatePurchaseEventWhere } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import {
  appendOrderEvidence,
  orderEventKey,
} from "~/server/domains/purchase-import/repo/order-evidence";
import { PAYMENT_REVIEW_QUESTIONS } from "~/server/domains/purchase-import/repo/payment-match";
import { sourceOrderKey } from "~/server/domains/purchase-import/repo/source-order-key";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { controlRun } from "~/server/domains/run/repo/run-control";
import { loadRunDetail } from "~/server/domains/run/repo/run-detail";
import { findOrCreateVendor } from "~/server/domains/vendor/repo/vendor";
import { expenseChecks } from "~/server/generic/data-quality/repo/checks/expense";
import { loadDataQualities } from "~/server/generic/data-quality/repo/hydrate";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import { refreshSearchDocuments } from "~/server/generic/search/repo/search-document";
import { computeBatch } from "~/server/kernel/compute";
import { difference } from "~/server/kernel/diff";
import { enterHouseholdGate } from "~/server/kernel/gate";
import { productionKernel } from "~/server/kernel/kernel";
import { claimPassFixture, seedPass } from "~/server/kernel/pass.fixtures";
import { activeEmailPurchaseDecision as orderMailCandidateDecision } from "~/server/testing/email-link.fixtures";
import {
  createProductFixture,
  createProductIdentityFixture,
  insertEntityFixtures,
  makeProductInput,
  dollarExpenseColumns,
} from "~/server/testing/repo.fixtures";
import {
  patchRunFindingData,
  runFinding,
} from "~/server/testing/run-finding.fixtures";

import { resolveRunFinding } from "../repo/findings";
import { prepareSourceOrderReconciliation } from "../repo/reconciliation";
import { startImportRunFixture } from "../service/import-run.fixtures";
import * as extraction from "./agents/extract";
import {
  commitPurchaseImport,
  preparePurchaseImport,
  purchaseImportOperationStatus,
} from "./import-orders";
import { readMail, resolveMail } from "./mail-tool";
import {
  mailSource,
  memberImport,
  memberImportWorld,
  prepareMemberImport,
  retainedMailFixture,
} from "./order-import.fixtures";
import { expireStaleRuns } from "./run-review";

const mailboxId = "synthetic-mailbox";
const checksum = (digit: string) => digit.repeat(64);

// Caller-driven import: a member (or Pi) prepares and commits from a retained
// Email through the public writers, Email dispositions are recorded through
// `purchase_import.mail_resolve`, and nothing launches unattended Product research.
describe("caller-driven purchase import", () => {
  const ctx = withTestDb();

  // Only purchase confirmation/receipt mail may default missing order dates; lifecycle mail stays separate.
  it.each([
    {
      event: "confirmation" as const,
      printed: null,
      existing: null,
      expected: "2026-09-19",
    },
    {
      event: "confirmation" as const,
      printed: "2026-09-17",
      existing: null,
      expected: "2026-09-17",
    },
    {
      event: "confirmation" as const,
      printed: null,
      existing: "2026-09-16",
      expected: "2026-09-16",
    },
    {
      event: "confirmation" as const,
      printed: null,
      existing: "2026-09-19",
      expected: "2026-09-19",
    },
    {
      event: "confirmation" as const,
      printed: "2026-09-20T01:00:00.000Z",
      existing: "2026-09-20",
      expected: "2026-09-20",
    },
    {
      event: "shipped" as const,
      printed: null,
      existing: null,
      expected: null,
    },
  ])(
    "resolves order dates with provenance ($event/$printed/$existing)",
    async ({ event, printed, existing, expected }) => {
      const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
      const mail = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        messageId: "date-fallback",
        checksum: checksum("d"),
        receivedAt: new Date("2026-09-20T01:00:00Z"),
      });
      const target = existing
        ? await createPurchaseEventRecord(ctx.db, "purchase", {
            vendorId: vendor.id,
            date: existing,
          })
        : null;
      const input = {
        key: "date-fallback",
        defaultTrade: "other" as const,
        orders: [
          {
            stableOrderId: "date-fallback",
            vendorId: vendor.shortcode,
            targetPurchaseId: target?.shortcode,
            source: mailSource(mail),
            extraction: {
              status: "ready" as const,
              candidate: {
                orderId: "DATE-ONE",
                orderedAt: printed,
                sourceEvent: event,
                merchant: vendor.name,
                currency: "USD",
                printedGrandTotal: 10,
                lines: [
                  {
                    title: "Synthetic service",
                    amount: 10,
                    quantity: 1,
                    lineKind: "principal" as const,
                  },
                ],
                payments: [],
                allShipmentsDelivered: false,
              },
            },
          },
        ],
      };
      const result = await memberImport(ctx.db, ctx.actor, input);
      const [order] = await getDb(ctx.db).select().from(purchase);
      expect(order?.date).toBe(expected);
      const expenses = await getDb(ctx.db)
        .select(dollarExpenseColumns())
        .from(expense);
      expect(expenses.map((row) => row.date)).toEqual(
        expected ? [expected] : [],
      );
      expect(order?.notes?.includes("email receipt time") ?? false).toBe(
        printed === null && existing === null && expected !== null,
      );
      const noteAudits = await getDb(ctx.db)
        .select({ changes: auditLog.changes })
        .from(auditLog)
        .where(eq(auditLog.entityId, order!.id));
      expect(
        noteAudits.filter((entry) =>
          Object.hasOwn(entry.changes ?? {}, "notes"),
        ).length,
      ).toBeGreaterThanOrEqual(
        printed === null && existing === null && expected !== null ? 1 : 0,
      );
      expect((await memberImport(ctx.db, ctx.actor, input)).committed).toEqual(
        result.committed,
      );
    },
  );

  const retainedMail = (
    partyId: LedgerPartyId,
    messageId: string,
    bodyText: string,
    checksumDigit: string,
  ) =>
    retainedMailFixture(ctx.db, {
      ledgerPartyId: partyId,
      messageId,
      bodyText,
      checksum: checksumDigit.repeat(64),
      mailboxId,
    });

  type ConfirmationSource = {
    party: Awaited<ReturnType<typeof memberImportWorld>>["party"];
    mail: Awaited<ReturnType<typeof retainedMail>>;
  };

  async function importConfirmation(
    unpriced = false,
    hooks: {
      beforePrepare?: (source: ConfirmationSource) => Promise<void>;
      beforeCommit?: (
        source: ConfirmationSource & {
          prepareInput: Parameters<typeof preparePurchaseImport>[1];
          runId: Awaited<ReturnType<typeof preparePurchaseImport>>["runId"];
        },
      ) => Promise<void>;
      resolution?: Parameters<
        typeof commitPurchaseImport
      >[1]["resolutions"][number]["resolution"];
      payments?: ExtractedOrderCandidate["payments"];
    } = {},
  ) {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor, {
      vendor: {
        name: "Synthetic garden shop",
        website: "https://shop.example",
      },
    });
    const mail = await retainedMail(
      party.id,
      "confirmation-1",
      "Order SYN-100 confirmed: Synthetic trowel $18.50",
      "a",
    );
    await hooks.beforePrepare?.({ party, mail });
    const prepareInput = {
      _runExecution: {
        operationId: "prepare:syn-100",
        itemOperationIds: ["prepare-item:syn-100"],
      },
      orders: [
        {
          vendorId: vendor.shortcode,
          stableOrderId: "syn-100",
          itemOperationId: "prepare-item:syn-100",
          source: {
            kind: "mail_message",
            externalKey: `gmail:${mailboxId}:${mail.messageId}`,
            checksum: mail.rawChecksum,
          },
          evidenceChecksum: mail.rawChecksum,
          extractionRevision: "synthetic@1",
          extraction: {
            ...(unpriced
              ? {
                  status: "needs_review" as const,
                  reason: "unpriced_itemization" as const,
                  detail:
                    "The confirmation prints its total but no item prices.",
                }
              : { status: "ready" as const }),
            candidate: {
              orderId: "SYN-100",
              orderedAt: "2026-09-20T12:00:00.000Z",
              merchant: "Synthetic garden shop",
              currency: "USD",
              printedGrandTotal: 18.5,
              lines: [
                {
                  title: "Synthetic trowel",
                  amount: unpriced ? null : 18.5,
                  lineKind: "principal",
                },
              ],
              payments: hooks.payments ?? [],
              allShipmentsDelivered: false,
            },
          },
          lineIds: ["syn-100:line-1"],
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ],
    } satisfies Parameters<typeof preparePurchaseImport>[1];
    const prepared = await preparePurchaseImport(
      ctx.db,
      prepareInput,
      ctx.actor,
    );
    await hooks.beforeCommit?.({
      party,
      mail,
      prepareInput,
      runId: prepared.runId,
    });
    const commitInput = {
      _runExecution: { run: prepared.runId, operationId: "commit:syn-100" },
      prepareOperationId: "prepare:syn-100",
      defaultTrade: "other" as const,
      resolutions: [
        {
          stableOrderId: "syn-100",
          stableLineId: "syn-100:line-1",
          resolution: hooks.resolution ?? { kind: "new" as const },
        },
      ],
    };
    const committed = await commitPurchaseImport(
      ctx.db,
      commitInput,
      ctx.actor,
    );
    return {
      party,
      vendor,
      mail,
      prepareInput,
      prepared,
      commitInput,
      committed,
    };
  }

  it("imports a retained Email for a member without a Run and launches no research", async () => {
    const { mail, prepared, commitInput, committed } =
      await importConfirmation();

    const runs = await getDb(ctx.db)
      .select({ shortcode: run.shortcode, purpose: run.purpose })
      .from(run);
    // Absent caller: the member's import is the only Run; no Product research
    // or other follow-on work was launched by the commit.
    expect(runs).toEqual([
      { shortcode: prepared.runId, purpose: "file_import" },
    ]);

    const replay = await commitPurchaseImport(ctx.db, commitInput, ctx.actor);
    expect(replay).toEqual(committed);
    const purchaseId = committed.items[0]?.purchaseId;
    expect(purchaseId).toBeTruthy();

    // A mail-sourced commit records its confirmation link itself.
    const links = await getDb(ctx.db)
      .select({
        event: orderMailEvent.event,
        decision: orderMailCandidateDecision.decision,
        purchaseShortcode: purchase.shortcode,
      })
      .from(orderMailEvent)
      .innerJoin(
        orderMailCandidateDecision,
        eq(orderMailCandidateDecision.eventId, orderMailEvent.id),
      )
      .innerJoin(
        purchase,
        eq(purchase.id, orderMailCandidateDecision.purchaseId),
      )
      .where(eq(orderMailEvent.orderMailId, mail.id));
    expect(links).toEqual([
      {
        event: "confirmation",
        decision: "linked",
        purchaseShortcode: purchaseId,
      },
    ]);
    const [message] = await getDb(ctx.db)
      .select({ status: emailTable.status })
      .from(emailTable)
      .where(eq(emailTable.messageId, mail.messageId));
    expect(message?.status).toBe("completed");
  });

  /** Stamp the Email with a holder Run, as discovery or a Mail import would. */
  async function holdEmail(
    { party, mail }: ConfirmationSource,
    holder: {
      purpose: "mail_discovery" | "mail_import";
      status: "running" | "needs_review" | "completed" | "failed";
      emailStatus: "pending" | "researching" | "unsettled";
      retired?: boolean;
    },
  ) {
    const owner = await insertWithShortcode(ctx.db, "run", {
      purpose: holder.purpose,
      status: holder.status,
      trigger: "discovery",
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: party.name,
      actorEmail: "synthetic@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: "member",
      input:
        holder.purpose === "mail_import"
          ? {
              kind: "mail_research",
              sources: [{ orderMailId: mail.id, checksum: mail.rawChecksum }],
            }
          : null,
      ...(holder.retired && {
        endedAt: new Date(),
        retiredAt: new Date(),
        retirementReason: "settled" as const,
      }),
    });
    await getDb(ctx.db)
      .update(emailTable)
      .set({
        runId: parseEntityId("run", owner.id),
        status: holder.emailStatus,
      })
      .where(eq(emailTable.orderMailId, mail.id));
    return owner;
  }

  const emailOwnership = async (source: ConfirmationSource) =>
    (
      await getDb(ctx.db)
        .select({ runId: emailTable.runId, status: emailTable.status })
        .from(emailTable)
        .where(eq(emailTable.orderMailId, source.mail.id))
    )[0];

  it.each([
    {
      name: "two matching charges",
      chargeCount: 2,
      question: PAYMENT_REVIEW_QUESTIONS.chargeChoice,
      outcome: "created",
    },
    {
      name: "two orders for one charge",
      chargeCount: 1,
      question: PAYMENT_REVIEW_QUESTIONS.ownerChoice,
      outcome: "conflict",
    },
  ] as const)(
    "classifies a booked Email with $name",
    async ({ chargeCount, question, outcome }) => {
      const charge = {
        amount: 18.5,
        chargedAt: "2026-09-20T12:00:00.000Z",
        tender: "card" as const,
      };
      const booked = outcome === "created";
      const summary = "Review which variant this synthetic receipt describes.";
      vi.spyOn(extraction, "auditPurchaseImportBatch").mockImplementation(
        async ({ renderedBatch }) => ({
          findings: renderedBatch.map(({ id }) => ({
            targetPurchaseId: parseEntityId("purchase", id),
            kind: "variant_doubt",
            summary,
            probability: 0.8,
            proposedFix: null,
          })),
        }),
      );
      const { mail, prepareInput, prepared, commitInput, committed } =
        await importConfirmation(false, {
          payments: [charge],
          beforePrepare: async (source) => {
            await holdEmail(source, {
              purpose: "mail_import",
              status: "failed",
              emailStatus: "unsettled",
            });
            const read = await readMail(ctx.db, source.mail, ctx.actor);
            expect(read.heldBy).toBeNull();
          },
          beforeCommit: async ({ party, mail, prepareInput, runId }) => {
            const database = getDb(ctx.db);
            const [owner] = await database
              .select({ id: run.id })
              .from(run)
              .where(eq(run.shortcode, runId));
            const [preparedOrder] = await database
              .select()
              .from(importPreparedOrder)
              .where(eq(importPreparedOrder.runId, owner!.id));
            const original = importWriterInput.parse({
              runId: owner!.id,
              ledgerPartyId: party.id,
              vendorId: preparedOrder!.vendorId,
              vendorAccountId: null,
              source: prepareInput.orders[0]!.source,
              extraction: preparedOrder!.extraction,
              primaryDocumentImageId: null,
              screenshotImageId: null,
            });
            const orderKey = (orderId: string) =>
              sourceOrderKey({ vendorId: original.vendorId, orderId });
            const [observation] = await appendOrderEvidence(ctx.db, [
              {
                input: original,
                orderKey: orderKey("SYN-100"),
                emailId: mail.emailId,
              },
            ]);
            const eventKey = orderEventKey(observation!);
            // Seed the order's prior proof separately from the current payment
            // scopes. This commit still has to book the Expenses.
            await database.insert(evidenceBinding).values({
              factKind: "orderObservation",
              factId: observation!.id,
              basis: "proven",
              eventKey,
              scopeKind: "purchaseEvent",
              scopeKey: "payment:order:synthetic-retained-route",
            });
            if (!booked) {
              await appendOrderEvidence(ctx.db, [
                {
                  orderKey: orderKey("SYN-200"),
                  input: {
                    ...original,
                    source: {
                      kind: "vendor_export",
                      externalKey: "synthetic:contending-order",
                      checksum: checksum("b"),
                    },
                    extraction: {
                      status: "ready",
                      candidate: {
                        ...original.extraction.candidate!,
                        orderId: "SYN-200",
                      },
                    },
                  },
                },
              ]);
            }
            const card = await insertWithShortcode(ctx.db, "financialAccount", {
              name: "Synthetic purchase card",
              ledgerPartyId: party.id,
              identity: { kind: "credit_card", network: "visa" },
            });
            for (let index = 0; index < chargeCount; index++)
              await seedBankTransaction(ctx.db, {
                accountId: card.id,
                kind: "purchase",
                status: "posted",
                amount: moneyToMinor(charge.amount),
                postedDate: "2026-09-20",
                itemizationExpectation: "required",
              });
          },
          resolution: {
            kind: "unresolved",
            reason: "The receipt does not distinguish two synthetic variants.",
          },
        });

      const purchaseId = committed.items[0]?.purchaseId;
      expect(purchaseId).toBeTruthy();
      expect(committed).toMatchObject({
        status: "needs_review",
        items: [{ outcome, purchaseId, findingCount: 2 }],
      });
      const status = await purchaseImportOperationStatus(
        ctx.db,
        { _runExecution: commitInput._runExecution },
        ctx.actor,
      );
      expect(status.result).toMatchObject(committed);
      expect(
        await commitPurchaseImport(ctx.db, commitInput, ctx.actor),
      ).toEqual(committed);
      const detail = await loadRunDetail(ctx.db, prepared.runId);
      expect(detail).toMatchObject({
        status: "needs_review",
        imported: booked ? 1 : 0,
      });
      expect(detail.findings).toContainEqual(
        expect.objectContaining({
          summary: expect.stringContaining(question),
          target: { entity: "purchase", id: purchaseId },
        }),
      );
      expect(detail.findings).toContainEqual(
        expect.objectContaining({
          summary,
          target: { entity: "purchase", id: purchaseId },
        }),
      );

      const read = await readMail(ctx.db, mail, ctx.actor);
      expect(read).toMatchObject({
        heldBy: null,
        state: { status: booked ? "completed" : "unsettled" },
      });
      if (!booked) return;
      expect(read).toMatchObject({
        heldBy: null,
        purchaseIds: [purchaseId],
        state: {
          outcome: "imported",
          status: "completed",
          runId: prepared.runId,
          revision: expect.any(String),
        },
      });

      const fresh = await preparePurchaseImport(
        ctx.db,
        {
          ...prepareInput,
          _runExecution: {
            ...prepareInput._runExecution,
            operationId: "prepare:syn-100-fresh",
          },
        },
        ctx.actor,
      );
      const replay = await commitPurchaseImport(
        ctx.db,
        {
          ...commitInput,
          _runExecution: {
            run: fresh.runId,
            operationId: "commit:syn-100-fresh",
          },
          prepareOperationId: "prepare:syn-100-fresh",
        },
        ctx.actor,
      );
      expect(replay.items).toEqual([
        {
          stableOrderId: "syn-100",
          outcome: "replayed",
          purchaseId,
          findingCount: 0,
        },
      ]);
      expect((await readMail(ctx.db, mail, ctx.actor)).state).toEqual(
        read.state,
      );
      expect(await getDb(ctx.db).select().from(purchase)).toHaveLength(1);
      expect(
        await getDb(ctx.db).select(dollarExpenseColumns()).from(expense),
      ).toMatchObject([{ cost: 18.5 }]);
    },
  );

  // A classification stamp or a retired holder holds nothing, exactly as
  // admission reads it: the import proceeds and the stamp stays as provenance.
  it.each([
    {
      name: "a discovery Run's stamp",
      holder: {
        purpose: "mail_discovery",
        status: "completed",
        emailStatus: "pending",
      },
      legacyReceipt: false,
    },
    {
      name: "a retired Mail import, from a preparation recorded without observations",
      holder: {
        purpose: "mail_import",
        status: "needs_review",
        emailStatus: "unsettled",
        retired: true,
      },
      legacyReceipt: true,
    },
  ] as const)(
    "imports a retained Email carrying $name and keeps the stamp",
    async ({ holder, legacyReceipt }) => {
      let owner: Awaited<ReturnType<typeof holdEmail>> | undefined;
      let source: ConfirmationSource | undefined;
      const { prepared, prepareInput, committed } = await importConfirmation(
        false,
        {
          beforePrepare: async (confirmation) => {
            source = confirmation;
            owner = await holdEmail(confirmation, holder);
          },
          beforeCommit: async () => {
            const stored = await getDb(ctx.db)
              .select({ id: runOperation.id, result: runOperation.result })
              .from(runOperation)
              .where(eq(runOperation.operationId, "prepare:syn-100"));
            // The server's observation is stored for commit and never returned.
            expect(stored[0]?.result).toMatchObject({
              sourceOwnerObservations: [
                { parentOrderMailId: source!.mail.id, holder: null },
              ],
            });
            if (legacyReceipt)
              await getDb(ctx.db)
                .update(runOperation)
                .set({
                  result: sql`${runOperation.result} - 'sourceOwnerObservations'`,
                })
                .where(eq(runOperation.id, stored[0]!.id));
          },
        },
      );
      expect(committed.items[0]?.purchaseId).toBeTruthy();
      expect(await emailOwnership(source!)).toEqual({
        runId: owner!.id,
        status: "completed",
      });
      expect(
        await getDb(ctx.db)
          .select({ id: runOperation.id })
          .from(runOperation)
          .where(eq(runOperation.kind, "mail_source_transfer")),
      ).toEqual([]);
      const status = await purchaseImportOperationStatus(
        ctx.db,
        {
          _runExecution: {
            run: prepared.runId,
            operationId: "prepare:syn-100",
          },
        },
        ctx.actor,
      );
      expect(status.result).toEqual(prepared);
      await expect(
        preparePurchaseImport(ctx.db, prepareInput, ctx.actor),
      ).resolves.toEqual(prepared);
    },
  );

  // A Mail import that claimed the Email after prepare keeps it: the commit
  // writes nothing, and it and a fresh prepare both name the holder.
  it.each(["running", "failed"] as const)(
    "refuses a retained Email held by a %s Mail import, at commit and at prepare",
    async (status) => {
      let owner: Awaited<ReturnType<typeof holdEmail>> | undefined;
      let held:
        | (ConfirmationSource & {
            prepareInput: Parameters<typeof preparePurchaseImport>[1];
            runId: Awaited<ReturnType<typeof preparePurchaseImport>>["runId"];
          })
        | undefined;
      await expect(
        importConfirmation(false, {
          beforeCommit: async (confirmation) => {
            held = confirmation;
            owner = await holdEmail(confirmation, {
              purpose: "mail_import",
              status,
              emailStatus: "researching",
            });
            if (status === "failed") {
              const ownerId = owner.id;
              await seedPass(ctx.db, {
                name: "run.execute",
                key: ownerId,
                runId: ownerId,
              });
              await claimPassFixture(ctx.db, {
                name: "run.execute",
                key: ownerId,
              });
            }
            expect(
              (await readMail(ctx.db, confirmation.mail, ctx.actor)).heldBy,
            ).toEqual({ run: owner.shortcode, status });
          },
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        reason: "MAIL_SOURCE_HELD_BY_RUN",
        message: expect.stringContaining(`(${status})`),
      });
      expect(
        await getDb(ctx.db).select({ id: purchase.id }).from(purchase),
      ).toEqual([]);
      expect(await emailOwnership(held!)).toEqual({
        runId: owner!.id,
        status: "researching",
      });
      await expect(
        preparePurchaseImport(
          ctx.db,
          {
            ...held!.prepareInput,
            _runExecution: {
              run: held!.runId,
              operationId: "prepare:syn-100-again",
              itemOperationIds: ["prepare-item:syn-100-again"],
            },
            orders: held!.prepareInput.orders.map((order) => ({
              ...order,
              itemOperationId: "prepare-item:syn-100-again",
            })),
          },
          ctx.actor,
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        reason: "MAIL_SOURCE_HELD_BY_RUN",
        message: expect.stringContaining(`${owner!.shortcode} (${status})`),
      });
    },
  );

  // The prepare/commit exception flow carries unpriced itemization lines too.
  it("prepares and commits a total-only confirmation as its total beside an unpriced item", async () => {
    const { prepared, committed } = await importConfirmation(true);
    expect(prepared.orders[0]?.lines[0]?.amount).toBeNull();
    const purchaseId = committed.items[0]?.purchaseId;
    expect(purchaseId).toBeTruthy();
    const rows = await getDb(ctx.db)
      .select({ cost: expenseCostDollarsSql(), lineBasis: expense.lineBasis })
      .from(expense)
      .innerJoin(purchase, eq(purchase.id, expense.purchaseId))
      .where(eq(purchase.shortcode, purchaseId!));
    expect(rows).toEqual(
      expect.arrayContaining([
        { cost: 18.5, lineBasis: "allocation" },
        { cost: null, lineBasis: "item_line" },
      ]),
    );
    expect(rows).toHaveLength(2);
  });

  // A completed prepare replays its recorded result even after its Email was
  // later excluded or resolved, so a caller retrying a lost response recovers.
  it("replays a completed prepare after its Email stops being importable", async () => {
    const { mail, prepareInput, prepared } = await importConfirmation();
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "excluded" })
      .where(eq(emailTable.messageId, mail.messageId));

    await expect(
      preparePurchaseImport(ctx.db, prepareInput, ctx.actor),
    ).resolves.toEqual(prepared);
  });

  // A retried coordinator re-prepares under a new operation id: identical
  // items read back their preparation instead of a unique-index 500.
  it("reads back a preparation a new prepare operation repeats and refuses changed items as a conflict", async () => {
    const { prepareInput, prepared } = await importConfirmation();
    const repeat = {
      ...prepareInput,
      _runExecution: {
        ...prepareInput._runExecution,
        run: prepared.runId,
        operationId: "prepare:syn-100-retry",
      },
    };
    await expect(
      preparePurchaseImport(ctx.db, repeat, ctx.actor),
    ).resolves.toEqual(prepared);

    await expect(
      preparePurchaseImport(
        ctx.db,
        {
          ...repeat,
          _runExecution: {
            ...repeat._runExecution,
            operationId: "prepare:syn-100-changed",
          },
          orders: [
            { ...prepareInput.orders[0]!, extractionRevision: "synthetic@2" },
          ],
        },
        ctx.actor,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      reason: "PURCHASE_IMPORT_ITEM_PREPARED",
      message: expect.stringContaining("prepare:syn-100"),
    });
  });

  it("links a shipment Email to an existing Purchase without new Expenses, idempotently", async () => {
    const { party, committed } = await importConfirmation();
    const purchaseId = committed.items[0]!.purchaseId!;
    const shipment = await retainedMail(
      party.id,
      "shipment-1",
      "Order SYN-100 has shipped",
      "c",
    );
    const expensesBefore = await getDb(ctx.db)
      .select({ id: expense.id })
      .from(expense);

    const input = {
      mailboxId,
      messageId: shipment.messageId,
      checksum: shipment.rawChecksum,
      disposition: {
        kind: "linked" as const,
        purchaseIds: [purchaseId],
        event: "shipped" as const,
      },
    };
    const first = await resolveMail(ctx.db, input, ctx.actor);
    const replay = await resolveMail(ctx.db, input, ctx.actor);
    expect(replay).toEqual(first);
    expect(first).toMatchObject({
      status: "completed",
      purchaseIds: [purchaseId],
    });

    const events = await getDb(ctx.db)
      .select({ event: orderMailEvent.event })
      .from(orderMailEvent)
      .where(eq(orderMailEvent.orderMailId, shipment.id));
    expect(events).toEqual([{ event: "shipped" }]);
    expect(
      await getDb(ctx.db).select({ id: expense.id }).from(expense),
    ).toEqual(expensesBefore);
  });

  // An order with no order id cannot converge by (Vendor, order id); without
  // a target, importing an Email already linked to its Purchase would book
  // that order a second time.
  it("imports a no-order-id Email into the one Purchase it is already linked to", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor, {
      vendor: { name: "Synthetic seed shop", website: "https://shop.example" },
    });
    const existing = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: parseEntityId("vendor", vendor.id),
      date: "2026-09-20",
      statedTotal: moneyToMinor(18.5),
    });
    const mail = await retainedMail(
      party.id,
      "orderless-receipt",
      "Thanks for your order: Synthetic seed packet $18.50",
      "e",
    );
    await resolveMail(
      ctx.db,
      {
        mailboxId,
        messageId: mail.messageId,
        checksum: mail.rawChecksum,
        disposition: {
          kind: "linked",
          purchaseIds: [parseShortcodeFor("purchase", existing.shortcode)],
          event: "confirmation",
        },
      },
      ctx.actor,
    );
    const prepared = await preparePurchaseImport(
      ctx.db,
      {
        _runExecution: {
          operationId: "prepare:orderless",
          itemOperationIds: ["prepare-item:orderless"],
        },
        orders: [
          {
            vendorId: vendor.shortcode,
            stableOrderId: "orderless",
            itemOperationId: "prepare-item:orderless",
            source: {
              kind: "mail_message",
              externalKey: `gmail:${mailboxId}:${mail.messageId}`,
              checksum: mail.rawChecksum,
            },
            evidenceChecksum: mail.rawChecksum,
            extractionRevision: "synthetic@1",
            extraction: {
              status: "ready",
              candidate: {
                orderId: null,
                orderedAt: "2026-09-20",
                merchant: "Synthetic seed shop",
                currency: "USD",
                printedGrandTotal: 18.5,
                lines: [
                  {
                    title: "Synthetic seed packet",
                    amount: 18.5,
                    lineKind: "principal",
                  },
                ],
                payments: [],
                allShipmentsDelivered: false,
              },
            },
            lineIds: ["orderless:line-1"],
            primaryDocumentImageId: null,
            screenshotImageId: null,
          },
        ],
      },
      ctx.actor,
    );
    expect(prepared.orders[0]?.targetPurchaseId).toBe(existing.shortcode);
    await commitPurchaseImport(
      ctx.db,
      {
        _runExecution: { run: prepared.runId, operationId: "commit:orderless" },
        prepareOperationId: "prepare:orderless",
        defaultTrade: "other",
        resolutions: [
          {
            stableOrderId: "orderless",
            stableLineId: "orderless:line-1",
            resolution: { kind: "new" },
          },
        ],
      },
      ctx.actor,
    );
    const booked = await getDb(ctx.db)
      .select({ purchase: purchase.shortcode, cost: expenseCostDollarsSql() })
      .from(purchase)
      .leftJoin(expense, eq(expense.purchaseId, purchase.id))
      .where(eq(purchase.vendorId, parseEntityId("vendor", vendor.id)));
    expect(booked).toEqual([{ purchase: existing.shortcode, cost: 18.5 }]);
    // Different originals without printed order ids must not become one order,
    // while new request handles for the same original must preserve identity.
    const importReceipt = async (original: string, request: string) =>
      memberImport(ctx.db, ctx.actor, {
        key: request,
        orders: [
          {
            stableOrderId: request,
            vendorId: vendor.shortcode,
            source: {
              kind: "vendor_export",
              externalKey: `synthetic:orderless:${original}`,
              checksum: "f".repeat(64),
            },
            extraction: {
              status: "ready",
              candidate: {
                orderId: null,
                orderedAt: "2026-09-20",
                merchant: "Synthetic seed shop",
                currency: "USD",
                printedGrandTotal: 10,
                lines: [
                  {
                    title: "Synthetic service",
                    amount: 10,
                    lineKind: "principal",
                  },
                ],
                payments: [],
              },
            },
            resolutions: [{ kind: "expense_only" }],
          },
        ],
      });
    const firstReceipt = await importReceipt("first", "first-receipt");
    const secondReceipt = await importReceipt("second", "second-receipt");
    expect(secondReceipt.committed.items[0]?.purchaseId).toBeTruthy();
    expect(secondReceipt.committed.items[0]?.purchaseId).not.toBe(
      firstReceipt.committed.items[0]?.purchaseId,
    );
    const replay = await importReceipt("first", "same-receipt-new-handles");
    expect(replay.committed.items[0]?.purchaseId).toBe(
      firstReceipt.committed.items[0]?.purchaseId,
    );
    expect(
      await getDb(ctx.db)
        .select({ id: purchase.id })
        .from(purchase)
        .where(eq(purchase.vendorId, vendor.id)),
    ).toHaveLength(3);
  });

  it("refuses a changed Email and disposes of an unrelated one", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor, {
      vendor: {
        name: "Synthetic garden shop",
        website: "https://shop.example",
      },
    });
    const newsletter = await retainedMail(
      party.id,
      "newsletter-1",
      "Synthetic newsletter with no purchase",
      "d",
    );
    await expect(
      resolveMail(
        ctx.db,
        {
          mailboxId,
          messageId: newsletter.messageId,
          checksum: "e".repeat(64),
          disposition: { kind: "unrelated", reason: "Marketing only" },
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/changed/i);

    const resolved = await resolveMail(
      ctx.db,
      {
        mailboxId,
        messageId: newsletter.messageId,
        checksum: newsletter.rawChecksum,
        disposition: { kind: "unrelated", reason: "Marketing only" },
      },
      ctx.actor,
    );
    expect(resolved).toMatchObject({ status: "completed", purchaseIds: [] });
    // Content disposal preserves the original's identity and checksum.
    const [cleared] = await getDb(ctx.db)
      .select()
      .from(orderMail)
      .where(eq(orderMail.id, newsletter.id));
    expect(cleared).toMatchObject({
      id: newsletter.id,
      rawChecksum: newsletter.rawChecksum,
      content: { snippet: null, bodyText: null, bodyHtml: null },
    });
    const [message] = await getDb(ctx.db)
      .select({
        classification: emailTable.classification,
        orderMailId: emailTable.orderMailId,
      })
      .from(emailTable)
      .where(
        and(
          eq(emailTable.mailboxId, mailboxId),
          eq(emailTable.messageId, newsletter.messageId),
        ),
      );
    expect(message).toEqual({
      classification: "unrelated",
      orderMailId: newsletter.id,
    });
  });
  // Failure: two Emails in different threads carrying one order without an
  // order id, both prepared before either commits, book it twice.
  // Exact verification of an accepted source writes no binding, so it needs
  // no fresh purchaser proof: the sender that proved it may no longer.
  it("uses the standing Vendor Account on own mail and replays its accepted Purchase once", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
      standingMailPurchaser: true,
    });
    const mail = await retainedMail(
      party.id,
      "verified-receipt",
      "Order SYN-VERIFY-1: Synthetic trowel $12.00",
      "7",
    );
    const order = {
      stableOrderId: "verified",
      vendorId: vendor.shortcode,
      source: mailSource(mail),
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: "SYN-VERIFY-1",
          orderedAt: "2026-09-21T12:00:00Z",
          merchant: vendor.name,
          currency: "USD",
          printedGrandTotal: 12,
          lines: [
            {
              title: "Synthetic trowel",
              amount: 12,
              lineKind: "principal" as const,
            },
          ],
          payments: [],
          allShipmentsDelivered: false,
        },
      },
    };
    const first = await memberImport(ctx.db, ctx.actor, {
      key: "verified-first",
      orders: [order],
      defaultTrade: "other",
    });
    const [saved] = await getDb(ctx.db)
      .select()
      .from(purchase)
      .where(eq(purchase.shortcode, first.committed.items[0]!.purchaseId!));
    expect(saved?.vendorAccountId).toBe(account.id);
    const receipts = () =>
      getDb(ctx.db)
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entityId, saved!.id),
            sql`${auditLog.provenance}->>'rule' = 'standing-vendor-purchaser'`,
          ),
        );
    expect(await receipts()).toHaveLength(1);
    const { householdWrite } = await import("~/server/kernel/api");
    const { withKernelApply } =
      await import("~/server/db/kernel-apply-context");
    await householdWrite(ctx.db, (tx) =>
      withKernelApply(null, async () => {
        await getDb(tx).execute(
          sql`UPDATE "Vendor" SET website = 'https://elsewhere.example', "orderEmailSenders" = '{}', "orderEmailSenderPolicies" = '{}'::jsonb WHERE id = ${vendor.id}::uuid`,
        );
      }),
    );
    const again = await memberImport(ctx.db, ctx.actor, {
      key: "verified-again",
      orders: [order],
      defaultTrade: "other",
    });
    expect(again.committed.items[0]).toMatchObject({
      outcome: "replayed",
      purchaseId: first.committed.items[0]?.purchaseId,
    });
    expect(await receipts()).toHaveLength(1);
  });

  it("refuses a second commit of an id-less receipt another Email already booked", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor, {
      vendor: { name: "Synthetic bakery" },
    });
    const receipt = (key: string) => ({
      vendorId: vendor.shortcode,
      stableOrderId: key,
      itemOperationId: `item:${key}`,
      evidenceChecksum: "",
      extractionRevision: "synthetic@1",
      extraction: {
        status: "ready" as const,
        candidate: {
          orderId: null,
          orderedAt: "2026-09-20",
          merchant: "Synthetic bakery",
          currency: "USD",
          printedGrandTotal: 14.25,
          lines: [
            {
              title: "Synthetic loaf",
              amount: 9,
              lineKind: "principal" as const,
            },
            {
              title: "Synthetic roll",
              amount: 5.25,
              lineKind: "principal" as const,
            },
          ],
          payments: [],
          allShipmentsDelivered: false,
        },
      },
      lineIds: [`${key}:line-1`, `${key}:line-2`],
      primaryDocumentImageId: null,
      screenshotImageId: null,
    });
    const prepare = async (key: string, digit: string) => {
      const mail = await retainedMail(
        party.id,
        `${key}-receipt`,
        "Synthetic loaf $9.00, Synthetic roll $5.25, total $14.25",
        digit,
      );
      const prepared = await preparePurchaseImport(
        ctx.db,
        {
          _runExecution: { operationId: `prepare:${key}` },
          orders: [
            {
              ...receipt(key),
              evidenceChecksum: mail.rawChecksum,
              source: {
                kind: "mail_message",
                externalKey: `gmail:${mailboxId}:${mail.messageId}`,
                checksum: mail.rawChecksum,
              },
            },
          ],
        },
        ctx.actor,
      );
      return () =>
        commitPurchaseImport(
          ctx.db,
          {
            _runExecution: {
              run: prepared.runId,
              operationId: `commit:${key}`,
            },
            prepareOperationId: `prepare:${key}`,
            defaultTrade: "other",
            resolutions: [1, 2].map((line) => ({
              stableOrderId: key,
              stableLineId: `${key}:line-${line}`,
              resolution: { kind: "expense_only" as const },
            })),
          },
          ctx.actor,
        );
    };
    const first = await prepare("bakery-first", "1");
    const second = await prepare("bakery-second", "2");
    await first();
    await expect(second()).rejects.toMatchObject({
      reason: "ORDER_IDENTITY_CANDIDATE",
      message: expect.stringContaining("line amounts"),
    });
    const booked = await getDb(ctx.db)
      .select({ cost: expenseCostDollarsSql() })
      .from(expense)
      .innerJoin(purchase, eq(purchase.id, expense.purchaseId))
      .where(
        and(
          eq(purchase.vendorId, parseEntityId("vendor", vendor.id)),
          isNull(expense.deletedAt),
        ),
      );
    expect(booked.reduce((total, row) => total + Number(row.cost), 0)).toBe(
      14.25,
    );

    // Two Emails of one id-less $35 order in one batch: neither sees a
    // Purchase yet, so commit compares them with each other.
    const twin = async (key: string, digit: string) => {
      const mail = await retainedMail(
        party.id,
        `${key}-receipt`,
        "Synthetic cake $35.00, total $35.00",
        digit,
      );
      const order = receipt(key);
      return {
        ...order,
        lineIds: [`${key}:line-1`],
        extraction: {
          ...order.extraction,
          candidate: {
            ...order.extraction.candidate,
            orderedAt: "2026-09-24",
            printedGrandTotal: 35,
            lines: [
              {
                title: "Synthetic cake",
                amount: 35,
                lineKind: "principal" as const,
              },
            ],
          },
        },
        evidenceChecksum: mail.rawChecksum,
        source: {
          kind: "mail_message" as const,
          externalKey: `gmail:${mailboxId}:${mail.messageId}`,
          checksum: mail.rawChecksum,
        },
      };
    };
    const pair = [await twin("cake-a", "3"), await twin("cake-b", "4")];
    const batch = await preparePurchaseImport(
      ctx.db,
      { _runExecution: { operationId: "prepare:cake" }, orders: pair },
      ctx.actor,
    );
    await expect(
      commitPurchaseImport(
        ctx.db,
        {
          _runExecution: { run: batch.runId, operationId: "commit:cake" },
          prepareOperationId: "prepare:cake",
          defaultTrade: "other",
          resolutions: pair.map((order) => ({
            stableOrderId: order.stableOrderId,
            stableLineId: order.lineIds[0]!,
            resolution: { kind: "expense_only" as const },
          })),
        },
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "ORDER_IDENTITY_CANDIDATE" });
    expect(
      (
        await getDb(ctx.db)
          .select({ cost: expenseCostDollarsSql() })
          .from(expense)
          .where(isNull(expense.deletedAt))
      ).filter((row) => Number(row.cost) === 35),
    ).toEqual([]);
  });
});

// Ported write-boundary regressions through the member's prepare/commit:
// a Purchase-wide fallback replaces member purpose; an identified incomplete
// order invents spend; a mail import overrides a member's dismissal, links or
// attaches another Email's order, or loses a refund's money.
describe("caller-driven purchase import writes", () => {
  const ctx = withTestDb();

  const candidate = (
    orderId: string | null,
    lines: ExtractedOrderCandidate["lines"],
    overrides: Partial<ExtractedOrderCandidate> = {},
  ): ExtractedOrderCandidate => ({
    orderId,
    orderedAt: "2026-09-01T18:00:00Z",
    merchant: "Synthetic service merchant",
    currency: "USD",
    printedGrandTotal: lines.reduce((sum, line) => sum + (line.amount ?? 0), 0),
    lines,
    payments: [],
    allShipmentsDelivered: false,
    ...overrides,
  });
  const service = (amount = 10, title = "Synthetic service") => ({
    title,
    amount,
    quantity: 1,
    lineKind: "principal" as const,
  });
  const source = (key: string, digit: string) => ({
    kind: "receipt_photo" as const,
    externalKey: `synthetic:${key}`,
    checksum: digit.repeat(64),
  });

  async function purchaseLines(purchaseId: string) {
    return getDb(ctx.db)
      .select({
        name: expense.name,
        cost: expenseCostDollarsSql(),
        trade: expense.trade,
        projectId: expense.projectId,
        productId: expense.productId,
        effectiveTrade: effectiveExpenseTradeSql(),
      })
      .from(expense)
      .where(eq(expense.purchaseId, parseEntityId("purchase", purchaseId)));
  }

  async function purchaseByShortcode(shortcode: string | null | undefined) {
    if (!shortcode) throw new Error("Import wrote no Purchase");
    const [row] = await getDb(ctx.db)
      .select()
      .from(purchase)
      .where(eq(purchase.shortcode, shortcode));
    if (!row) throw new Error("Imported Purchase is missing");
    return row;
  }

  // Without a commit default, purpose inheritance resolves first: a food
  // Product line keeps its household-project purpose, only a still-unassigned
  // principal line gets Other, and a Purchase-wide default is never invented.
  // The order-id gap follows the retained order identity, not the source
  // kind: a retailer order read in a member's own browser still lands in the
  // Research queue when its Purchase loses that id.
  it.each([
    ["vendor_export", "EXAMPLE-ORDER-ID", ["order_id"]],
    ["receipt_photo", null, []],
  ] as const)(
    "expects an order id only for an identified %s order",
    async (kind, orderId, expected) => {
      const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
      const { committed } = await memberImport(ctx.db, ctx.actor, {
        key: `order-id-${kind}`,
        orders: [
          {
            stableOrderId: `order-id-${kind}`,
            vendorId: vendor.shortcode,
            source: { ...source(`order-id-${kind}`, "d"), kind },
            extraction: {
              status: "ready" as const,
              candidate: candidate(orderId, [service(12)]),
            },
          },
        ],
        defaultTrade: "other",
      });
      const saved = await purchaseByShortcode(committed.items[0]?.purchaseId);
      await updatePurchaseEventWhere(
        ctx.db,
        "purchase",
        { orderId: null },
        eq(purchase.id, saved.id),
      );
      const gaps = (await loadDataQualities(ctx.db, "purchase", [saved.id]))
        .get(saved.id)
        ?.gaps.map((gap) => gap.check)
        .filter((check) => check === "order_id");
      expect(gaps).toEqual(expected);
    },
  );

  it("fills unassigned imported lines after resolving Product purpose inheritance", async () => {
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    await insertEntityFixtures(ctx.db, project, "project", [
      {
        shortcode: testShortcode("project", "PRJ-HSHD"),
        name: "Synthetic household purpose",
      },
    ]);
    const [householdProject] = await getDb(ctx.db)
      .select()
      .from(project)
      .where(eq(project.shortcode, testShortcode("project", "PRJ-HSHD")));
    await holdFieldsValues(
      "project",
      { defaultTrade: "building" },
      "update",
    ).settle(ctx.db, ctx.actor, householdProject!.id);
    const [food] = await getDb(ctx.db)
      .select()
      .from(productCategory)
      .where(eq(productCategory.feature, "food"));
    if (!food) throw new Error("Synthetic taxonomy lacks the food feature.");
    const item = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic ingredient",
      brandId: null,
      categoryId: food.id,
    });
    const order = {
      stableOrderId: "mixed-purpose",
      vendorId: vendor.shortcode,
      source: source("mixed-purpose", "c"),
      extraction: {
        status: "ready" as const,
        candidate: candidate("EXAMPLE-MIXED-PURPOSE", [
          service(10, item.name),
          service(4),
          { title: "Printed shipping", amount: 1, lineKind: "shipping" },
        ]),
      },
      resolutions: [
        { kind: "existing" as const, productId: item.shortcode },
        { kind: "expense_only" as const },
      ],
    };
    const { committed } = await memberImport(ctx.db, ctx.actor, {
      key: "mixed-purpose",
      orders: [order],
    });
    const saved = await purchaseByShortcode(committed.items[0]?.purchaseId);
    expect(saved.defaultTrade).toBeNull();
    const lines = await purchaseLines(saved.id);
    expect(lines).toHaveLength(3);
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: item.name,
          cost: 10,
          trade: null,
          productId: item.id,
          effectiveTrade: "building",
        }),
        expect.objectContaining({
          name: "Synthetic service",
          cost: 4,
          trade: "other",
          effectiveTrade: "other",
        }),
        expect.objectContaining({
          name: "Printed shipping",
          cost: 1,
          trade: null,
          effectiveTrade: null,
        }),
      ]),
    );
    expect(await getDb(ctx.db).select().from(inventoryEntry)).toEqual([]);
    // A second member import of the unchanged source replays the source order.
    const replay = await memberImport(ctx.db, ctx.actor, {
      key: "mixed-purpose-again",
      orders: [order],
    });
    expect(replay.committed.items[0]).toMatchObject({
      outcome: "replayed",
      purchaseId: saved.shortcode,
    });
    expect(
      await getDb(ctx.db).select(dollarExpenseColumns()).from(expense),
    ).toHaveLength(3);
  });

  // Regression: every imported line was stored as "materials", so an award
  // ticket's fare and taxes read as physical goods.
  it("stores each extracted line's cost type", async () => {
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const { committed } = await memberImport(ctx.db, ctx.actor, {
      key: "award-ticket",
      orders: [
        {
          stableOrderId: "award-ticket",
          vendorId: vendor.shortcode,
          source: source("award-ticket", "d"),
          extraction: {
            status: "ready" as const,
            candidate: candidate("EXAMPLE-AWARD", [
              { ...service(0, "Synthetic award fare"), costType: "services" },
              {
                title: "Synthetic departure tax",
                amount: 5,
                lineKind: "tax",
                costType: "services",
              },
              { ...service(3, "Synthetic seat upgrade") },
              {
                ...service(4, "Synthetic printed itinerary"),
                costType: "materials",
              },
            ]),
          },
          resolutions: [
            { kind: "expense_only" as const },
            { kind: "expense_only" as const },
            { kind: "expense_only" as const },
          ],
        },
      ],
    });
    const saved = await purchaseByShortcode(committed.items[0]?.purchaseId);
    const lines = await getDb(ctx.db)
      .select({ name: expense.name, costType: expense.costType })
      .from(expense)
      .where(eq(expense.purchaseId, saved.id));
    expect(Object.fromEntries(lines.map((l) => [l.name, l.costType]))).toEqual({
      "Synthetic award fare": "services",
      "Synthetic departure tax": "services",
      // A principal line resolved without a Product is a service unless the
      // extraction stated otherwise.
      "Synthetic seat upgrade": "services",
      "Synthetic printed itinerary": "materials",
    });
  });

  it("imports a supported receipt without inventing purpose or replacing member attribution", async () => {
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const existing = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "EXAMPLE-UNKNOWN-PURPOSE",
      defaultTrade: "other",
    });
    const { committed } = await memberImport(ctx.db, ctx.actor, {
      key: "unknown-purpose",
      orders: [
        {
          stableOrderId: "unknown-purpose",
          vendorId: vendor.shortcode,
          targetPurchaseId: existing.shortcode,
          source: source("unknown-purpose", "a"),
          extraction: {
            status: "ready",
            candidate: candidate("EXAMPLE-UNKNOWN-PURPOSE", [service()]),
          },
        },
      ],
    });
    expect(committed.items[0]?.purchaseId).toBe(existing.shortcode);
    const saved = await purchaseByShortcode(existing.shortcode);
    expect(saved.defaultTrade).toBe("other");
    expect((await purchaseLines(saved.id)).map(({ cost }) => cost)).toEqual([
      10,
    ]);
  });

  // Exact money replay must not erase deliberate Product choices. Binding
  // manual item rows is safe only when each source line has one unclaimed row;
  // duplicated item rows and previously accepted sources require review.
  it.each(["new", "existing", "ambiguous", "source_owned"] as const)(
    "honors %s Product choices on existing itemized spend or returns review",
    async (mode) => {
      const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
      const lines: ExtractedOrderCandidate["lines"] = [
        {
          title: "Synthetic brass trowel",
          amount: 18,
          quantity: 2,
          lineKind: "principal",
        },
        {
          title:
            mode === "ambiguous"
              ? "Synthetic brass trowel"
              : "Synthetic steel fork",
          amount: mode === "ambiguous" ? 18 : 12,
          quantity: 2,
          lineKind: "principal",
        },
        { title: "Synthetic sales tax", amount: 3, lineKind: "tax" },
      ];
      const target = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
        orderId: "SYNTHETIC-ITEMIZED-CHOICES",
        date: "2026-09-01",
        defaultTrade: "other",
      });
      for (const line of lines)
        await createPurchaseEventRecord(ctx.db, "expense", {
          purchaseId: target.id,
          name: line.title,
          cost: nullableWholeCentToMinor(line.amount),
          date: target.date,
          lineKind: line.lineKind,
          lineBasis: "item_line",
          costType: "materials",
          trade: "other",
          projectId: null,
          economicRole: "vendor",
          productId: null,
          productQuantity: null,
        });
      const database = getDb(ctx.db);
      const before = await database
        .select(dollarExpenseColumns())
        .from(expense)
        .orderBy(expense.id);
      if (mode === "source_owned")
        await memberImport(ctx.db, ctx.actor, {
          key: "accepted-itemized-source",
          orders: [
            {
              stableOrderId: "accepted-itemized-source",
              vendorId: vendor.shortcode,
              targetPurchaseId: target.shortcode,
              source: source("accepted-itemized-source", "a"),
              extraction: {
                status: "ready",
                candidate: candidate(target.orderId, lines),
              },
            },
          ],
        });
      const products =
        mode === "existing"
          ? await Promise.all(
              lines
                .slice(0, 2)
                .map((line) =>
                  createProductFixture(
                    ctx.db,
                    makeProductInput({ name: line.title }),
                    ctx.actor,
                  ),
                ),
            )
          : [];
      const resolutions =
        mode === "existing"
          ? products.map((row) => ({
              kind: "existing" as const,
              productId: row.id,
            }))
          : [{ kind: "new" as const }, { kind: "new" as const }];
      const { committed } = await memberImport(ctx.db, ctx.actor, {
        key: "itemized-product-choice",
        orders: [
          {
            stableOrderId: "itemized-product-choice",
            vendorId: vendor.shortcode,
            targetPurchaseId: target.shortcode,
            source: source("itemized-product-choice", "b"),
            extraction: {
              status: "ready",
              candidate: candidate(target.orderId, lines),
            },
            resolutions,
          },
        ],
      });
      const item = committed.items[0];
      const after = await database
        .select(dollarExpenseColumns())
        .from(expense)
        .orderBy(expense.id);
      const needsReview = mode === "ambiguous" || mode === "source_owned";
      expect(item).toMatchObject({
        outcome: needsReview ? "conflict" : "updated",
        purchaseId: target.shortcode,
        findingCount: needsReview ? 1 : 0,
      });
      const principals = after.filter((row) => row.lineKind === "principal");
      expect(
        principals.every(
          (row) => row.productId !== null && row.productQuantity === 2,
        ),
      ).toBe(!needsReview);
      expect(principals.map((row) => row.productQuantity)).toEqual(
        needsReview ? [null, null] : [2, 2],
      );
      expect(
        after.map(
          ({
            productId: _productId,
            productQuantity: _quantity,
            updatedAt: _updatedAt,
            ...row
          }) => row,
        ),
      ).toEqual(
        before.map(
          ({
            productId: _productId,
            productQuantity: _quantity,
            updatedAt: _updatedAt,
            ...row
          }) => row,
        ),
      );
      const { acceptedOrderLinesSql } =
        await import("~/server/domains/purchase-import/repo/accepted-order-read");
      const bound = await database.execute<{
        lineIndex: number;
        productId: string;
      }>(sql`
        SELECT accepted."lineIndex", accepted."productId" FROM ${acceptedOrderLinesSql} accepted
        INNER JOIN ${sourceOrderObservation} observation ON observation.id = accepted."sourceOrderId"
        WHERE observation."sourceExternalKey" = ${source("itemized-product-choice", "b").externalKey}
          AND accepted."productId" IS NOT NULL`);
      const bindings = bound.rows;
      expect(bindings).toHaveLength(needsReview ? 0 : 2);
      expect(bindings.map((row) => row.lineIndex).sort()).toEqual(
        needsReview ? [] : [0, 1],
      );
      expect(bindings.map((row) => row.productId).sort()).toEqual(
        principals
          .flatMap((row) => (row.productId ? [row.productId] : []))
          .sort(),
      );
      expect(await database.select().from(product)).toHaveLength(
        needsReview ? 0 : 2,
      );
      expect(await database.select().from(runFinding)).toHaveLength(
        needsReview ? 1 : 0,
      );
      expect(await database.select().from(inventoryEntry)).toHaveLength(0);
    },
  );

  // A null Purchase trade can intentionally inherit a selected Project or
  // line purpose. The member's import default must not override that
  // selection, nor an assigned Purchase trade; it fills only a new or
  // genuinely unassigned Purchase.
  it.each([
    "purchase_project",
    "line_project",
    "line_trade",
    "assigned_purchase",
    "unassigned_purchase",
    "new_purchase",
  ] as const)(
    "fills Other only without member purpose: %s",
    async (selection) => {
      const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
      const parentProject = await insertFieldsFixture(ctx.db, "project", {
        name: "Synthetic purpose parent",
        defaultTrade: "plumbing",
      });
      const selectedProject = await insertWithShortcode(ctx.db, "project", {
        name: "Synthetic purpose child",
        parentProjectId: parentProject.id,
      });
      const existing =
        selection === "new_purchase"
          ? undefined
          : await createPurchaseEventRecord(ctx.db, "purchase", {
              vendorId: vendor.id,
              orderId: "EXAMPLE-MEMBER-PURPOSE",
              date: "2026-09-01",
              defaultTrade:
                selection === "assigned_purchase" ? "plumbing" : null,
              defaultProjectId:
                selection === "purchase_project" ? selectedProject.id : null,
            });
      if (
        existing &&
        (selection === "line_project" || selection === "line_trade")
      )
        await createPurchaseEventRecord(ctx.db, "expense", {
          purchaseId: existing.id,
          name: "Synthetic service",
          date: "2026-09-01",
          cost: 1000n,
          costType: "materials",
          lineKind: "principal",
          lineBasis: "item_line",
          trade: selection === "line_trade" ? "plumbing" : null,
          projectId: selection === "line_project" ? selectedProject.id : null,
        });
      const order = {
        stableOrderId: "member-purpose",
        vendorId: vendor.shortcode,
        targetPurchaseId: existing?.shortcode,
        source: source("member-purpose", "b"),
        extraction: {
          status: "ready" as const,
          candidate: candidate("EXAMPLE-MEMBER-PURPOSE", [service()]),
        },
      };
      const { committed } = await memberImport(ctx.db, ctx.actor, {
        key: "member-purpose",
        orders: [order],
        defaultTrade: "other",
      });
      const saved = await purchaseByShortcode(committed.items[0]?.purchaseId);
      const hasMemberPurpose =
        selection !== "unassigned_purchase" && selection !== "new_purchase";
      expect(saved).toMatchObject({
        id: existing?.id ?? saved.id,
        defaultTrade:
          selection === "assigned_purchase"
            ? "plumbing"
            : hasMemberPurpose
              ? null
              : "other",
        defaultProjectId:
          selection === "purchase_project" ? selectedProject.id : null,
      });
      expect(await purchaseLines(saved.id)).toEqual([
        expect.objectContaining({
          cost: 10,
          trade: selection === "line_trade" ? "plumbing" : null,
          projectId: selection === "line_project" ? selectedProject.id : null,
          effectiveTrade: hasMemberPurpose ? "plumbing" : "other",
        }),
      ]);
      const replay = await memberImport(ctx.db, ctx.actor, {
        key: "member-purpose-again",
        orders: [order],
        defaultTrade: "other",
      });
      expect(replay.committed.items[0]).toMatchObject({
        outcome: "replayed",
        purchaseId: saved.shortcode,
      });
    },
  );

  it.each(["USD", null, "CAD", "CAD-mismatch"])(
    "keeps an identified incomplete order in %s unknown, then improves it without invented spend",
    async (currency) => {
      const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
      const shipment = candidate("EXAMPLE-101", [], {
        orderedAt: currency === "USD" ? null : "2026-09-01T18:00:00Z",
        currency: currency === "CAD-mismatch" ? "CAD" : currency,
        printedGrandTotal: currency === "USD" ? null : 24,
        payments: currency === "USD" ? [] : [{ amount: 24 }],
      });
      const first = await memberImport(ctx.db, ctx.actor, {
        key: "incomplete-shipment",
        orders: [
          {
            stableOrderId: "incomplete-shipment",
            vendorId: vendor.shortcode,
            source: source("shipment", "a"),
            extraction:
              currency === "CAD-mismatch"
                ? {
                    status: "needs_review",
                    reason: "sum_mismatch",
                    detail: "The foreign-unit total differs from priced lines.",
                    candidate: shipment,
                  }
                : { status: "ready", candidate: shipment },
          },
        ],
      });
      const saved = await purchaseByShortcode(
        first.committed.items[0]?.purchaseId,
      );
      expect(saved).toMatchObject({
        date: currency === "USD" ? null : "2026-09-01",
        statedTotal: null,
      });
      expect(
        await getDb(ctx.db)
          .select()
          .from(purchasePaymentEvidence)
          .where(eq(purchasePaymentEvidence.purchaseId, saved.id)),
      ).toEqual([]);
      expect(await purchaseLines(saved.id)).toEqual([]);
      let manualBindingWrites = 0;
      if (currency === "CAD-mismatch") {
        const db = getDb(ctx.db);
        const [owner] = await db
          .select()
          .from(recordKey)
          .where(eq(recordKey.entityId, saved.id));
        if (!owner) throw new Error("Synthetic Purchase has no owner");
        const scope = { kind: owner.scopeKind, key: owner.scopeKey };
        const [snapshot] = await db
          .insert(manualEntry)
          .values({
            entity: "purchase",
            userId: ctx.actor.userId,
            payload: {
              purchaseEvent: scope.key,
              acceptedScope: scope,
              table: "Purchase",
              naturalKey: owner.naturalKey,
              values: { date: saved.date },
            },
          })
          .returning({ id: manualEntry.id });
        if (!snapshot) throw new Error("Synthetic snapshot missing");
        const fact = { kind: "manualEntry", id: snapshot.id };
        await db.insert(factKey).values({
          factKind: fact.kind,
          factId: fact.id,
          key: `purchaseEvent:${scope.key}`,
        });
        await db.insert(evidenceBinding).values(
          (["baseline", "proven"] as const).map((basis) => ({
            basis,
            factId: fact.id,
            factKind: fact.kind,
            scopeKind: scope.kind,
            scopeKey: scope.key,
            eventKey: saved.id,
          })),
        );
        const { registry } = await productionKernel();
        const countManualBindingWrites = async () => {
          const [preview] = await computeBatch(
            repositoryQueries(ctx.db),
            registry,
            registry.reconcilers.get(scope.kind)!,
            [scope],
            { db: ctx.db, locked: false, hideBaseline: true },
          );
          if (!preview?.desired)
            throw new Error("Synthetic order preview failed");
          const plan = difference(preview, { releaseBaseline: true });
          return [...plan.bindingsAdd, ...plan.bindingsRemove].filter(
            (binding) => binding.fact.id === fact.id,
          ).length;
        };
        manualBindingWrites += await countManualBindingWrites();
        await db
          .delete(evidenceBinding)
          .where(
            and(
              eq(evidenceBinding.factId, fact.id),
              eq(evidenceBinding.basis, "proven"),
            ),
          );
        manualBindingWrites += await countManualBindingWrites();
        await db
          .delete(evidenceBinding)
          .where(eq(evidenceBinding.factId, fact.id));
        await db.delete(factKey).where(eq(factKey.factId, fact.id));
        await db.delete(manualEntry).where(eq(manualEntry.id, fact.id));
      }
      expect(manualBindingWrites).toBe(0);
      const confirmation = {
        stableOrderId: "incomplete-confirmation",
        vendorId: vendor.shortcode,
        source: source("confirmation", "b"),
        extraction: {
          status: "ready" as const,
          candidate: candidate("EXAMPLE-101", [
            service(24, "Workshop admission"),
          ]),
        },
      };
      const improved = await memberImport(ctx.db, ctx.actor, {
        key: "incomplete-confirmation",
        orders: [confirmation],
        defaultTrade: "other",
      });
      expect(improved.committed.items[0]?.purchaseId).toBe(saved.shortcode);
      await memberImport(ctx.db, ctx.actor, {
        key: "incomplete-confirmation-again",
        orders: [confirmation],
        defaultTrade: "other",
      });
      expect(await purchaseByShortcode(saved.shortcode)).toMatchObject({
        date: "2026-09-01",
        statedTotal: 2400n,
      });
      expect(
        (await purchaseLines(saved.id)).map(({ cost, productId }) => ({
          cost,
          productId,
        })),
      ).toEqual([{ cost: 24, productId: null }]);
    },
  );

  async function retainedOrderMail(partyId: LedgerPartyId, messageId: string) {
    return retainedMailFixture(ctx.db, {
      ledgerPartyId: partyId,
      messageId,
      checksum: await sha256Hex(messageId),
      mailboxId,
    });
  }

  async function existingServiceOrder(vendorId: VendorId) {
    const existing = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId,
      orderId: "ORDER-ONE",
    });
    await createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId: existing.id,
      name: "Synthetic annual service",
      trade: "other",
      costType: "services",
      date: "2026-10-01",
      cost: 1000n,
      lineKind: "principal",
    });
    return existing;
  }

  async function historicalEvent(mailId: string) {
    const [event] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: mailId,
        sourceKey: "synthetic-historical-event",
        event: "placed",
        orderId: "ORDER-ONE",
        payload: {},
      })
      .returning();
    if (!event) throw new Error("Synthetic event missing");
    return event;
  }

  it("links refund provenance without changing money", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const existing = await existingServiceOrder(vendor.id);
    const mail = await retainedOrderMail(party.id, "refund-notice");
    await historicalEvent(mail.id);
    await expect(
      resolveMail(
        ctx.db,
        {
          mailboxId,
          messageId: mail.messageId,
          checksum: mail.rawChecksum,
          disposition: {
            kind: "linked",
            purchaseIds: [existing.shortcode],
            event: "refunded",
          },
        },
        ctx.actor,
      ),
    ).resolves.toMatchObject({ purchaseIds: [existing.shortcode] });
    expect(
      (await getDb(ctx.db).select(dollarExpenseColumns()).from(expense)).map(
        ({ cost }) => cost,
      ),
    ).toEqual([10]);
    expect(
      (await getDb(ctx.db).select().from(orderMailEvent)).some(
        (row) => row.event === "refunded",
      ),
    ).toBe(true);
    expect(
      await getDb(ctx.db)
        .select({
          decision: orderMailCandidateDecision.decision,
          purchaseId: orderMailCandidateDecision.purchaseId,
        })
        .from(orderMailCandidateDecision),
    ).toEqual([{ decision: "linked", purchaseId: existing.id }]);
  });

  it("refuses a refund link over the member's dismissal of that Email", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const existing = await existingServiceOrder(vendor.id);
    const mail = await retainedOrderMail(party.id, "dismissed-refund");
    const event = await historicalEvent(mail.id);
    await seedEmailLinkDecision(ctx.db, {
      eventId: event.id,
      purchaseId: existing.id,
      decision: "dismissed",
      evidenceChecksum: mail.rawChecksum,
      decidedByUserId: ctx.actor.userId,
    });
    await expect(
      resolveMail(
        ctx.db,
        {
          mailboxId,
          messageId: mail.messageId,
          checksum: mail.rawChecksum,
          disposition: {
            kind: "linked",
            purchaseIds: [existing.shortcode],
            event: "refunded",
          },
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/dismissed/);
    expect(
      (await getDb(ctx.db).select(dollarExpenseColumns()).from(expense)).map(
        ({ cost }) => cost,
      ),
    ).toEqual([10]);
    expect(
      (await getDb(ctx.db).select().from(orderMailEvent)).map(
        ({ event }) => event,
      ),
    ).toEqual(["placed"]);
    expect(
      (await getDb(ctx.db).select().from(orderMailCandidateDecision)).map(
        ({ decision }) => decision,
      ),
    ).toEqual(["dismissed"]);
  });

  it("preserves historical dismissal when the writer would find a known order without an explicit purchaseRef", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const existing = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "ORDER-ONE",
    });
    const mail = await retainedOrderMail(party.id, "dismissed-order");
    const event = await historicalEvent(mail.id);
    await seedEmailLinkDecision(ctx.db, {
      eventId: event.id,
      purchaseId: existing.id,
      decision: "dismissed",
      evidenceChecksum: mail.rawChecksum,
      decidedByUserId: ctx.actor.userId,
    });
    const { commit } = await prepareMemberImport(ctx.db, ctx.actor, {
      key: "dismissed-order",
      orders: [
        {
          stableOrderId: "dismissed-order",
          vendorId: vendor.shortcode,
          source: mailSource(mail),
          extraction: {
            status: "ready",
            candidate: candidate("ORDER-ONE", [service()]),
          },
        },
      ],
      defaultTrade: "other",
    });
    await expect(commit()).rejects.toThrow(/dismissed/i);
    expect(
      await getDb(ctx.db).select(dollarExpenseColumns()).from(expense),
    ).toEqual([]);
    expect(await getDb(ctx.db).select().from(importSourceClaim)).toEqual([]);
    expect(
      (await getDb(ctx.db).select().from(orderMailCandidateDecision)).map(
        ({ decision }) => decision,
      ),
    ).toEqual(["dismissed"]);
  });

  it("attaches only the imported original; a same-order Email links automatically without its attachments", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const mail = await retainedOrderMail(party.id, "imported-original");
    const otherMail = await retainedOrderMail(
      party.id,
      "unimported-same-order",
    );
    const [otherEvent] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: otherMail.id,
        event: "confirmation",
        orderId: "ORDER-ONE",
        sourceKey: "synthetic-unimported-order",
        payload: {},
      })
      .returning();
    if (!otherEvent) throw new Error("Synthetic unimported event missing");
    const [importedImage, otherImage] = await Promise.all(
      ["imported", "unimported"].map((name) =>
        insertWithShortcode(ctx.db, "image", {
          key: `images/synthetic-${name}.pdf`,
          filename: `synthetic-${name}.pdf`,
          contentType: "application/pdf",
          size: 100,
          status: "UPLOADED",
          sha256: "a".repeat(64),
        }),
      ),
    );
    if (!importedImage || !otherImage)
      throw new Error("Synthetic original images missing");
    await getDb(ctx.db)
      .insert(orderMailAttachment)
      .values(
        [
          { owner: mail, image: importedImage },
          { owner: otherMail, image: otherImage },
        ].map(({ owner, image }) => ({
          orderMailId: owner.id,
          providerAttachmentId: `synthetic-${image.filename}`,
          filename: image.filename,
          mimeType: "application/pdf",
          checksum: image.sha256!,
          imageId: image.id,
        })),
      );
    const { commitInput } = await prepareMemberImport(ctx.db, ctx.actor, {
      key: "imported-original",
      orders: [
        {
          stableOrderId: "imported-original",
          vendorId: vendor.shortcode,
          source: mailSource(mail),
          extraction: {
            status: "ready",
            candidate: candidate("ORDER-ONE", [service()]),
          },
        },
      ],
      defaultTrade: "other",
    });
    const decisionPort: DecisionPort = vi.fn<DecisionPort>(async () => ({
      answers: {
        selection: {
          type: "choice",
          choice: "c0",
          confidence: 0.98,
          probabilities: { c0: 0.98, c1: 0.01, c2: 0.01 },
        },
      },
    }));
    const committed = await commitPurchaseImport(
      ctx.db,
      commitInput,
      ctx.actor,
      decisionPort,
    );
    expect(
      await commitPurchaseImport(ctx.db, commitInput, ctx.actor, decisionPort),
    ).toEqual(committed);
    expect(decisionPort).toHaveBeenCalledOnce();
    expect(committed.items).toHaveLength(1);
    const attached = await getDb(ctx.db).select().from(entityAttachment);
    expect(attached.map(({ imageId }) => imageId)).toEqual([importedImage.id]);
    const decisions = await getDb(ctx.db)
      .select()
      .from(orderMailCandidateDecision);
    expect(decisions).toHaveLength(1);
    // The exact-order relationship is derived; it must be visible through the
    // shared Email read without importing the other original's attachments.
    const [otherEmail] = await getDb(ctx.db)
      .select({ id: emailTable.id })
      .from(emailTable)
      .where(eq(emailTable.orderMailId, otherMail.id));
    if (!otherEmail) throw new Error("Synthetic Email missing");
    expect(
      await readEmailPurchaseEvidence(ctx.db, [otherEmail.id], null),
    ).toEqual([
      expect.objectContaining({
        eventId: otherEvent.id,
        kind: "linked",
        proposedBy: "heuristic",
      }),
    ]);
    expect(
      await getDb(ctx.db).select().from(sourceOrderObservation),
    ).toHaveLength(1);
  });

  it("keeps a prepared file import retryable through busy admission and stale expiry", async () => {
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const prepared = await prepareMemberImport(ctx.db, ctx.actor, {
      key: "busy-retry",
      orders: [
        {
          stableOrderId: "busy-retry",
          vendorId: vendor.shortcode,
          source: source("busy-retry", "b"),
          extraction: {
            status: "ready",
            candidate: candidate("BUSY-RETRY", [service()]),
          },
        },
      ],
      defaultTrade: "other",
    });
    await withTransactionDatabase(ctx.db, async (holder) => {
      await enterHouseholdGate(holder);
      await expect(prepared.commit()).rejects.toMatchObject({
        reason: "IMPORT_WRITE_BUSY",
      });
    });
    expect(
      await expireStaleRuns(ctx.db, new Date(Date.now() + 3 * 60 * 60_000)),
    ).toMatchObject({ expired: 0 });
    const held = Promise.withResolvers<void>();
    const routine = withTransactionDatabase(ctx.db, async (holder) => {
      // A caller may already have armed its longer page timer.
      await repositoryQueries(holder).execute(
        sql`SELECT set_config('transaction_timeout', '22000', true)`,
      );
      await enterHouseholdGate(holder, "queued");
      held.resolve();
      await repositoryQueries(holder).execute(sql`SELECT pg_sleep(3)`);
    });
    await held.promise;
    const [committed] = await Promise.all([
      prepared.commit(),
      expect(routine).rejects.toThrow(/query|timeout|connection/i),
    ]);
    expect(committed.items[0]?.outcome).toBe("created");
    await expect(prepared.commit()).resolves.toEqual(committed);
  });

  it.each(["cancel", "expire"] as const)(
    "fences a cached commit after %s during attachment preparation without changing committed money",
    async (transition) => {
      const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
      const previous = await memberImport(ctx.db, ctx.actor, {
        key: "retained-money",
        orders: [
          {
            stableOrderId: "retained-money",
            vendorId: vendor.shortcode,
            source: source("retained-money", "b"),
            extraction: {
              status: "ready",
              candidate: candidate("RETAINED-MONEY", [service(12)]),
            },
          },
        ],
        defaultTrade: "other",
      });
      const beforePurchases = await getDb(ctx.db).select().from(purchase);
      const beforeExpenses = await getDb(ctx.db)
        .select(dollarExpenseColumns())
        .from(expense);
      const mail = await retainedOrderMail(party.id, `terminal-${transition}`);
      const image = await insertWithShortcode(ctx.db, "image", {
        key: `images/synthetic-${transition}.pdf`,
        filename: `synthetic-${transition}.pdf`,
        contentType: "application/pdf",
        size: 100,
        status: "UPLOADED",
        sha256: "a".repeat(64),
      });
      await getDb(ctx.db)
        .insert(orderMailAttachment)
        .values({
          orderMailId: mail.id,
          providerAttachmentId: `synthetic-${transition}`,
          filename: image.filename,
          mimeType: "application/pdf",
          checksum: image.sha256!,
          imageId: image.id,
        });
      const { prepared, commitInput } = await prepareMemberImport(
        ctx.db,
        ctx.actor,
        {
          key: `terminal-${transition}`,
          orders: [
            {
              stableOrderId: `terminal-${transition}`,
              vendorId: vendor.shortcode,
              source: mailSource(mail),
              extraction: {
                status: "ready",
                candidate: candidate(`TERMINAL-${transition}`, [service()]),
              },
            },
          ],
          defaultTrade: "other",
        },
      );
      let expiry: Awaited<ReturnType<typeof expireStaleRuns>> | null = null;
      const port = vi.fn<DecisionPort>(async () => {
        if (transition === "cancel") {
          await controlRun(ctx.db, ctx.actor, {
            runPublicId: prepared.runId,
            action: "cancel",
          });
        } else {
          // An earlier business rejection leaves this abandoned Run eligible for expiry.
          await getDb(ctx.db)
            .insert(runOperation)
            .values({
              runId: (
                await getDb(ctx.db)
                  .select({ id: run.id })
                  .from(run)
                  .where(eq(run.shortcode, prepared.runId))
              )[0]!.id,
              operationId: "previous-rejection",
              kind: "commit_purchase_import",
              state: "failed",
              inputFingerprint: "previous",
            });
          expiry = await expireStaleRuns(
            ctx.db,
            new Date(Date.now() + 3 * 60 * 60_000),
          );
        }
        return {
          answers: {
            selection: {
              type: "choice",
              choice: "c0",
              confidence: 0.98,
              probabilities: { c0: 0.98, c1: 0.01, c2: 0.01 },
            },
          },
        };
      });
      const [commit] = await Promise.allSettled([
        commitPurchaseImport(ctx.db, commitInput, ctx.actor, port),
      ]);
      expect(port).toHaveBeenCalledOnce();
      expect(expiry).toEqual(
        transition === "expire" ? { expired: 1, failures: [] } : null,
      );
      expect(commit).toMatchObject({
        status: "rejected",
        reason: expect.objectContaining({
          message: expect.stringMatching(/fenced.*failed/),
        }),
      });
      expect(await getDb(ctx.db).select().from(purchase)).toEqual(
        beforePurchases,
      );
      expect(
        await getDb(ctx.db).select(dollarExpenseColumns()).from(expense),
      ).toEqual(beforeExpenses);
      expect(await getDb(ctx.db).select().from(entityAttachment)).toEqual([]);
      const [stored] = await getDb(ctx.db)
        .select()
        .from(run)
        .where(eq(run.shortcode, prepared.runId));
      expect(stored).toMatchObject({
        status: "failed",
        failureCode:
          transition === "cancel" ? "user_cancelled" : "agent_failed",
      });
      expect(stored?.endedAt).not.toBeNull();
      await expect(previous.commit()).resolves.toEqual(previous.committed);
    },
  );

  it("rechecks a cached prepare under the Run lock and still replays completed preparation after cancellation", async () => {
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const runId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "file_import",
      trigger: "manual",
      status: "running",
    });
    const [subject] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.id, runId));
    if (!subject) throw new Error("Synthetic file Run missing");
    const input = {
      _runExecution: { runId, operationId: "prepare:cancelled" },
      orders: [
        {
          stableOrderId: "cancelled",
          itemOperationId: "item:cancelled",
          vendorId: vendor.shortcode,
          source: source("cancelled", "c"),
          evidenceChecksum: "c".repeat(64),
          extractionRevision: "synthetic@1",
          extraction: {
            status: "ready" as const,
            candidate: candidate("CANCELLED", [service()]),
          },
          lineIds: ["cancelled:line-1"],
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ],
    } satisfies Parameters<typeof preparePurchaseImport>[1];
    let pending: ReturnType<typeof preparePurchaseImport> | undefined;
    await withTransactionDatabase(ctx.db, async (transactionDb) => {
      const tx = getDb(transactionDb);
      // A cancellation takes the household write gate before the Run lock.
      await enterHouseholdGate(transactionDb);
      await tx
        .select({ id: run.id })
        .from(run)
        .where(eq(run.id, runId))
        .for("update");
      pending = preparePurchaseImport(ctx.db, input, ctx.actor);
      pending.catch(() => undefined);
      await expect
        .poll(
          async () => {
            const waiting = await getDb(ctx.db).execute<{ count: number }>(sql`
              SELECT count(*)::int AS count FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`);
            return waiting.rows[0]?.count;
          },
          { timeout: 10_000 },
        )
        .toBe(1);
      await controlRun(transactionDb, ctx.actor, {
        runPublicId: subject.shortcode,
        action: "cancel",
      });
    });
    await expect(pending).rejects.toThrow(/fenced.*failed/);
    expect(
      await getDb(ctx.db)
        .select()
        .from(importPreparedOrder)
        .where(eq(importPreparedOrder.runId, runId)),
    ).toEqual([]);

    const completed = await preparePurchaseImport(
      ctx.db,
      {
        ...input,
        _runExecution: { operationId: "prepare:completed-before-cancel" },
      },
      ctx.actor,
    );
    await controlRun(ctx.db, ctx.actor, {
      runPublicId: completed.runId,
      action: "cancel",
    });
    await expect(
      preparePurchaseImport(
        ctx.db,
        {
          ...input,
          _runExecution: {
            run: completed.runId,
            operationId: "prepare:completed-before-cancel",
          },
        },
        ctx.actor,
      ),
    ).resolves.toEqual(completed);
  });

  it("refuses the retired browser_order source kind on a new preparation", async () => {
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    await expect(
      prepareMemberImport(ctx.db, ctx.actor, {
        key: "retired-browser-order",
        orders: [
          {
            stableOrderId: "retired-browser-order",
            vendorId: vendor.shortcode,
            source: {
              // SAFETY: the retired kind is outside the input type on purpose;
              // the runtime parse must refuse it.
              kind: "browser_order" as never,
              externalKey: "synthetic:browser-order",
              checksum: "b".repeat(64),
            },
            extraction: {
              status: "ready",
              candidate: candidate("ORDER-ONE", [service()]),
            },
          },
        ],
        defaultTrade: "other",
      }),
    ).rejects.toThrow(/source|kind/i);
    expect(await getDb(ctx.db).select().from(run)).toEqual([]);
  });

  it("links and settles the parent Email when its attachment creates the Purchase", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const mail = await retainedOrderMail(party.id, "attachment-original");
    const attachmentChecksum = await sha256Hex("synthetic attachment receipt");
    // Gmail sync stores each attachment's own source key as its provider id,
    // and a read returns that key as `attachmentId`.
    const attachmentKey = `gmail:${mailboxId}:${mail.messageId}:attachment:receipt-part`;
    await getDb(ctx.db).insert(orderMailAttachment).values({
      orderMailId: mail.id,
      providerAttachmentId: attachmentKey,
      filename: "receipt.pdf",
      mimeType: "application/pdf",
      checksum: attachmentChecksum,
    });
    const { committed } = await memberImport(ctx.db, ctx.actor, {
      key: "attachment-original",
      orders: [
        {
          stableOrderId: "attachment-original",
          vendorId: vendor.shortcode,
          source: {
            kind: "mail_attachment",
            // The attachment's own key, not nested under the message key.
            externalKey: attachmentKey,
            checksum: attachmentChecksum,
          },
          extraction: {
            status: "ready",
            candidate: candidate("ORDER-ONE", [service()]),
          },
        },
      ],
      defaultTrade: "other",
    });
    const saved = await purchaseByShortcode(committed.items[0]?.purchaseId);
    expect(
      (await getDb(ctx.db).select().from(orderMailCandidateDecision)).map(
        ({ purchaseId, decision, evidenceChecksum }) => ({
          purchaseId,
          decision,
          evidenceChecksum,
        }),
      ),
    ).toEqual([
      {
        purchaseId: saved.id,
        decision: "linked",
        evidenceChecksum: mail.rawChecksum,
      },
    ]);
    const [message] = await getDb(ctx.db)
      .select({ status: emailTable.status })
      .from(emailTable)
      .where(eq(emailTable.messageId, mail.messageId));
    expect(message?.status).toBe("completed");
    // The immutable capture keeps the attachment's own checksum under
    // the stored key form Email source identity matches.
    expect(
      await getDb(ctx.db)
        .select({
          kind: sourceOrderObservation.sourceKind,
          externalKey: sourceOrderObservation.sourceExternalKey,
          checksum: sourceOrderObservation.checksum,
        })
        .from(sourceOrderObservation),
    ).toEqual([
      {
        kind: "mail_attachment",
        externalKey: `gmail:${mailboxId}:${mail.messageId}:attachment:${attachmentKey}`,
        checksum: attachmentChecksum,
      },
    ]);
  });

  it.each([true, false])(
    "records packages when a priced=%s shipping Email creates the Purchase first",
    async (priced) => {
      const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
      const mail = await retainedOrderMail(party.id, "shipping-first");
      const { committed } = await memberImport(ctx.db, ctx.actor, {
        key: "shipping-first",
        orders: [
          {
            stableOrderId: "shipping-first",
            vendorId: vendor.shortcode,
            source: mailSource(mail),
            extraction: {
              status: "ready",
              candidate: candidate("ORDER-ONE", priced ? [service()] : [], {
                sourceEvent: "shipped",
                shipments: [
                  shipmentEvidence.parse({
                    shipmentId: null,
                    sourceShipmentKey: "synthetic-shipping-first",
                    distinctPackageEvidence: null,
                    carrierId: null,
                    carrierName: "Synthetic Shipping Carrier",
                    trackingNumber: "SYN-SHIPPING-FIRST",
                    extraTrackingNumbers: [],
                    purpose: "incoming",
                    observations: [
                      {
                        sourceEventKey: null,
                        kind: "vendor_shipped",
                        time: { kind: "date", value: "2026-09-20" },
                        timeBasis: "notification_received",
                        rawStatus: "Your package has shipped",
                        location: null,
                        carrierId: null,
                        carrierName: "Synthetic Shipping Carrier",
                        trackingNumber: "SYN-SHIPPING-FIRST",
                      },
                    ],
                  }),
                ],
              }),
            },
          },
        ],
        defaultTrade: "other",
      });
      const saved = await purchaseByShortcode(committed.items[0]?.purchaseId);
      const events = await getDb(ctx.db).select().from(orderMailEvent);
      expect(events.map(({ event }) => event)).toEqual(["shipped"]);
      const links = await getDb(ctx.db)
        .select()
        .from(orderMailCandidateDecision);
      expect(
        links.map(({ eventId, purchaseId, evidenceChecksum }) => ({
          eventId,
          purchaseId,
          evidenceChecksum,
        })),
      ).toEqual([
        {
          eventId: events[0]!.id,
          purchaseId: saved.id,
          evidenceChecksum: mail.rawChecksum,
        },
      ]);
      expect((await purchaseLines(saved.id)).map(({ cost }) => cost)).toEqual(
        priced ? [10] : [],
      );
      expect(await getDb(ctx.db).select().from(shipment)).toMatchObject([
        { purchaseId: saved.id, trackingNumber: "SYN-SHIPPING-FIRST" },
      ]);
      expect(
        await getDb(ctx.db).select().from(shipmentObservation),
      ).toHaveLength(1);
      expect(await getDb(ctx.db).select().from(inventoryEntry)).toEqual([]);
    },
  );
});

describe("shared purchase-import prepare and commit", () => {
  afterEach(() => vi.restoreAllMocks());
  const ctx = withTestDb();

  it("reuses an exact ASIN and replays the committed business result", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor, {
      vendor: {
        name: "Shared import Amazon fixture",
        website: "https://www.amazon.com/orders",
        browserDomains: ["amazon.com", "www.amazon.com"],
      },
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    const existingProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Reusable exact-ASIN product" }),
      ctx.actor,
    );
    const [existingProductRow] = await getDb(ctx.db)
      .select({ shortcode: product.shortcode })
      .from(product)
      .where(eq(product.id, existingProduct.entityId));
    if (!existingProductRow) throw new Error("Product fixture was not created");
    await withTransaction(ctx.db, async (tx) => {
      await ensureExternalSources(tx, ["gtin"]);
      await tx.insert(externalSource).values({
        slug: "amazon",
        label: "Example registered catalog",
        vendorId: vendor.id,
        issuer: true,
      });
      await tx.insert(entityExternalId).values({
        entityId: existingProduct.entityId,
        entityKind: "product" as const,
        source: "amazon",
        kind: "asin",
        externalId: "B012345678",
        isPrimary: true,
      });
    });
    const run = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
      trigger: "manual",
    });
    const financialAccount = await insertWithShortcode(
      ctx.db,
      "financialAccount",
      {
        name: "Shared import fixture card",
        identity: { kind: "credit_card", network: "visa" },
        ledgerPartyId: party.id,
      },
    );
    const postedCharge = await seedBankTransaction(ctx.db, {
      accountId: financialAccount.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(12.34),
      transactionDate: null,
      postedDate: "2026-09-21",
    });
    const prepareInput = {
      _runExecution: {
        runId: run.id,
        operationId: "prepare:amazon-order-1",
        itemOperationIds: ["prepare-item:amazon-order-1"],
      },
      orders: [
        {
          stableOrderId: "amazon-order-1",
          itemOperationId: "prepare-item:amazon-order-1",
          source: {
            kind: "vendor_export" as const,
            externalKey: "amazon:order:111-2222222-3333333",
            checksum: checksum("a"),
          },
          evidenceChecksum: checksum("b"),
          extractionRevision: "amazon@fixture-1",
          extraction: {
            status: "ready" as const,
            candidate: {
              orderId: "111-2222222-3333333",
              orderedAt: "2026-09-20T12:00:00.000Z",
              merchant: "Amazon",
              currency: "USD",
              printedGrandTotal: 12.34,
              lines: [
                {
                  title: "Reusable exact-ASIN product",
                  amount: 12.34,
                  lineKind: "principal" as const,
                  costType: "materials" as const,
                  productUrl:
                    "https://www.amazon.com/dp/B012345678?ref_=orders",
                },
              ],
              payments: [
                { amount: 12.34, chargedAt: "2026-09-20T12:00:00.000Z" },
              ],
              allShipmentsDelivered: false,
            },
          },
          lineIds: ["amazon-order-1:line-1"],
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ],
    };

    const prepared = await preparePurchaseImport(
      ctx.db,
      prepareInput,
      ctx.actor,
    );
    expect(prepared.status).toBe("running");
    expect(prepared.orders[0]?.lines[0]?.candidates[0]).toMatchObject({
      productId: existingProductRow.shortcode,
      exactIdentifierMatch: true,
    });

    const commitInput = commitPurchaseImportInput.parse({
      _runExecution: {
        runId: run.id,
        operationId: "commit:amazon-order-1",
      },
      prepareOperationId: prepareInput._runExecution.operationId,
      defaultTrade: "other",
      resolutions: [
        {
          stableOrderId: "amazon-order-1",
          stableLineId: "amazon-order-1:line-1",
          resolution: {
            kind: "existing" as const,
            productId: existingProductRow.shortcode,
          },
        },
      ],
    });
    const first = await commitPurchaseImport(ctx.db, commitInput, ctx.actor);
    const auditBeforeReplay = await getDb(ctx.db)
      .select()
      .from(auditLog)
      .orderBy(auditLog.id);
    const replay = await commitPurchaseImport(ctx.db, commitInput, ctx.actor);
    expect(replay).toEqual(first);
    expect(
      await getDb(ctx.db).select().from(auditLog).orderBy(auditLog.id),
    ).toEqual(auditBeforeReplay);

    const writtenPurchases = await getDb(ctx.db)
      .select({ id: purchase.id })
      .from(purchase)
      .where(eq(purchase.orderId, "111-2222222-3333333"));
    expect(writtenPurchases).toHaveLength(1);
    const writtenExpenses = await getDb(ctx.db)
      .select({ id: expense.id, productId: expense.productId })
      .from(expense)
      .where(eq(expense.purchaseId, writtenPurchases[0]!.id));
    expect(writtenExpenses.map((row) => row.productId)).toEqual([
      existingProduct.entityId,
    ]);
    const allocations = await getDb(ctx.db)
      .select({ transactionId: financialTransactionAllocation.transactionId })
      .from(financialTransactionAllocation)
      .where(
        eq(financialTransactionAllocation.purchaseId, writtenPurchases[0]!.id),
      );
    expect(allocations).toEqual([{ transactionId: postedCharge.id }]);

    // Derived money cites the retained Run capture and the member's Product
    // Decision. Exact commit replay preserves the entire audit trail above.
    const [captured] = await getDb(ctx.db)
      .select({ id: sourceOrderObservation.id })
      .from(sourceOrderObservation)
      .where(eq(sourceOrderObservation.runId, run.id));
    if (!captured) throw new Error("The import capture is missing");
    const { decision } = await import("~/server/db/kernel-schema");
    const choices = await getDb(ctx.db)
      .select()
      .from(decision)
      .where(eq(decision.actorId, ctx.actor.userId));
    const productChoice = choices.find(
      (row) =>
        row.field?.startsWith("line:") &&
        row.value &&
        typeof row.value === "object" &&
        !Array.isArray(row.value) &&
        row.value.kind === "existing" &&
        row.value.productId === existingProduct.entityId,
    );
    expect(productChoice).toBeDefined();
    if (!productChoice) return;
    const moneyAudit = await getDb(ctx.db)
      .select({
        entityKind: auditLog.entityKind,
        entityId: auditLog.entityId,
        action: auditLog.action,
        provenance: auditLog.provenance,
      })
      .from(auditLog)
      .where(
        inArray(auditLog.entityId, [
          writtenPurchases[0]!.id,
          ...writtenExpenses.map((row) => row.id),
        ]),
      );
    expect(
      moneyAudit.filter(
        (row) => row.entityKind === "purchase" && row.action === "create",
      ),
    ).toHaveLength(1);
    const expenseAudit = moneyAudit.filter(
      (row) => row.entityKind === "expense" && row.action === "create",
    );
    expect(expenseAudit).toHaveLength(1);
    expect(expenseAudit[0]?.provenance).toMatchObject({
      scope: { kind: "purchaseEvent" },
      inputs: expect.arrayContaining([
        {
          kind: "evidence",
          fact: { kind: "orderObservation", id: captured.id },
        },
        {
          kind: "decision",
          id: productChoice.id,
          subject: productChoice.subject,
        },
      ]),
    });

    const newRun = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
      trigger: "manual",
    });
    const repeatedPreparation = await preparePurchaseImport(
      ctx.db,
      {
        ...prepareInput,
        _runExecution: { ...prepareInput._runExecution, runId: newRun.id },
      },
      ctx.actor,
    );
    expect(
      repeatedPreparation.orders[0]?.lines[0]?.requiresProductResolution,
    ).toBe(false);
    const repeated = await commitPurchaseImport(
      ctx.db,
      {
        ...commitInput,
        _runExecution: { ...commitInput._runExecution, runId: newRun.id },
        resolutions: [],
      },
      ctx.actor,
    );
    expect(repeated.items[0]?.purchaseId).toBe(first.items[0]?.purchaseId);
    const retainedCaptures = await getDb(ctx.db)
      .select({
        id: sourceOrderObservation.id,
        bindings: sourceOrderObservation.productBindings,
      })
      .from(sourceOrderObservation)
      .where(
        eq(
          sourceOrderObservation.sourceExternalKey,
          prepareInput.orders[0]!.source.externalKey,
        ),
      );
    expect(retainedCaptures).toMatchObject([
      { id: captured.id, bindings: [{ productId: existingProduct.entityId }] },
    ]);
    expect(
      await getDb(ctx.db)
        .select({ id: expense.id, productId: expense.productId })
        .from(expense)
        .where(eq(expense.purchaseId, writtenPurchases[0]!.id)),
    ).toEqual(writtenExpenses);
  });

  it("creates one Product for repeated supported merchandise and preserves the source on replay", async () => {
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const title = "Synthetic copper pipe bender";
    const sku = "FIXTURE-BENDER-03";
    const line = {
      title,
      sku,
      amount: 10,
      lineKind: "principal" as const,
      costType: "tools" as const,
    };
    const { prepared, commitInput } = await prepareMemberImport(
      ctx.db,
      ctx.actor,
      {
        key: "automatic-product",
        orders: [
          {
            stableOrderId: "automatic-product",
            vendorId: vendor.shortcode,
            source: {
              kind: "vendor_export",
              externalKey: "synthetic:automatic-product",
              checksum: checksum("e"),
            },
            extraction: {
              status: "ready",
              candidate: {
                orderId: "automatic-product",
                orderedAt: "2026-09-20",
                merchant: "Synthetic Tool Shop",
                currency: "USD",
                printedGrandTotal: 20,
                lines: [line, line],
                payments: [],
                allShipmentsDelivered: false,
              },
            },
          },
        ],
      },
    );
    expect(
      prepared.orders[0]?.lines.map((entry) => entry.requiresProductResolution),
    ).toEqual([false, false]);
    const input = { ...commitInput, resolutions: [] };
    const onProductsCreated = vi.fn(async () => {});
    const commit = () =>
      commitPurchaseImport(ctx.db, input, ctx.actor, undefined, {
        onProductsCreated,
      });
    const first = await commit();
    expect(first.items[0]?.outcome).toBe("created");
    expect(await commit()).toEqual(first);

    const products = await getDb(ctx.db)
      .select({ id: product.id })
      .from(product)
      .where(eq(product.name, title));
    expect(products).toHaveLength(1);
    expect(onProductsCreated).toHaveBeenCalledExactlyOnceWith(
      [products[0]?.id],
      expect.any(String),
    );
    const captured = await getDb(ctx.db)
      .select({
        extraction: sourceOrderObservation.extraction,
        productBindings: sourceOrderObservation.productBindings,
      })
      .from(sourceOrderObservation)
      .where(
        eq(
          sourceOrderObservation.sourceExternalKey,
          "synthetic:automatic-product",
        ),
      );
    expect(captured).toHaveLength(1);
    expect(captured[0]?.extraction.candidate?.lines).toEqual([line, line]);
    expect(
      captured[0]?.productBindings.map((binding) => binding.productId),
    ).toEqual([products[0]?.id, products[0]?.id]);
    const items = await getDb(ctx.db)
      .select({ productId: expense.productId })
      .from(expense)
      .where(eq(expense.name, title));
    expect(items).toEqual([
      { productId: products[0]?.id },
      { productId: products[0]?.id },
    ]);
  });

  it("revisits an older automatic abstention when an issuer SKU arrives and keeps a member's unresolved choice", async () => {
    vi.spyOn(extraction, "auditPurchaseImportBatch").mockResolvedValue({
      findings: [],
    });
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const title = "Synthetic historical edge planer";
    const sku = "FIXTURE-PLANER-77";
    const seed = async (kind: "system" | "member") => {
      const { commitInput } = await prepareMemberImport(ctx.db, ctx.actor, {
        key: `retained-product-${kind}`,
        orders: [
          {
            stableOrderId: kind,
            vendorId: vendor.shortcode,
            source: {
              kind: "vendor_export",
              externalKey: `synthetic:historical-${kind}`,
              checksum: checksum(kind === "system" ? "e" : "f"),
            },
            extraction: {
              status: "ready",
              candidate: {
                orderId: `historical-${kind}`,
                orderedAt: "2026-09-20",
                merchant: "Synthetic Tool Shop",
                currency: "USD",
                printedGrandTotal: 18,
                lines: [
                  {
                    title,
                    sku,
                    amount: 18,
                    costType: "tools",
                    lineKind: "principal",
                  },
                ],
                payments: [],
                allShipmentsDelivered: false,
              },
            },
            resolutions: [
              { kind: "unresolved", reason: "No matching Product exists." },
            ],
          },
        ],
      });
      return commitPurchaseImport(ctx.db, commitInput, {
        ...ctx.actor,
        channel: kind === "system" ? "system" : "web",
      });
    };
    await seed("system");
    await seed("member");
    const before = await getDb(ctx.db)
      .select({
        id: expense.id,
        cost: expense.cost,
        productId: expense.productId,
        orderId: purchase.orderId,
      })
      .from(expense)
      .innerJoin(purchase, eq(expense.purchaseId, purchase.id))
      .where(eq(expense.name, title))
      .orderBy(purchase.orderId);
    expect(before.map((row) => row.productId)).toEqual([null, null]);

    const item = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: title,
        externalIds: [
          {
            source: `vendor-${vendor.id}`,
            kind: "retailer_sku",
            externalId: sku,
          },
        ],
      }),
      ctx.actor,
    );
    const after = await getDb(ctx.db)
      .select({
        id: expense.id,
        cost: expense.cost,
        productId: expense.productId,
        orderId: purchase.orderId,
      })
      .from(expense)
      .innerJoin(purchase, eq(expense.purchaseId, purchase.id))
      .where(eq(expense.name, title))
      .orderBy(purchase.orderId);
    expect(after).toEqual(
      before.map((row) => ({
        ...row,
        productId: row.orderId === "historical-system" ? item.entityId : null,
      })),
    );
  });

  it("matches a photo-recorded barcode exactly when the order line SKU is that UPC", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor, {
      vendor: {
        name: "Barcode import vendor fixture",
        website: "https://shop.example.com/orders",
        browserDomains: ["shop.example.com"],
      },
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    // A photo-first Product whose only identifier is the barcode read off its
    // tag, stored under the vendor-neutral GTIN source.
    const photoProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Gray crew t-shirt — M" }),
      ctx.actor,
    );
    const [photoProductRow] = await getDb(ctx.db)
      .select({ shortcode: product.shortcode })
      .from(product)
      .where(eq(product.id, photoProduct.entityId));
    if (!photoProductRow) throw new Error("Product fixture was not created");
    await withTransaction(ctx.db, async (tx) => {
      await ensureExternalSources(tx, ["amazon", "gtin"]);
      await tx.insert(entityExternalId).values({
        entityId: photoProduct.entityId,
        entityKind: "product" as const,
        source: "gtin",
        kind: "gtin_14",
        externalId: "00012345678905",
        isPrimary: true,
      });
    });
    const run = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
      trigger: "manual",
    });

    const prepared = await preparePurchaseImport(
      ctx.db,
      {
        _runExecution: {
          runId: run.id,
          operationId: "prepare:barcode-order-1",
          itemOperationIds: ["prepare-item:barcode-order-1"],
        },
        orders: [
          {
            stableOrderId: "barcode-order-1",
            itemOperationId: "prepare-item:barcode-order-1",
            source: {
              kind: "vendor_export" as const,
              externalKey: "example:order:barcode-1",
              checksum: checksum("c"),
            },
            evidenceChecksum: checksum("d"),
            extractionRevision: "example@fixture-1",
            extraction: {
              status: "ready" as const,
              candidate: {
                orderId: "barcode-1",
                orderedAt: "2026-09-20T12:00:00.000Z",
                merchant: "Example Shop",
                currency: "USD",
                printedGrandTotal: 20,
                lines: [
                  {
                    title: "Everyday Crew Tee Heather Gray",
                    amount: 20,
                    lineKind: "principal" as const,
                    sku: "012345678905",
                  },
                ],
                payments: [],
                allShipmentsDelivered: false,
              },
            },
            lineIds: ["barcode-order-1:line-1"],
            primaryDocumentImageId: null,
            screenshotImageId: null,
          },
        ],
      },
      ctx.actor,
    );
    expect(prepared.orders[0]?.lines[0]?.candidates[0]).toMatchObject({
      productId: photoProductRow.shortcode,
      exactIdentifierMatch: true,
    });
  });

  // An unmatched line once listed whatever shared one prefix token (a spice
  // jar got a wall mount); tax and shipping got candidates they never resolve.
  it("offers only identity-sharing Product candidates, and none for non-principal lines", async () => {
    const { vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const seed = async (
      name: string,
      brandId: Awaited<ReturnType<typeof findOrCreateVendor>>,
    ) => {
      const { entityId } = await createProductFixture(
        ctx.db,
        makeProductInput({ name, brandId }),
        ctx.actor,
      );
      await refreshSearchDocuments(ctx.db, [
        { entityKind: "product", entityId },
      ]);
      const [row] = await getDb(ctx.db)
        .select({ shortcode: product.shortcode })
        .from(product)
        .where(eq(product.id, entityId));
      return row!;
    };
    const cumin = await seed(
      "Ground cumin jar",
      await findOrCreateVendor(ctx.db, "Synthetic Spice Co"),
    );
    await seed(
      "Synthetic television wall mount",
      await findOrCreateVendor(ctx.db, "Synthetic Mounts"),
    );
    await seed(
      "Synthetic Spice Co crimp connectors",
      await findOrCreateVendor(ctx.db, "Synthetic Spice Co"),
    );
    await seed(
      "Shipping tape roll",
      await findOrCreateVendor(ctx.db, "Synthetic Office"),
    );
    await seed(
      "Tax ledger office chair casters",
      await findOrCreateVendor(ctx.db, "Synthetic Office"),
    );
    const { prepared } = await prepareMemberImport(ctx.db, ctx.actor, {
      key: "noise",
      orders: [
        {
          stableOrderId: "noise",
          vendorId: vendor.shortcode,
          source: {
            kind: "receipt_photo",
            externalKey: "synthetic:noise-receipt",
            checksum: checksum("e"),
          },
          extraction: {
            status: "ready",
            candidate: {
              orderId: "SYN-NOISE",
              orderedAt: "2026-09-20T12:00:00.000Z",
              merchant: "Synthetic pantry shop",
              currency: "USD",
              printedGrandTotal: 14,
              lines: [
                {
                  title: "Synthetic Spice Co ground cumin jar 2oz",
                  amount: 6,
                  lineKind: "principal",
                },
                {
                  title: "Smoked paprika refill jar",
                  amount: 5,
                  lineKind: "principal",
                },
                { title: "Shipping", amount: 2, lineKind: "shipping" },
                { title: "Tax", amount: 1, lineKind: "tax" },
              ],
              payments: [],
              allShipmentsDelivered: false,
            },
          },
        },
      ],
    });
    const lines = prepared.orders[0]!.lines;
    expect(
      lines.map((line) => line.candidates.map((c) => c.productId)),
    ).toEqual([[cumin.shortcode], [], [], []]);
    expect(lines.map((line) => line.requiresProductResolution)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  it("commits tax and shipping lines using only the principal line's resolution", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor, {
      vendor: {
        name: `Adjustment lines vendor ${crypto.randomUUID()}`,
        website: "https://shop.example.test",
        browserDomains: ["shop.example.test"],
      },
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    const existingProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Adjustment lines widget" }),
      ctx.actor,
    );
    const [productRow] = await getDb(ctx.db)
      .select({ shortcode: product.shortcode })
      .from(product)
      .where(eq(product.id, existingProduct.entityId));
    if (!productRow) throw new Error("Product fixture was not created");

    const run = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
      trigger: "manual",
    });
    const prepareInput = {
      _runExecution: {
        runId: run.id,
        operationId: "prepare:adjustments-order-1",
        itemOperationIds: ["prepare-item:adjustments-order-1"],
      },
      orders: [
        {
          stableOrderId: "adjustments-order-1",
          itemOperationId: "prepare-item:adjustments-order-1",
          source: {
            kind: "vendor_export" as const,
            externalKey: "adjustments:order:1",
            checksum: checksum("e"),
          },
          evidenceChecksum: checksum("f"),
          extractionRevision: "adjustments@fixture-1",
          extraction: {
            status: "ready" as const,
            candidate: {
              orderId: "ADJUSTMENTS-ORDER-1",
              orderedAt: "2026-09-20T12:00:00.000Z",
              merchant: "Example",
              currency: "USD",
              printedGrandTotal: 25,
              lines: [
                {
                  title: "Adjustment lines widget",
                  amount: 20,
                  lineKind: "principal" as const,
                },
                { title: "Sales tax", amount: 2, lineKind: "tax" as const },
                {
                  title: "Shipping",
                  amount: 3,
                  lineKind: "shipping" as const,
                },
              ],
              payments: [],
              allShipmentsDelivered: false,
            },
          },
          lineIds: [
            "adjustments-order-1:line-1",
            "adjustments-order-1:line-2",
            "adjustments-order-1:line-3",
          ],
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ],
    };
    await preparePurchaseImport(ctx.db, prepareInput, ctx.actor);

    // Only the principal line carries a resolution — tax and shipping are
    // never resolvable to a Product, matching what the MCP layer sends.
    const commitInput = commitPurchaseImportInput.parse({
      _runExecution: {
        runId: run.id,
        operationId: "commit:adjustments-order-1",
      },
      prepareOperationId: prepareInput._runExecution.operationId,
      defaultTrade: "other" as const,
      resolutions: [
        {
          stableOrderId: "adjustments-order-1",
          stableLineId: "adjustments-order-1:line-1",
          resolution: {
            kind: "existing" as const,
            productId: parseShortcodeFor("product", productRow.shortcode),
          },
        },
      ],
    });

    const result = await commitPurchaseImport(ctx.db, commitInput, ctx.actor);
    expect(result.status).toBe("completed");
    expect(result.items[0]?.purchaseId).not.toBeNull();

    const [written] = await getDb(ctx.db)
      .select({ id: purchase.id })
      .from(purchase)
      .where(eq(purchase.orderId, "ADJUSTMENTS-ORDER-1"));
    if (!written) throw new Error("Purchase was not written");
    const writtenExpenses = await getDb(ctx.db)
      .select({ lineKind: expense.lineKind, productId: expense.productId })
      .from(expense)
      .where(eq(expense.purchaseId, written.id));
    expect(writtenExpenses).toHaveLength(3);
    expect(
      writtenExpenses.find((row) => row.lineKind === "principal")?.productId,
    ).toBe(existingProduct.entityId);
    for (const kind of ["tax", "shipping"] as const) {
      expect(
        writtenExpenses.find((row) => row.lineKind === kind)?.productId,
      ).toBeNull();
    }
  });

  it("leaves a failed RunOperation row when a resolution's product cannot be resolved", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor, {
      vendor: {
        name: `Failed commit vendor ${crypto.randomUUID()}`,
        website: "https://shop.example.test",
        browserDomains: ["shop.example.test"],
      },
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    const run = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
      trigger: "manual",
    });
    const prepareInput = {
      _runExecution: {
        runId: run.id,
        operationId: "prepare:failing-order-1",
        itemOperationIds: ["prepare-item:failing-order-1"],
      },
      orders: [
        {
          stableOrderId: "failing-order-1",
          itemOperationId: "prepare-item:failing-order-1",
          source: {
            kind: "vendor_export" as const,
            externalKey: "failing:order:1",
            checksum: checksum("1"),
          },
          evidenceChecksum: checksum("2"),
          extractionRevision: "failing@fixture-1",
          extraction: {
            status: "ready" as const,
            candidate: {
              orderId: "FAILING-ORDER-1",
              orderedAt: "2026-09-20T12:00:00.000Z",
              merchant: "Example",
              currency: "USD",
              printedGrandTotal: 9.99,
              lines: [
                {
                  title: "Widget",
                  amount: 9.99,
                  lineKind: "principal" as const,
                },
              ],
              payments: [],
              allShipmentsDelivered: false,
            },
          },
          lineIds: ["failing-order-1:line-1"],
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ],
    };
    await preparePurchaseImport(ctx.db, prepareInput, ctx.actor);

    const operationId = "commit:failing-order-1";
    const commitInput = commitPurchaseImportInput.parse({
      _runExecution: { runId: run.id, operationId },
      prepareOperationId: prepareInput._runExecution.operationId,
      defaultTrade: "other" as const,
      resolutions: [
        {
          stableOrderId: "failing-order-1",
          stableLineId: "failing-order-1:line-1",
          // Well-formed shortcode for a Product that does not exist:
          // resolveOrThrow rejects deep inside the transaction, after the
          // RunOperation "started" row has already been inserted, so
          // that insert is rolled back along with everything else.
          resolution: { kind: "existing" as const, productId: "PRD-9999" },
        },
      ],
    });

    await expect(
      commitPurchaseImport(ctx.db, commitInput, ctx.actor),
    ).rejects.toThrow("PRD-9999");

    const [operation] = await getDb(ctx.db)
      .select({
        state: runOperation.state,
        error: runOperation.error,
      })
      .from(runOperation)
      .where(
        and(
          eq(runOperation.runId, run.id),
          eq(runOperation.operationId, operationId),
        ),
      );
    expect(operation?.state).toBe("failed");
    expect(operation?.error).toContain("PRD-9999");
  });

  /**
   * A member booked an order by hand as one aggregate Expense, then an import
   * of the same order commits its itemized line, which leaves a reviewed
   * replacement of the aggregate for approval.
   */
  async function importOverManualAggregate(
    targetOrderless: boolean,
    categorized = false,
    includeTax = false,
    delivered = false,
    deferProduct = false,
  ) {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor, {
      vendor: {
        name: `Manual-then-import vendor ${crypto.randomUUID()}`,
        website: "https://shop.example.test",
        browserDomains: ["shop.example.test"],
      },
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    // A household member recorded this order by hand before any import ran:
    // one aggregate Expense, no Product, no source claim.
    const manualPurchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: targetOrderless ? null : "MANUAL-ORDER-1",
      date: "2026-09-18",
      statedTotal: moneyToMinor(45),
    });
    const category = categorized
      ? await insertWithShortcode(ctx.db, "spendingCategory", {
          name: "Replacement category",
        })
      : null;
    const manualExpense = await createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId: manualPurchase.id,
      name: "Recorded from a paper receipt",
      cost: 4500n,
      date: "2026-09-18",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      future: false,
      productId: null,
      productQuantity: null,
      spendingCategoryId: category?.id ?? null,
    });
    const existingProduct = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Manual merge target product" }),
      ctx.actor,
    );
    const [productRow] = await getDb(ctx.db)
      .select({ shortcode: product.shortcode })
      .from(product)
      .where(eq(product.id, existingProduct.entityId));
    if (!productRow) throw new Error("Product fixture was not created");

    const run = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
      trigger: "manual",
    });
    const prepareInput = {
      _runExecution: {
        runId: run.id,
        operationId: "prepare:manual-order-1",
        itemOperationIds: ["prepare-item:manual-order-1"],
      },
      orders: [
        {
          stableOrderId: "manual-order-1",
          targetPurchaseId: targetOrderless
            ? manualPurchase.shortcode
            : undefined,
          itemOperationId: "prepare-item:manual-order-1",
          source: {
            kind: "vendor_export" as const,
            externalKey: "manual-then-import:order:1",
            checksum: checksum("5"),
          },
          evidenceChecksum: checksum("6"),
          extractionRevision: "manual-then-import@fixture-1",
          extraction: {
            status: "ready" as const,
            candidate: {
              orderId: "MANUAL-ORDER-1",
              orderedAt: "2026-09-18T12:00:00.000Z",
              merchant: "Example",
              currency: "USD",
              printedGrandTotal: 45,
              lines: includeTax
                ? [
                    {
                      title: "Manual merge target product",
                      amount: 40,
                      lineKind: "principal" as const,
                    },
                    { title: "Sales tax", amount: 5, lineKind: "tax" as const },
                  ]
                : [
                    {
                      title: "Manual merge target product",
                      amount: 45,
                      lineKind: "principal" as const,
                    },
                  ],
              payments: [],
              allShipmentsDelivered: delivered,
            },
          },
          lineIds: includeTax
            ? ["manual-order-1:line-1", "manual-order-1:line-2"]
            : ["manual-order-1:line-1"],
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ],
    };
    await preparePurchaseImport(ctx.db, prepareInput, ctx.actor);

    const commitInput = commitPurchaseImportInput.parse({
      _runExecution: { runId: run.id, operationId: "commit:manual-order-1" },
      prepareOperationId: prepareInput._runExecution.operationId,
      defaultTrade: "other" as const,
      resolutions: [
        {
          stableOrderId: "manual-order-1",
          stableLineId: "manual-order-1:line-1",
          resolution: deferProduct
            ? { kind: "unresolved", reason: "Exact variant needs review" }
            : {
                kind: "existing",
                productId: parseShortcodeFor("product", productRow.shortcode),
              },
        },
      ],
    });
    const result = await commitPurchaseImport(ctx.db, commitInput, ctx.actor);
    return {
      manualPurchase,
      manualExpense,
      existingProduct,
      productRow,
      category,
      result,
      commitInput,
      importRunId: run.id,
    };
  }

  async function replacementFinding(
    purchaseId: typeof purchase.$inferSelect.id,
  ) {
    const rows = await getDb(ctx.db)
      .select()
      .from(runFinding)
      .where(
        and(eq(runFinding.entityId, purchaseId), eq(runFinding.status, "open")),
      );
    const finding = rows.find(
      (row) =>
        proposedImportFix.safeParse(row.proposedFix).data?.kind ===
        "reconcile_source_order",
    );
    if (!finding)
      throw new Error("Expected source-order reconciliation finding");
    return finding;
  }

  // Retained legacy delivery booleans have no receiving authority.
  it("preserves a legacy delivered extraction without filing arrived on reconciliation", async () => {
    const { manualPurchase, manualExpense, productRow, result } =
      await importOverManualAggregate(false, false, false, true);
    expect(result.items[0]?.outcome).toBe("conflict");
    const arrived = () =>
      getDb(ctx.db)
        .select()
        .from(runFinding)
        .where(
          and(
            eq(runFinding.entityId, manualPurchase.id),
            eq(runFinding.kind, "arrived"),
          ),
        );
    expect(await arrived()).toEqual([]);
    const finding = await replacementFinding(manualPurchase.id);
    const review = await prepareSourceOrderReconciliation(
      ctx.db,
      {
        id: finding.id,
        resolution: {
          kind: "replace_lines",
          expenseIds: [manualExpense.shortcode],
          lines: [
            {
              lineIndex: 0,
              expenseId: manualExpense.shortcode,
              productId: parseShortcodeFor("product", productRow.shortcode),
            },
          ],
        },
      },
      ctx.actor,
    );
    await resolveRunFinding(
      ctx.db,
      {
        id: finding.id,
        action: "apply",
        reviewedFingerprint: review.reviewedFingerprint,
      },
      ctx.actor,
    );
    expect(await arrived()).toEqual([]);
  });

  it("replaces a categorized aggregate with an uncategorized tax line", async () => {
    const { manualPurchase, manualExpense, category, productRow, result } =
      await importOverManualAggregate(false, true, true);
    if (!category) throw new Error("Expected the category fixture");
    expect(result.items[0]?.outcome).toBe("conflict");
    const finding = await replacementFinding(manualPurchase.id);
    const before = await getDb(ctx.db)
      .select(dollarExpenseColumns())
      .from(expense);
    const inventoryBefore = await getDb(ctx.db).select().from(inventoryEntry);
    const review = await prepareSourceOrderReconciliation(
      ctx.db,
      {
        id: finding.id,
        resolution: {
          kind: "replace_lines",
          expenseIds: [manualExpense.shortcode],
          lines: [
            {
              lineIndex: 0,
              expenseId: manualExpense.shortcode,
              productId: parseShortcodeFor("product", productRow.shortcode),
            },
            {
              lineIndex: 1,
              expenseId: manualExpense.shortcode,
              productId: null,
            },
          ],
        },
      },
      ctx.actor,
    );
    expect(review.spend).toEqual({ before: 45, after: 45, delta: 0 });
    expect(
      await getDb(ctx.db).select(dollarExpenseColumns()).from(expense),
    ).toEqual(before);
    await resolveRunFinding(
      ctx.db,
      {
        id: finding.id,
        action: "apply",
        reviewedFingerprint: review.reviewedFingerprint,
      },
      ctx.actor,
    );
    const rows = await getDb(ctx.db)
      .select(dollarExpenseColumns())
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, manualPurchase.id),
          isNull(expense.deletedAt),
        ),
      );
    expect(rows.find((row) => row.lineKind === "principal")).toMatchObject({
      id: manualExpense.id,
      cost: 40,
      spendingCategoryId: category.id,
    });
    expect(rows.find((row) => row.lineKind === "tax")).toMatchObject({
      cost: 5,
      spendingCategoryId: null,
    });
    expect(rows).toHaveLength(2);
    expect(await getDb(ctx.db).select().from(inventoryEntry)).toEqual(
      inventoryBefore,
    );
  });

  it.each([
    [false, false, false],
    [true, false, false],
    [false, true, false],
    [false, false, true],
  ])(
    "keeps an exact aggregate until its unchanged replacement preview is approved (edited: %s, orderless: %s, proposal changed: %s)",
    async (editAfterPreview, targetOrderless, editProposal) => {
      const {
        manualPurchase,
        manualExpense,
        existingProduct,
        productRow,
        result,
      } = await importOverManualAggregate(targetOrderless);
      expect(result.items[0]?.outcome).toBe("conflict");
      expect(result.items[0]?.purchaseId).toBe(manualPurchase.shortcode);
      const before = await getDb(ctx.db)
        .select(dollarExpenseColumns())
        .from(expense);
      expect(before).toEqual([
        { ...manualExpense, cost: nullableMinorToMoney(manualExpense.cost) },
      ]);
      expect(await getDb(ctx.db).select().from(purchase)).toEqual([
        manualPurchase,
      ]);
      const stock = await getDb(ctx.db).select().from(inventoryEntry);
      const allocations = await getDb(ctx.db)
        .select()
        .from(financialTransactionAllocation);
      const finding = await replacementFinding(manualPurchase.id);
      await expect(
        resolveRunFinding(
          ctx.db,
          { id: finding.id, action: "apply" },
          ctx.actor,
        ),
      ).rejects.toThrow(/review/i);
      const review = await prepareSourceOrderReconciliation(
        ctx.db,
        {
          id: finding.id,
          resolution: {
            kind: "replace_lines",
            expenseIds: [manualExpense.shortcode],
            lines: [
              {
                lineIndex: 0,
                expenseId: manualExpense.shortcode,
                productId: parseShortcodeFor("product", productRow.shortcode),
              },
            ],
          },
        },
        ctx.actor,
      );
      expect(review.spend).toEqual({ before: 45, after: 45, delta: 0 });
      expect(
        await getDb(ctx.db).select(dollarExpenseColumns()).from(expense),
      ).toEqual(before);
      if (editAfterPreview)
        await updatePurchaseEventWhere(
          ctx.db,
          "expense",
          { notes: "Changed after preview" },
          eq(expense.id, manualExpense.id),
        );
      if (editProposal) {
        const [stored] = await getDb(ctx.db)
          .select()
          .from(runFinding)
          .where(eq(runFinding.id, finding.id));
        const fix = proposedImportFix.parse(stored!.proposedFix);
        if (
          fix.kind !== "reconcile_source_order" ||
          !fix.proposedExtraction.candidate
        )
          throw new Error("Expected reconciliation proposal");
        await patchRunFindingData(ctx.db, finding.id, {
          proposedFix: {
            ...fix,
            proposedExtraction: {
              ...fix.proposedExtraction,
              candidate: {
                ...fix.proposedExtraction.candidate,
                lines: fix.proposedExtraction.candidate.lines.map((line) => ({
                  ...line,
                  title: "Different unreviewed item",
                })),
              },
            },
          },
        });
      }
      const changed = editAfterPreview || editProposal;
      const input = {
        id: finding.id,
        action: "apply" as const,
        reviewedFingerprint: review.reviewedFingerprint,
      };
      const outcome = await resolveRunFinding(ctx.db, input, ctx.actor).then(
        () => "applied",
        (error) => (error instanceof Error ? error.message : String(error)),
      );
      expect(outcome).toMatch(
        changed ? /changed|preview|stale|again/i : /^applied$/,
      );
      expect(await getDb(ctx.db).select().from(inventoryEntry)).toEqual(stock);
      expect(
        await getDb(ctx.db).select().from(financialTransactionAllocation),
      ).toEqual(allocations);
      const live = await getDb(ctx.db)
        .select(dollarExpenseColumns())
        .from(expense)
        .where(isNull(expense.deletedAt));
      expect(live).toHaveLength(1);
      expect(live[0]).toMatchObject({
        id: manualExpense.id,
        cost: 45,
        productId: changed ? null : existingProduct.entityId,
      });
      if (changed) return;
      expect(await resolveRunFinding(ctx.db, input, ctx.actor)).toMatchObject({
        status: "applied",
      });
      const after = await getDb(ctx.db)
        .select(dollarExpenseColumns())
        .from(expense)
        .where(isNull(expense.deletedAt));
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({
        id: manualExpense.id,
        productId: existingProduct.entityId,
        cost: 45,
      });
      expect(await getDb(ctx.db).select().from(purchase)).toHaveLength(1);
      expect((await getDb(ctx.db).select().from(purchase))[0]?.orderId).toBe(
        "MANUAL-ORDER-1",
      );
      expect(await resolveRunFinding(ctx.db, input, ctx.actor)).toMatchObject({
        status: "applied",
      });
      expect(
        await getDb(ctx.db)
          .select(dollarExpenseColumns())
          .from(expense)
          .where(isNull(expense.deletedAt)),
      ).toEqual(after);
      const observations = await getDb(ctx.db)
        .select()
        .from(sourceOrderObservation);
      expect(
        observations.every(
          (row) => row.extraction.candidate?.printedGrandTotal === 45,
        ),
      ).toBe(true);
      expect(await getDb(ctx.db).select().from(inventoryEntry)).toEqual(stock);
      expect(
        await getDb(ctx.db).select().from(financialTransactionAllocation),
      ).toEqual(allocations);
    },
  );

  it.each(["accepted_identity", "competing_purchase"] as const)(
    "refuses reviewed orderless identity adoption after %s changes",
    async (change) => {
      const { manualPurchase, manualExpense, productRow } =
        await importOverManualAggregate(true);
      const finding = await replacementFinding(manualPurchase.id);
      const review = await prepareSourceOrderReconciliation(
        ctx.db,
        {
          id: finding.id,
          resolution: {
            kind: "replace_lines",
            expenseIds: [manualExpense.shortcode],
            lines: [
              {
                lineIndex: 0,
                expenseId: manualExpense.shortcode,
                productId: parseShortcodeFor("product", productRow.shortcode),
              },
            ],
          },
        },
        ctx.actor,
      );
      if (change === "accepted_identity") {
        await updatePurchaseEventWhere(
          ctx.db,
          "purchase",
          { orderId: "DISTINCT-ACCEPTED-ORDER" },
          eq(purchase.id, manualPurchase.id),
        );
      } else {
        await createPurchaseEventRecord(ctx.db, "purchase", {
          vendorId: manualPurchase.vendorId,
          orderId: "MANUAL-ORDER-1",
          date: "2026-09-18",
          statedTotal: moneyToMinor(45),
        });
      }
      const before = {
        purchases: await getDb(ctx.db).select().from(purchase),
        expenses: await getDb(ctx.db)
          .select(dollarExpenseColumns())
          .from(expense),
        observations: await getDb(ctx.db).select().from(sourceOrderObservation),
        stock: await getDb(ctx.db).select().from(inventoryEntry),
      };
      await expect(
        resolveRunFinding(
          ctx.db,
          {
            id: finding.id,
            action: "apply",
            reviewedFingerprint: review.reviewedFingerprint,
          },
          ctx.actor,
        ),
      ).rejects.toThrow(/changed|identity|owns|order|unique/i);
      expect(await getDb(ctx.db).select().from(purchase)).toEqual(
        before.purchases,
      );
      expect(
        await getDb(ctx.db).select(dollarExpenseColumns()).from(expense),
      ).toEqual(before.expenses);
      expect(await getDb(ctx.db).select().from(sourceOrderObservation)).toEqual(
        before.observations,
      );
      expect(await getDb(ctx.db).select().from(inventoryEntry)).toEqual(
        before.stock,
      );
    },
  );

  it("exposes the Product gap for goods an applied replacement leaves unresolved", async () => {
    vi.spyOn(extraction, "auditPurchaseImportBatch").mockResolvedValue({
      findings: [],
    });
    const { manualPurchase, manualExpense, commitInput, importRunId, result } =
      await importOverManualAggregate(false, false, false, false, true);
    expect(result.status).toBe("needs_review");
    const [stopped] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.id, importRunId));
    expect(stopped).toMatchObject({
      status: "needs_review",
      agentSessionId: null,
    });
    expect(stopped?.auditedAt).toBeInstanceOf(Date);
    const beforeReplay = {
      expenses: await getDb(ctx.db)
        .select(dollarExpenseColumns())
        .from(expense),
      observations: await getDb(ctx.db).select().from(sourceOrderObservation),
    };
    expect(await commitPurchaseImport(ctx.db, commitInput, ctx.actor)).toEqual(
      result,
    );
    expect(await commitPurchaseImport(ctx.db, commitInput, ctx.actor)).toEqual(
      result,
    );
    expect(
      await getDb(ctx.db).select(dollarExpenseColumns()).from(expense),
    ).toEqual(beforeReplay.expenses);
    expect(await getDb(ctx.db).select().from(sourceOrderObservation)).toEqual(
      beforeReplay.observations,
    );
    expect(
      await getDb(ctx.db).select().from(run).where(eq(run.id, importRunId)),
    ).toEqual([stopped]);
    const finding = await replacementFinding(manualPurchase.id);
    const review = await prepareSourceOrderReconciliation(
      ctx.db,
      {
        id: finding.id,
        resolution: {
          kind: "replace_lines",
          expenseIds: [manualExpense.shortcode],
          lines: [
            {
              lineIndex: 0,
              expenseId: manualExpense.shortcode,
              productId: null,
            },
          ],
        },
      },
      ctx.actor,
    );
    const input = {
      id: finding.id,
      action: "apply" as const,
      reviewedFingerprint: review.reviewedFingerprint,
    };
    expect(await resolveRunFinding(ctx.db, input, ctx.actor)).toMatchObject({
      status: "applied",
    });
    expect(await resolveRunFinding(ctx.db, input, ctx.actor)).toMatchObject({
      status: "applied",
    });
    const lines = await getDb(ctx.db)
      .select({ id: expense.id })
      .from(expense)
      .where(
        and(eq(expense.purchaseId, manualPurchase.id), notDeleted(expense)),
      );
    expect(
      (
        await expenseChecks.evaluate(
          ctx.db,
          lines.map((line) => line.id),
        )
      ).filter((line) => line.checks.expense_product_resolution === "gap"),
    ).toHaveLength(1);
    expect(await getDb(ctx.db).select().from(inventoryEntry)).toEqual([]);
  });

  it("associates equivalent evidence instead of duplicating a manual Purchase whose Expense is already identified", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor, {
      vendor: {
        name: `Manual conflict vendor ${crypto.randomUUID()}`,
        website: "https://shop.example.test",
        browserDomains: ["shop.example.test"],
      },
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: party.id,
    });
    const existingProduct = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Already-identified manual product" }),
      ctx.actor,
    );
    // This member already fully recorded the order by hand: a Purchase, an
    // Expense, AND its Product — nothing here is a replaceable aggregate.
    const manualPurchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "MANUAL-ORDER-2",
      date: "2026-09-19",
      statedTotal: moneyToMinor(18),
    });
    const manualExpense = await createPurchaseEventRecord(ctx.db, "expense", {
      purchaseId: manualPurchase.id,
      name: "Already-identified manual product",
      cost: 1800n,
      date: "2026-09-19",
      lineKind: "principal",
      costType: "materials",
      trade: "other",
      future: false,
      productId: existingProduct.entityId,
      productQuantity: 1,
    });

    const run = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
      trigger: "manual",
    });
    const prepareInput = {
      _runExecution: {
        runId: run.id,
        operationId: "prepare:manual-order-2",
        itemOperationIds: ["prepare-item:manual-order-2"],
      },
      orders: [
        {
          stableOrderId: "manual-order-2",
          itemOperationId: "prepare-item:manual-order-2",
          source: {
            kind: "vendor_export" as const,
            externalKey: "manual-conflict:order:1",
            checksum: checksum("7"),
          },
          evidenceChecksum: checksum("8"),
          extractionRevision: "manual-conflict@fixture-1",
          extraction: {
            status: "ready" as const,
            candidate: {
              orderId: "MANUAL-ORDER-2",
              orderedAt: "2026-09-19T12:00:00.000Z",
              merchant: "Example",
              currency: "USD",
              printedGrandTotal: 18,
              lines: [
                {
                  title: "Already-identified manual product",
                  amount: 18,
                  lineKind: "principal" as const,
                },
              ],
              payments: [],
              allShipmentsDelivered: false,
            },
          },
          lineIds: ["manual-order-2:line-1"],
          primaryDocumentImageId: null,
          screenshotImageId: null,
        },
      ],
    };
    await preparePurchaseImport(ctx.db, prepareInput, ctx.actor);

    const commitInput = commitPurchaseImportInput.parse({
      _runExecution: { runId: run.id, operationId: "commit:manual-order-2" },
      prepareOperationId: prepareInput._runExecution.operationId,
      defaultTrade: "other" as const,
      resolutions: [
        {
          stableOrderId: "manual-order-2",
          stableLineId: "manual-order-2:line-1",
          resolution: {
            kind: "existing" as const,
            productId: (
              await getDb(ctx.db)
                .select({ shortcode: product.shortcode })
                .from(product)
                .where(eq(product.id, existingProduct.entityId))
            )[0]!.shortcode,
          },
        },
      ],
    });
    const result = await commitPurchaseImport(ctx.db, commitInput, ctx.actor);
    expect(result.items[0]?.outcome).toBe("updated");
    expect(result.items[0]?.findingCount).toBe(0);

    const replayRun = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: account.id,
      trigger: "manual",
    });
    const replayPreparation = {
      ...prepareInput,
      _runExecution: {
        runId: replayRun.id,
        operationId: "prepare:manual-order-2-replay",
        itemOperationIds: ["prepare-item:manual-order-2-replay"],
      },
      orders: prepareInput.orders.map((order) => ({
        ...order,
        itemOperationId: "prepare-item:manual-order-2-replay",
      })),
    };
    await preparePurchaseImport(ctx.db, replayPreparation, ctx.actor);
    const replay = await commitPurchaseImport(
      ctx.db,
      {
        ...commitInput,
        _runExecution: {
          runId: replayRun.id,
          operationId: "commit:manual-order-2-replay",
        },
        prepareOperationId: replayPreparation._runExecution.operationId,
      },
      ctx.actor,
    );
    expect(replay.items[0]).toMatchObject({
      outcome: "replayed",
      findingCount: 0,
    });

    const purchasesForOrder = await getDb(ctx.db)
      .select({ id: purchase.id })
      .from(purchase)
      .where(eq(purchase.orderId, "MANUAL-ORDER-2"));
    expect(purchasesForOrder).toHaveLength(1);

    const liveExpenses = await getDb(ctx.db)
      .select({ id: expense.id })
      .from(expense)
      .where(
        and(
          eq(expense.purchaseId, manualPurchase.id),
          isNull(expense.deletedAt),
        ),
      );
    // No second Expense was created, and the original manual line survives
    // untouched.
    expect(liveExpenses).toEqual([{ id: manualExpense.id }]);

    const findings = await getDb(ctx.db)
      .select({ kind: runFinding.kind })
      .from(runFinding)
      .where(eq(runFinding.entityId, manualPurchase.id));
    expect(findings).toEqual([]);
  });
});
