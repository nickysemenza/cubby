import { emailLinkState } from "@cubby/schemas/email-fields";
import {
  type ShortcodeFor,
  parseEntityId,
  vendorShortcode,
} from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import {
  CHAT_PROVIDERS,
  FAST_MODEL,
  QUALITY_MODEL,
} from "@cubby/schemas/values/ai/models";
import { SHORTCODE_PREFIX } from "@cubby/schemas/values/shortcode";
import { GENERIC_SENDER_ADDRESSES } from "@cubby/schemas/vendor-import-fields";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { Client } from "pg";
import { createRepoEntity } from "tooling/factories/repo";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { emailReviewsRead as emailReview } from "~/domains/email/server/repo/email-decision-sql";
import { updateEmailStateWhere } from "~/domains/email/server/repo/email-state-mutations";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import {
  createPurchaseEventRecord,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { withEmailEvidenceWrite } from "~/domains/purchase-import/server/repo/email-evidence-write-scope";
import { recordEmailClassificationObservation } from "~/domains/purchase-import/server/repo/gmail/observations";
import { saveMailboxMetadata } from "~/domains/purchase-import/server/repo/gmail/persistence";
import { reviewEmailEvidence } from "~/domains/purchase-import/server/repo/mail-decision-review";
import { promoteHistoricalAcceptedObservation } from "~/domains/purchase-import/server/repo/reconciliation-observations";
import { runRequestPreflight } from "~/domains/purchase-import/server/service/execution-transport";
import { reviewOrderTarget } from "~/domains/purchase-money/server/repo/order-purchase-review";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { readRunById } from "~/domains/run/server/repo/run";
import {
  canDispatchRunCoordinator,
  controlRun,
  markRunFailed,
} from "~/domains/run/server/repo/run-control";
import { loadRunDetail } from "~/domains/run/server/repo/run-detail";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { kernelCtx } from "~/domains/run/server/service/suggestion-sweep.fixtures";
import { pollUntil } from "~/lib/retry";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { gatewayFetchThrough } from "~/server/ai/gateway-request";
import { withCfEnv } from "~/server/cf-env";
import { account } from "~/server/db/auth.schema";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import {
  aiUsage,
  decision,
  emailRetrievalFailure,
  entityExternalId,
  externalSource,
  orderMail,
  email as emailTable,
  run,
  runOperation,
  sourceTransactionRecord,
  vendor,
  vendorAccount,
  purchase,
} from "~/server/db/schema";
import { productionBlobStorage } from "~/server/generic/blob-storage/repo/blob-storage";
import { createTestSqlStorage } from "~/server/machinery/cron-gate/cron-gate.fixtures";
import { CronGateDurableObjectImpl } from "~/server/machinery/cron-gate/durable-object-impl";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import type { BackgroundJobMessage } from "~/server/worker/background-jobs";
import type { PageJson } from "~/server/workflows/background-tasks/direct-page";
import { executeBackgroundJobV4 } from "~/server/workflows/background-tasks/dispatch-v4";
import { discoverPurchases } from "~/server/workflows/catch-up";

import { startControlledMailImport } from "../operations/gmail/controlled-import";
import {
  preparePurchaseImport,
  commitPurchaseImport,
} from "../operations/import-orders";
import {
  readMailImportOutcomes,
  resolveMail,
  searchMail,
  settleMail,
} from "../operations/mail-tool";
import {
  mailSource,
  memberImport,
  prepareMemberImport,
  retainedMailFixture,
} from "../operations/order-import.fixtures";
import { startImportRunFixture } from "../service/import-run.fixtures";
import { writeOutcomeReceipts } from "../service/run-outcome.fixtures";
import { retainedControlledMailIds } from "./controlled-mail-import";
import {
  admitMailImport,
  hasPrioritySenderRecheckCandidates,
  importPendingEmails,
  loadMailImportBucketContext,
  mailEmailImportBucketSql,
  prioritySenderCursor,
  readyOrderMailJoin,
  startMailImport,
} from "./mail-import-run";
import { readMailImportSettings, setMailImport } from "./mail-import-settings";
import { collectPlanNodes } from "./mail-plan.fixtures";
import {
  MAIL_IMPORT_ATTEMPTS_PER_REVISION,
  MAIL_SOURCE_TRANSFER_OPERATION,
  MAIL_TRANSIENT_RETRIES_PER_REVISION,
} from "./mail-run-membership";
import { setSenderAttribution } from "./sender-attribution";

// A client binds `query` when it connects, so watch before the pool opens.
let onStatement:
  | ((text: string, values: unknown) => void | Promise<unknown>)
  | undefined;
const query = Client.prototype.query;
Object.assign(Client.prototype, {
  query(this: Client, ...args: unknown[]) {
    const statement = z.object({ text: z.string() }).safeParse(args[0]).data;
    const ready = statement && onStatement?.(statement.text, args[1]);
    // A returned promise holds the statement back until it settles.
    return ready
      ? ready.then(() => Reflect.apply(query, this, args))
      : Reflect.apply(query, this, args);
  },
});

// Admission must bind original sources without a known Vendor, order, or Mac;
// replay cannot create a second Run, and stale/foreign sources cannot enter it.
describe("mail research admission", () => {
  const ctx = withTestDb();
  const dispatches = () =>
    getDb(ctx.db)
      .select({ id: run.id })
      .from(run)
      .where(
        and(eq(run.purpose, "mail_import"), isNotNull(run.dispatchEventId)),
      );
  const ownerOf = async (orderMailId: typeof orderMail.$inferSelect.id) =>
    (
      await getDb(ctx.db)
        .select({ runId: emailTable.runId })
        .from(emailTable)
        .where(eq(emailTable.orderMailId, orderMailId))
    )[0]?.runId;
  const connectMailbox = async (mailboxId: string, enable = true) => {
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: mailboxId,
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
    if (enable) await setMailImport(ctx.db, { mailboxId, enabled: true });
  };
  // The Run's admitted Emails, frozen at their admitted checksums.
  const frozenSources = async (runId: string) => {
    const [saved] = await getDb(ctx.db)
      .select({ input: run.input })
      .from(run)
      .where(eq(run.id, parseEntityId("run", runId)));
    return mailResearchRunInput.parse(saved?.input).sources;
  };
  async function source(
    options: { subject?: string; bodyText?: string; sender?: string } = {},
  ) {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Research admission member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-message",
      sender: options.sender ?? "receipts@shop.example",
      subject: options.subject ?? "Your receipt",
      receivedAt: new Date("2026-09-01T18:00:00Z"),
      checksum: "a".repeat(64),
      content: {
        snippet: null,
        bodyText: options.bodyText ?? "Workshop admission: $24",
        bodyHtml: null,
      },
    });
    return { party, mail };
  }

  it.each([
    { holder: "needs_review", retired: false },
    { holder: "failed", retired: false },
    { holder: "failed", retired: true },
  ] as const)(
    "reopens an untouched gap once for new accepted evidence of its exact own-account order from a $holder holder (retired: $retired)",
    async ({ holder, retired }) => {
      const { party, mail } = await source({
        subject: "Order SYN-RECOVERY-42 shipped",
        bodyText:
          "Order SYN-RECOVERY-42 shipped. Original itemization is missing.",
      });
      const seller = await createRepoEntity(ctx, "vendor", {
        name: "Synthetic recovery shop",
        orderEmailSenders: ["receipts@shop.example"],
      });
      const accountResult = await createRepoEntity(ctx, "vendorAccount", {
        vendorId: seller.output.id,
        ledgerPartyId: party.shortcode,
      });
      const [vendorAccountRow] = await getDb(ctx.db)
        .select({ id: vendorAccount.id })
        .from(vendorAccount)
        .where(eq(vendorAccount.shortcode, accountResult.output.id));
      if (!vendorAccountRow)
        throw new Error("Synthetic recovery account missing");
      await connectMailbox(mail.mailboxId);
      const [original] = await admitMailImport(ctx.db, {
        ledgerPartyId: party.id,
        userId: ctx.actor.userId,
        mailboxId: mail.mailboxId,
        messageIds: [mail.id],
        automatic: true,
        senderRecheck: {
          sender: "receipts@shop.example",
          vendorId: seller.output.id,
        },
      });
      if (!original) throw new Error("Synthetic unresolved owner missing");
      const block = async (ownerId: string) => {
        await settleMail(ctx.db, {
          mail,
          importRunId: parseEntityId("run", ownerId),
          status: "unsettled",
          detail: "Synthetic missing original",
        });
        await getDb(ctx.db)
          .update(run)
          .set({
            status: holder,
            endedAt: new Date(),
            ...(retired && {
              retiredAt: new Date(),
              retirementReason: "settled",
            }),
          })
          .where(eq(run.id, parseEntityId("run", ownerId)));
      };
      const good = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic recovery mug" }),
        ctx.actor,
      );
      const purchases = new Map<string, ShortcodeFor<"purchase">>();
      const history = async (orderId: string, revision: string) => {
        const capture = await startImportRunFixture(ctx.db, {
          ledgerPartyId: party.id,
          vendorAccountId: vendorAccountRow.id,
          trigger: "manual",
        });
        const stableOrderId = `synthetic-recovery-${orderId}-${revision}`;
        const prepared = await preparePurchaseImport(
          ctx.db,
          {
            _runExecution: {
              runId: capture.id,
              operationId: `prepare:${stableOrderId}`,
            },
            orders: [
              {
                stableOrderId,
                itemOperationId: `item:${stableOrderId}`,
                vendorId: seller.output.id,
                targetPurchaseId: purchases.get(orderId),
                source: {
                  kind: "vendor_export",
                  externalKey: `synthetic-recovery:${orderId}:${revision}`,
                  checksum: revision.repeat(64),
                },
                evidenceChecksum: revision.repeat(64),
                extractionRevision: "synthetic-recovery@1",
                extraction: {
                  status: "ready",
                  candidate: {
                    orderId,
                    orderedAt: "2026-09-01",
                    merchant: "Synthetic recovery shop",
                    currency: "USD",
                    printedGrandTotal: 12,
                    lines: [
                      {
                        title: "Synthetic recovery mug",
                        amount: 12,
                        quantity: 1,
                        lineKind: "principal",
                      },
                    ],
                    payments: [],
                  },
                },
                lineIds: ["synthetic-mug"],
                primaryDocumentImageId: null,
                screenshotImageId: null,
              },
            ],
          },
          ctx.actor,
        );
        const imported = await commitPurchaseImport(
          ctx.db,
          {
            _runExecution: {
              runId: capture.id,
              operationId: `commit:${stableOrderId}`,
            },
            prepareOperationId: prepared.operationId,
            defaultTrade: "other",
            resolutions: [
              {
                stableOrderId,
                stableLineId: "synthetic-mug",
                resolution: { kind: "existing", productId: good.id },
              },
            ],
          },
          ctx.actor,
        );
        const result = imported.items[0];
        expect(result?.outcome).not.toBe("conflict");
        if (!result?.purchaseId)
          throw new Error("Synthetic accepted receipt missing");
        const [acceptedPurchase] = await getDb(ctx.db)
          .select({ vendorAccountId: purchase.vendorAccountId })
          .from(purchase)
          .where(eq(purchase.shortcode, result.purchaseId));
        expect(acceptedPurchase?.vendorAccountId).toBe(vendorAccountRow.id);
        purchases.set(orderId, result.purchaseId);
      };
      await history("SYN-RECOVERY-42", "a");
      await block(original.row.id);
      const owner = () => ownerOf(mail.id);
      const attempts = async () =>
        (
          await getDb(ctx.db)
            .select({ importAttempts: emailTable.importAttempts })
            .from(emailTable)
            .where(eq(emailTable.orderMailId, mail.id))
        )[0]?.importAttempts;
      expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
      expect(await owner()).toBe(original.row.id);
      await history("SYN-OTHER-ORDER", "b");
      expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
      expect(await owner()).toBe(original.row.id);
      await history("SYN-RECOVERY-42", "c");
      // Plain admission of this checksum already used every attempt; a new
      // revision starts its own count.
      await getDb(ctx.db)
        .update(emailTable)
        .set({
          importAttempts: {
            revision: mail.rawChecksum,
            count: MAIL_IMPORT_ATTEMPTS_PER_REVISION,
          },
          // A counter is not an Email change the recheck compares.
          updatedAt: sql`${emailTable.updatedAt}`,
        })
        .where(eq(emailTable.orderMailId, mail.id));
      expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
      const successor = await owner();
      expect(successor).not.toBe(original.row.id);
      if (!successor)
        throw new Error("New exact evidence must admit a successor");
      expect((await attempts())?.count).toBe(1);
      expect(await frozenSources(original.row.id)).toEqual([
        { orderMailId: mail.id, checksum: mail.rawChecksum },
      ]);
      await block(successor);
      // Releasing part of a roster clears the replay key; the revision fence
      // lives in the frozen input and still refuses the same revision.
      await getDb(ctx.db)
        .update(run)
        .set({ clientKey: null })
        .where(eq(run.id, successor));
      expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
      expect(await owner()).toBe(successor);
      // A Purchase edit is not new source evidence and cannot reset reasoning.
      await updatePurchaseEventWhere(
        ctx.db,
        "purchase",
        { statedTotal: 1300n },
        eq(purchase.orderId, "SYN-RECOVERY-42"),
      );
      expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
      expect(await owner()).toBe(successor);
      // A transient failure of that revision's active first attempt retries it.
      await getDb(ctx.db)
        .update(run)
        .set({ status: "running", endedAt: null })
        .where(eq(run.id, successor));
      expect(
        await markRunFailed(ctx.db, {
          runId: successor,
          failureCode: "agent_transient",
        }),
      ).toMatchObject({ failed: true });
      const retried = await owner();
      expect(retried).not.toBe(successor);
      // A transient retry spends the transient budget, not an admission.
      expect(await attempts()).toMatchObject({ count: 1, transient: 1 });
    },
  );
  // Unchanged evidence buys no second Run: a sender mapping the holder's
  // coordinator already read is not new, while the order it waits on is.
  it("learns a sender and reopens its unresolved mail in the same sweep", async () => {
    const { party, mail } = await source();
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic service merchant",
    });
    await connectMailbox(mail.mailboxId);
    const [holder] = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail.mailboxId,
      messageIds: [mail.id],
      automatic: true,
    });
    if (!holder) throw new Error("Missing original holder");
    await settleMail(ctx.db, {
      mail,
      importRunId: holder.row.id,
      status: "unsettled",
      detail: "Waiting for the seller",
      judgment: {
        kind: "unresolved",
        category: "missing_evidence",
        reason: "Waiting for the seller",
        waitingOn: {
          kind: "order",
          orderId: "SYN-WAIT-19",
          vendorId: seller.id,
        },
      },
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.id, holder.row.id));
    // A different order proves the sender without satisfying the order wait.
    const proof = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId: mail.mailboxId,
      sender: mail.sender,
      messageId: "proof-receipt",
      checksum: "d".repeat(64),
    });
    await memberImport(ctx.db, ctx.actor, {
      key: "proof-receipt",
      orders: [
        {
          stableOrderId: "proof-receipt",
          vendorId: vendorShortcode.parse(seller.shortcode),
          source: mailSource(proof),
          extraction: {
            status: "ready",
            candidate: {
              orderId: "SYN-OTHER-20",
              orderedAt: "2026-10-01T12:00:00Z",
              merchant: seller.name,
              currency: "USD",
              printedGrandTotal: 10,
              lines: [
                {
                  title: "Synthetic service",
                  amount: 10,
                  quantity: 1,
                  lineKind: "principal",
                },
              ],
              payments: [],
              allShipmentsDelivered: true,
            },
          },
        },
      ],
    });
    await getDb(ctx.db)
      .update(vendor)
      .set({ orderEmailSenders: [], orderEmailSenderPolicies: {} })
      .where(eq(vendor.id, seller.id));
    expect(
      (await importPendingEmails(ctx.db, { learnSenders: true })).errors,
    ).toEqual([]);
    const [learned] = await getDb(ctx.db)
      .select()
      .from(vendor)
      .where(eq(vendor.id, seller.id));
    expect(learned?.orderEmailSenders).toContain(mail.sender);
    const [current] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.orderMailId, mail.id));
    expect(current?.runId).not.toBe(holder.row.id);
    if (!current?.runId) throw new Error("Missing successor");
    expect(await frozenSources(current.runId)).toEqual([
      { orderMailId: mail.id, checksum: mail.rawChecksum },
    ]);
  });

  it("readmits a waiting Email when its awaited order arrives, not for a sender mapping its claim already saw", async () => {
    const { party, mail } = await source({
      subject: "Order SYN-WAIT-7 shipped",
      bodyText: "Your order SYN-WAIT-7 shipped.",
    });
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic waiting shop",
      orderEmailSenders: ["receipts@shop.example"],
    });
    const [sellerRow] = await getDb(ctx.db)
      .select({ id: vendor.id })
      .from(vendor)
      .where(eq(vendor.shortcode, seller.output.id));
    if (!sellerRow) throw new Error("Synthetic waiting Vendor missing");
    await connectMailbox(mail.mailboxId);
    const [holder] = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail.mailboxId,
      messageIds: [mail.id],
      automatic: true,
    });
    if (!holder) throw new Error("Synthetic holder missing");
    await getDb(ctx.db)
      .insert(runOperation)
      .values({
        runId: holder.row.id,
        operationId: "claim:synthetic",
        kind: "claim_next_work",
        state: "completed",
        inputFingerprint: "synthetic",
        result: {
          kind: "email",
          email: {
            mailboxId: mail.mailboxId,
            messageId: mail.messageId,
            checksum: mail.rawChecksum,
          },
          known: { senderVendor: { id: seller.output.id } },
        },
      });
    await settleMail(ctx.db, {
      mail,
      importRunId: holder.row.id,
      status: "unsettled",
      detail: "The confirmation of SYN-WAIT-7 is not imported yet.",
      judgment: {
        kind: "unresolved",
        reason: "The confirmation of SYN-WAIT-7 is not imported yet.",
        category: "source_held",
        waitingOn: { kind: "order", orderId: "SYN-WAIT-7", vendorId: null },
      },
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.id, holder.row.id));
    const owner = () => ownerOf(mail.id);
    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    expect(await owner()).toBe(holder.row.id);
    await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: sellerRow.id,
      orderId: "#syn-wait-7",
    });
    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    const successor = await owner();
    expect(successor).not.toBe(holder.row.id);
    // The same settlement readmits once.
    if (!successor) throw new Error("The awaited order must readmit the Email");
    await settleMail(ctx.db, {
      mail,
      importRunId: successor,
      status: "unsettled",
      detail: "Still waiting.",
      judgment: {
        kind: "unresolved",
        reason: "Still waiting.",
        category: "source_held",
        waitingOn: { kind: "order", orderId: "SYN-WAIT-7", vendorId: null },
      },
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.id, successor));
    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    expect(await owner()).toBe(successor);
  });

  /** One mail that waits for its order, and the shops the order can be at. */
  async function waitingMail(orderId: string) {
    const { party, mail } = await source({
      subject: `Order ${orderId} shipped`,
      bodyText: `Your order ${orderId} shipped.`,
    });
    const makeShop = async (name: string) => {
      const shop = await insertWithShortcode(ctx.db, "vendor", { name });
      const own = await insertWithShortcode(ctx.db, "vendorAccount", {
        vendorId: shop.id,
        ledgerPartyId: party.id,
      });
      return { id: shop.id, accountId: own.id };
    };
    const [awaited, sibling] = await Promise.all([
      makeShop("Synthetic awaited shop"),
      makeShop("Synthetic sibling shop"),
    ]);
    await connectMailbox(mail.mailboxId);
    const holder = async () => {
      const runId = await ownerOf(mail.id);
      if (!runId) throw new Error("Synthetic holder missing");
      return runId;
    };
    return {
      party,
      awaited,
      sibling,
      /** The Run that holds the mail reads it and leaves it waiting. */
      wait: async (
        vendorId: string | null,
        judgment?: Parameters<typeof settleMail>[1]["judgment"],
      ) => {
        const runId = await holder();
        await settleMail(ctx.db, {
          mail,
          importRunId: runId,
          status: "unsettled",
          detail: "Waiting for the order.",
          judgment: judgment ?? {
            kind: "unresolved",
            reason: "Waiting for the order.",
            category: "source_held",
            waitingOn: { kind: "order", orderId, vendorId },
          },
        });
        await getDb(ctx.db)
          .update(run)
          .set({ status: "completed", endedAt: new Date() })
          .where(eq(run.id, runId));
      },
      /** Whether a discovery pass gives the mail to a new Run. */
      wakes: async () => {
        const before = await holder();
        expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
        return (await holder()) !== before;
      },
      admit: () =>
        admitMailImport(ctx.db, {
          ledgerPartyId: party.id,
          userId: ctx.actor.userId,
          mailboxId: mail.mailboxId,
          messageIds: [mail.id],
          automatic: true,
        }),
      /** Discovery fetches the unchanged mail again; only Gmail's history id moved. */
      refetch: async () => {
        const changed = () =>
          getDb(ctx.db)
            .select({ at: emailTable.updatedAt })
            .from(emailTable)
            .where(eq(emailTable.orderMailId, mail.id));
        const [before] = await changed();
        await saveMailboxMetadata(
          ctx.db,
          fromPartial({
            ledgerPartyId: party.id,
            mail: {
              mailboxId: mail.mailboxId,
              messageId: mail.messageId,
              historyId: crypto.randomUUID(),
              labelIds: [],
            },
            checksum: mail.rawChecksum,
            executionPolicy: "classification_only",
          }),
        );
        const [after] = await changed();
        expect(after!.at.getTime()).toBeGreaterThan(before!.at.getTime());
      },
      /** A member's own decision on the mail, unless another actor is named. */
      decide: (
        field: string,
        value: (typeof decision.$inferInsert)["value"],
        actorKind: (typeof decision.$inferInsert)["actorKind"] = "member",
        at = new Date(),
      ) =>
        getDb(ctx.db)
          .insert(decision)
          .values({
            channel: "assignment",
            kind: "set",
            subject: `email:${mail.emailId}`,
            slot: field,
            field,
            value,
            actorKind,
            actorId: ctx.actor.userId,
            at,
          }),
      /** A coordinator claims the mail for its holder and settles nothing. */
      claim: async () => {
        await insertOperation(getDb(ctx.db), {
          runId: parseEntityId("run", await holder()),
          operationId: "claim:synthetic-failure",
          kind: "claim_next_work",
          inputFingerprint: "synthetic-failure",
          state: "completed",
          result: {
            kind: "email",
            email: { mailboxId: mail.mailboxId, messageId: mail.messageId },
          },
        });
      },
      /** A receipt Run settles the mail without holding it. */
      settleElsewhere: async () => {
        const session = await startImportRunFixture(ctx.db, {
          ledgerPartyId: party.id,
          vendorAccountId: awaited.accountId,
          trigger: "manual",
        });
        await settleMail(ctx.db, {
          mail,
          importRunId: null,
          receiptRunId: parseEntityId("run", session.id),
          memberSessionReceipt: true,
          status: "unsettled",
          detail: "Left open in a session.",
          judgment: {
            kind: "unresolved",
            category: "member_decision",
            reason: "Left open in a session.",
          },
        });
      },
      /** The member confirms that the sender is the awaited shop. */
      confirmSender: async () => {
        const [shop] = await getDb(ctx.db)
          .select({ code: vendor.shortcode })
          .from(vendor)
          .where(eq(vendor.id, awaited.id));
        await withTransaction(ctx.db, (tx) =>
          setSenderAttribution(
            tx,
            {
              sender: "receipts@shop.example",
              vendorId: vendorShortcode.parse(shop?.code),
              expectedVendorIds: [],
            },
            ctx.actor,
          ),
        );
      },
      holder,
      sources: async () => frozenSources(await holder()),
      mailId: mail.id,
      outcomeField: `outcome:${mail.rawChecksum}`,
      checksum: mail.rawChecksum,
    };
  }

  const newestDone = {
    receivedAt: null,
    afterId: null,
    skipped: [],
    done: true,
  };

  // Separate read transactions took 61 statements for this page.
  it("rechecks an unchanged page in few statements", async () => {
    const w = await waitingMail("SYN-QUIET-1");
    await w.admit();
    await w.wait(w.awaited.id);
    const page = await expectStatementBudget(
      () =>
        importPendingEmails(ctx.db, {
          pending: newestDone,
          learnSenders: true,
        }),
      { statements: 22, parameters: 110 },
    );
    expect(page).toMatchObject({ errors: [], resume: null });
  });

  it("readmits an email waiting on an order when a Purchase with another order id gains that number as a platform_order_id", async () => {
    const w = await waitingMail("SYN-PLATFORM-9");
    await w.admit();
    await w.wait(w.awaited.id);
    expect(await w.wakes()).toBe(false);

    const existing = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: w.awaited.id,
      vendorAccountId: w.awaited.accountId,
      orderId: "SYN-DIFFERENT-1",
    });
    expect(await w.wakes()).toBe(false);

    await getDb(ctx.db)
      .insert(externalSource)
      .values({ slug: "shop", label: "Shop" })
      .onConflictDoNothing();
    await getDb(ctx.db).insert(entityExternalId).values({
      entityKind: "purchase",
      entityId: existing.id,
      source: "shop",
      kind: "platform_order_id",
      externalId: "Order #syn-platform-9",
    });
    expect(await w.wakes()).toBe(true);
    // The same external-id settlement readmits once.
    await w.wait(w.awaited.id);
    expect(await w.wakes()).toBe(false);
  });

  // One read transaction still stops, and resumes, where separate ones did.
  it.each([
    {
      during: "the newest-first pass reads a held-back mailbox's switch",
      statement: '"AppSettings"',
      newest: true,
      heldBack: true,
      expected: { pending: { done: false }, resume: null },
    },
    {
      during: "the recheck reads a held-back mailbox's switch",
      statement: '"AppSettings"',
      heldBack: true,
      expected: { resume: { stage: 0 } },
    },
    {
      during: "the page is read",
      statement: '"Email"."orderMailId" is not null',
      expected: { resume: { mailbox: null, stage: 0 } },
    },
    {
      during: "the page has no first admission",
      statement: '"EmailRetrievalFailure"',
      expected: { resume: { stage: 0 } },
    },
    {
      during: "the last read of a page without a verified sender",
      statement: '"Run"."skillRevision" <>',
      expected: { resume: null },
    },
    {
      during: "the sender recheck finds no order number",
      statement: 'select "orderMailId", "orderKeys"',
      verified: true,
      expected: { resume: { stage: 4 } },
    },
  ])(
    "keeps its place when time runs out while $during",
    async ({ statement, newest, heldBack, verified, expected }) => {
      const w = await waitingMail(verified ? "" : "SYN-EDGE-1");
      if (verified)
        await getDb(ctx.db)
          .update(vendor)
          .set({ orderEmailSenders: ["receipts@shop.example"] })
          .where(eq(vendor.id, w.awaited.id));
      await w.admit();
      await w.wait(null, {
        kind: "unresolved",
        reason: "Synthetic gap.",
        category: "missing_evidence",
      });
      // After a member's cancel, a known sender alone readmits nothing.
      if (heldBack || verified)
        await getDb(ctx.db)
          .update(run)
          .set({
            status: "failed",
            failureCode: heldBack ? "agent_transient" : "user_cancelled",
          })
          .where(eq(run.purpose, "mail_import"));
      let expired = false;
      const late: string[] = [];
      const deadline = new Date();
      deadline.getTime = () => (expired ? 0 : Number.MAX_SAFE_INTEGER);
      onStatement = (text) => {
        if (expired) late.push(text);
        else expired = text.includes(statement);
      };
      try {
        const page = await importPendingEmails(ctx.db, {
          pending: newest ? undefined : newestDone,
          claim: { deadline },
        });
        expect(expired).toBe(true);
        expect(page).toMatchObject({ errors: [], ...expected });
        // No sender attribution starts once time is out.
        expect(late.filter((text) => text.includes("scoped_emails"))).toEqual(
          [],
        );
      } finally {
        onStatement = undefined;
      }
    },
  );

  it("admits once when a page keeps running out of time and resuming", async () => {
    const w = await waitingMail("SYN-CUT-1");
    await w.admit();
    await w.wait(w.awaited.id);
    await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: w.awaited.id,
      vendorAccountId: w.awaited.accountId,
      orderId: "SYN-CUT-1",
    });
    const stages: number[] = [];
    let page: Awaited<ReturnType<typeof importPendingEmails>> | undefined;
    // Each call may check the clock once more than the one before it.
    for (let checks = 1; !page || page.resume; checks++) {
      if (checks > 40) throw new Error("The page never finished");
      let left = checks;
      const deadline = new Date();
      deadline.getTime = () => (left-- > 0 ? Number.MAX_SAFE_INTEGER : 0);
      page = await importPendingEmails(ctx.db, {
        pending: newestDone,
        after: page?.after ?? null,
        resume: page?.resume ?? null,
        claim: { deadline },
      });
      expect(page.errors).toEqual([]);
      if (page.resume) stages.push(page.resume.stage);
    }
    expect(stages).toEqual([...stages].sort((a, b) => a - b));
    expect(new Set(stages).size).toBeGreaterThan(1);
    // The first admission and the one its order caused.
    expect(await dispatches()).toHaveLength(2);
  });

  it.each([
    { order: "older", decided: "nothing", wakes: true },
    { order: "newer", decided: "nothing", wakes: true },
    { order: "older", decided: "after the reading", wakes: false },
    { order: "newer", decided: "after the reading", wakes: false },
    { order: "newer", decided: "before the reading", wakes: true },
  ] as const)(
    "a wait for the $order order, fetched again, wakes unless a member decided later (decided: $decided)",
    async ({ order, decided, wakes }) => {
      const w = await waitingMail("SYN-REFETCH-1");
      const book = () =>
        createPurchaseEventRecord(ctx.db, "purchase", {
          vendorId: w.awaited.id,
          vendorAccountId: w.awaited.accountId,
          orderId: "SYN-REFETCH-1",
        });
      const decide = () =>
        w.decide(w.outcomeField, {
          kind: "unresolved",
          category: "member_decision",
          reason: "A member left this open.",
        });
      await w.admit();
      if (order === "older") await book();
      if (decided === "before the reading") await decide();
      await w.wait(w.awaited.id);
      if (decided === "after the reading") await decide();
      if (order === "newer") await book();
      await w.refetch();
      expect(await w.wakes()).toBe(wakes);
      if (!wakes) return;
      // The same order wakes the mail once, however often it is fetched.
      await w.wait(w.awaited.id);
      await w.refetch();
      expect(await w.wakes()).toBe(false);
    },
  );

  it("still wakes an unfetched wait whose own reading stored a member's judgment", async () => {
    const w = await waitingMail("SYN-REFETCH-2");
    await w.admit();
    await w.wait(w.awaited.id);
    // A Member session stores its judgment just after the outcome it settles.
    await w.decide(w.outcomeField, {
      kind: "unresolved",
      category: "source_held",
      reason: "Waiting for the order.",
    });
    await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: w.awaited.id,
      vendorAccountId: w.awaited.accountId,
      orderId: "SYN-REFETCH-2",
    });
    expect(await w.wakes()).toBe(true);
  });

  it("wakes a purchaser question for the member's answer after the mail is fetched again", async () => {
    const w = await waitingMail("SYN-REFETCH-3");
    await w.admit();
    await w.wait(null, {
      kind: "unresolved",
      reason: "Synthetic purchaser question.",
      category: "identity_ambiguity",
      question: "purchaser",
    });
    await w.decide("purchaser", {
      partyId: w.party.id,
      checksum: w.checksum,
    });
    await w.refetch();
    expect(await w.wakes()).toBe(true);
  });

  it.each([
    { later: "nothing", readmits: true },
    { later: "a member's outcome", readmits: false },
    { later: "a member's review status", readmits: false },
    { later: "an agent's outcome for the member", readmits: false },
    { later: "an outcome Cubby reopened", readmits: false },
    { later: "another Run's outcome", readmits: false },
    { later: "a member's purchaser answer", readmits: true },
    { later: "an automatic review", readmits: true },
  ] as const)(
    "a confirmed sender readmits a fetched-again gap unless it was judged later (later: $later)",
    async ({ later, readmits }) => {
      const w = await waitingMail("SYN-SENDER-1");
      await w.admit();
      await w.wait(null, {
        kind: "unresolved",
        category: "identity_ambiguity",
        reason: "Synthetic unknown seller.",
      });
      const original = await w.holder();
      const open = {
        kind: "unresolved",
        category: "member_decision",
        reason: "Left open.",
      };
      if (later === "a member's outcome") await w.decide(w.outcomeField, open);
      if (later === "a member's review status")
        await w.decide(`review-status:${crypto.randomUUID()}`, "resolved");
      if (later === "an agent's outcome for the member")
        await w.decide(w.outcomeField, open, "agent");
      if (later === "an outcome Cubby reopened")
        await w.decide(w.outcomeField, open, "system");
      if (later === "another Run's outcome") await w.settleElsewhere();
      if (later === "a member's purchaser answer")
        await w.decide("purchaser", {
          partyId: w.party.id,
          checksum: w.checksum,
        });
      if (later === "an automatic review")
        await w.decide("review:synthetic:refresh", {}, "system");
      await w.refetch();
      // Fetching the mail again is not evidence.
      expect(await w.wakes()).toBe(false);
      await w.confirmSender();
      expect(await w.wakes()).toBe(readmits);
      if (!readmits) return;
      expect(await w.holder()).not.toBe(original);
      expect(await w.sources()).toEqual([
        { orderMailId: w.mailId, checksum: w.checksum },
      ]);
      const [email] = await getDb(ctx.db)
        .select({ status: emailTable.status })
        .from(emailTable)
        .where(eq(emailTable.orderMailId, w.mailId));
      expect(email?.status).toBe("researching");
      // The same confirmed sender readmits the mail once.
      await w.wait(null, {
        kind: "unresolved",
        category: "identity_ambiguity",
        reason: "Synthetic unknown seller.",
      });
      await w.refetch();
      expect(await w.wakes()).toBe(false);
    },
  );

  it("keeps a question Cubby reopened when the sender is confirmed and the mail was not fetched again", async () => {
    const w = await waitingMail("SYN-SENDER-2");
    await w.admit();
    await w.wait(null, {
      kind: "unresolved",
      category: "identity_ambiguity",
      reason: "Synthetic unknown seller.",
    });
    // Reopening stores a Decision and leaves the mail's row alone.
    await w.decide(
      w.outcomeField,
      {
        kind: "unresolved",
        category: "missing_evidence",
        reason: "Synthetic reopened question.",
      },
      "system",
    );
    await w.confirmSender();
    expect(await w.wakes()).toBe(false);
  });

  it("keeps a member's decision made at the instant of the reading's outcome", async () => {
    const w = await waitingMail("SYN-SENDER-3");
    await w.admit();
    await w.wait(null, {
      kind: "unresolved",
      category: "identity_ambiguity",
      reason: "Synthetic unknown seller.",
    });
    const [outcome] = await getDb(ctx.db)
      .select({ at: runOperation.completedAt })
      .from(runOperation)
      .where(
        and(
          eq(runOperation.runId, parseEntityId("run", await w.holder())),
          eq(runOperation.kind, "target_outcome"),
        ),
      );
    if (!outcome?.at) throw new Error("Synthetic outcome missing");
    await w.decide(
      w.outcomeField,
      {
        kind: "unresolved",
        category: "member_decision",
        reason: "Left open.",
      },
      "member",
      outcome.at,
    );
    await w.refetch();
    await w.confirmSender();
    expect(await w.wakes()).toBe(false);
  });

  it.each([
    { judged: "never", readmits: true },
    { judged: "by a member", readmits: false },
    { judged: "by an agent for the member", readmits: false },
    { judged: "by Cubby reopening it", readmits: false },
    { judged: "by another Run", readmits: false },
    { judged: "by another Run before the failure", readmits: false },
  ] as const)(
    "a confirmed sender readmits mail its failed Run never settled unless it was judged since (judged: $judged)",
    async ({ judged, readmits }) => {
      const w = await waitingMail("SYN-SENDER-4");
      await w.admit();
      await w.claim();
      const original = parseEntityId("run", await w.holder());
      if (judged === "by another Run before the failure")
        await w.settleElsewhere();
      await markRunFailed(ctx.db, {
        runId: original,
        failureCode: "agent_failed",
      });
      expect(await w.holder()).toBe(original);
      const open = {
        kind: "unresolved",
        category: "member_decision",
        reason: "Left open.",
      };
      if (judged === "by a member") await w.decide(w.outcomeField, open);
      if (judged === "by an agent for the member")
        await w.decide(w.outcomeField, open, "agent");
      if (judged === "by Cubby reopening it")
        await w.decide(w.outcomeField, open, "system");
      if (judged === "by another Run") await w.settleElsewhere();
      await w.refetch();
      expect(await w.wakes()).toBe(false);
      await w.confirmSender();
      expect(await w.wakes()).toBe(readmits);
    },
  );

  it.each([
    ...[...GENERIC_SENDER_ADDRESSES].map((sender) => ({ sender, reads: 0 })),
    { sender: "orders@acme-gear.example", reads: 1 },
  ])(
    "reads sender evidence $reads times for a page from $sender",
    async ({ sender, reads }) => {
      await source({ sender });
      let evidenceReads = 0;
      onStatement = (text) => {
        if (text.includes("scoped_emails")) evidenceReads++;
      };
      try {
        const page = await importPendingEmails(ctx.db, {
          pending: newestDone,
          learnSenders: true,
        });
        expect(page).toMatchObject({ errors: [], resume: null });
      } finally {
        onStatement = undefined;
      }
      expect(evidenceReads).toBe(reads);
    },
  );

  it.each(["before", "after"])(
    "wakes a wait once for the member's own order at another store, booked %s it",
    async (booked) => {
      const w = await waitingMail("SYN-SIBLING-1");
      const book = () =>
        createPurchaseEventRecord(ctx.db, "purchase", {
          vendorId: w.sibling.id,
          vendorAccountId: w.sibling.accountId,
          orderId: "SYN-SIBLING-1",
        });
      await w.admit();
      if (booked === "before") await book();
      await w.wait(w.awaited.id);
      const early = await w.wakes();
      expect(early).toBe(booked === "before");
      if (booked === "after") await book();
      expect(early || (await w.wakes())).toBe(true);
      await w.wait(w.awaited.id);
      expect(await w.wakes()).toBe(false);
      // The same order, now also at the awaited store, is new.
      await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: w.awaited.id,
        vendorAccountId: w.awaited.accountId,
        orderId: "SYN-SIBLING-1",
      });
      expect(await w.wakes()).toBe(true);
    },
  );

  it.each(["the store that has it", "no store"])(
    "does not wake again for an order at another store when the wait then names %s",
    async (then) => {
      const w = await waitingMail("SYN-SIBLING-2");
      await w.admit();
      await w.wait(w.awaited.id);
      await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: w.sibling.id,
        vendorAccountId: w.sibling.accountId,
        orderId: "SYN-SIBLING-2",
      });
      expect(await w.wakes()).toBe(true);
      await w.wait(then === "no store" ? null : w.sibling.id);
      expect(await w.wakes()).toBe(false);
    },
  );

  it.each(["another member's", "nobody's"])(
    "leaves a wait for an order at another store that is %s",
    async (whose) => {
      const w = await waitingMail("SYN-SIBLING-3");
      await w.admit();
      await w.wait(w.awaited.id);
      const other = await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic other member",
        kind: "member",
      });
      await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: w.sibling.id,
        purchaserOverrideId: whose === "nobody's" ? null : other.id,
        orderId: "SYN-SIBLING-3",
      });
      expect(await w.wakes()).toBe(false);
    },
  );

  it.each(["a store", "no store"])(
    "wakes a wait that names %s once when an older Purchase gets its number",
    async (named) => {
      const w = await waitingMail("SYN-NUMBERED-1");
      const charge = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: w.awaited.id,
        vendorAccountId: w.awaited.accountId,
        orderId: null,
      });
      const vendorId = named === "no store" ? null : w.awaited.id;
      await w.admit();
      await w.wait(vendorId);
      expect(await w.wakes()).toBe(false);
      const number = (orderId: string) =>
        updatePurchaseEventWhere(
          ctx.db,
          "purchase",
          { orderId },
          eq(purchase.id, charge.id),
          ctx.actor,
        );
      await number("SYN-NUMBERED-1");
      expect(await w.wakes()).toBe(true);
      await w.wait(vendorId);
      expect(await w.wakes()).toBe(false);
      // The same number written another way is not new.
      await number("#SYN-NUMBERED-1");
      expect(await w.wakes()).toBe(false);
      await number("Order #SYN-NUMBERED-1");
      expect(await w.wakes()).toBe(false);
    },
  );

  it("reopens six verified signals for one exact order in a single Run", async () => {
    const orderId = "SYN-GROUP-6";
    const subject = `Your order #${orderId} has shipped.`;
    const { party, mail } = await source({ subject, bodyText: subject });
    const shippingSender = "shipping@shop.example";
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic grouped-wait shop",
      orderEmailSenders: [mail.sender!, shippingSender],
    });
    const waiting = [
      mail,
      ...(await Promise.all(
        Array.from({ length: 6 }, (_, index) =>
          retainedMailFixture(ctx.db, {
            ledgerPartyId: party.id,
            mailboxId: mail.mailboxId,
            messageId: `synthetic-group-wait-${index}`,
            checksum: (index + 2).toString(16).repeat(64),
            sender: index === 5 ? "forged@other.example" : shippingSender,
            subject,
            bodyText: subject,
          }),
        ),
      )),
    ];
    const forged = waiting.pop()!;
    await connectMailbox(mail.mailboxId);

    const recordWait = (item: typeof mail, runId: typeof run.$inferSelect.id) =>
      settleMail(ctx.db, {
        mail: item,
        importRunId: runId,
        status: "unsettled",
        detail: "Waiting for the order's Purchase.",
        judgment: {
          kind: "unresolved",
          reason: "Waiting for the order's Purchase.",
          category: "missing_evidence",
          waitingOn: { kind: "order", orderId, vendorId: seller.id },
        },
      });
    const finish = (id: typeof run.$inferSelect.id) =>
      getDb(ctx.db)
        .update(run)
        .set({ status: "completed", endedAt: new Date(), clientKey: null })
        .where(eq(run.id, id));
    const holders = [];
    for (const batch of [waiting.slice(0, 3), [...waiting.slice(3), forged]]) {
      const [holder] = await admitMailImport(ctx.db, {
        ledgerPartyId: party.id,
        userId: ctx.actor.userId,
        mailboxId: mail.mailboxId,
        messageIds: batch.map(({ id }) => id),
        automatic: true,
      });
      if (!holder) throw new Error("Synthetic waits need a holder");
      await getDb(ctx.db)
        .insert(runOperation)
        .values(
          batch
            .filter((item) => item !== forged)
            .map((item) => ({
              runId: holder.row.id,
              operationId: `claim:${item.messageId}`,
              kind: "claim_next_work" as const,
              state: "completed" as const,
              inputFingerprint: "synthetic",
              result: {
                kind: "email",
                email: {
                  mailboxId: item.mailboxId,
                  messageId: item.messageId,
                  checksum: item.rawChecksum,
                },
                known: { senderVendor: { id: seller.shortcode } },
              },
            })),
        );
      for (const item of batch) await recordWait(item, holder.row.id);
      await finish(holder.row.id);
      holders.push(holder.row.id);
    }
    await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: seller.id,
      orderId,
      date: "2026-06-12",
    });

    const owners = () =>
      getDb(ctx.db)
        .select({ id: emailTable.orderMailId, runId: emailTable.runId })
        .from(emailTable)
        .where(
          inArray(
            emailTable.orderMailId,
            [...waiting, forged].map(({ id }) => id),
          ),
        );
    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    const assignments = await owners();
    const grouped = assignments.filter(({ id }) => id !== forged.id);
    expect(grouped).toHaveLength(6);
    const [successor] = new Set(grouped.map(({ runId }) => runId));
    if (!successor) throw new Error("Grouped wait successor missing");
    expect(holders).not.toContain(successor);
    expect(grouped.every(({ runId }) => runId === successor)).toBe(true);
    // The ordinary sweep can reopen the unverified notice independently.
    const forgedOwner = assignments.find(({ id }) => id === forged.id)?.runId;
    if (!forgedOwner) throw new Error("Synthetic forged notice lost its owner");
    expect(forgedOwner).not.toBe(successor);
    expect(await frozenSources(forgedOwner)).toContainEqual({
      orderMailId: forged.id,
      checksum: forged.rawChecksum,
    });
    const expectedSources = waiting.map((item) => ({
      orderMailId: item.id,
      checksum: item.rawChecksum,
    }));
    const roster = await frozenSources(successor);
    expect(roster).toEqual(expect.arrayContaining(expectedSources));
    expect(roster).toHaveLength(expectedSources.length);
    const transfers = await getDb(ctx.db)
      .select({ runId: runOperation.runId, result: runOperation.result })
      .from(runOperation)
      .where(
        and(
          inArray(runOperation.runId, holders),
          eq(runOperation.kind, MAIL_SOURCE_TRANSFER_OPERATION),
          sql`${runOperation.result}->>'toRunId' = ${successor}`,
        ),
      );
    expect(transfers).toEqual(
      expect.arrayContaining(
        holders.map((runId, index) => ({
          runId,
          result: {
            toRunId: successor,
            sources: expect.arrayContaining(
              expectedSources.slice(index * 3, index * 3 + 3),
            ),
          },
        })),
      ),
    );
    expect(transfers).toHaveLength(2);

    for (const item of waiting) await recordWait(item, successor);
    await finish(successor);
    const receipts = await getDb(ctx.db)
      .select({
        checksum: sql<string>`${runOperation.result} #>> '{mailOutcome,checksum}'`,
      })
      .from(runOperation)
      .where(
        and(
          eq(runOperation.runId, successor),
          eq(runOperation.kind, "target_outcome"),
        ),
      );
    expect(receipts.map(({ checksum }) => checksum).sort()).toEqual(
      waiting.map(({ rawChecksum }) => rawChecksum).sort(),
    );
    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    expect((await owners()).filter(({ id }) => id !== forged.id)).toEqual(
      expect.arrayContaining(grouped),
    );
  });

  it("readmits preexisting exact-order waits within the window and fences an id-less second booking", async () => {
    const orderId = "SYN-WAIT-9";
    const subject = `Your order #${orderId} has shipped.`;
    const text = subject;
    const { party, mail } = await source({ subject, bodyText: text });
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic exact-wait shop",
      orderEmailSenders: [mail.sender!],
    });
    const target = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: seller.id,
      orderId,
      date: "2026-06-12",
    });
    const lateOrderId = "SYN-LATE-10";
    const late = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId: mail.mailboxId,
      messageId: "synthetic-newer-order-wait",
      checksum: "f".repeat(64),
      sender: mail.sender,
      subject: `Your order #${lateOrderId} has shipped.`,
      bodyText: `Your order #${lateOrderId} has shipped.`,
    });
    const waiting = [
      mail,
      ...(await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          retainedMailFixture(ctx.db, {
            ledgerPartyId: party.id,
            mailboxId: mail.mailboxId,
            messageId: `synthetic-old-wait-${index}`,
            checksum: (index + 2).toString(16).repeat(64),
            sender: mail.sender,
            subject,
            bodyText: text,
          }),
        ),
      )),
    ];
    await connectMailbox(mail.mailboxId);
    const candidate = {
      orderId: null,
      orderedAt: null,
      merchant: seller.name,
      currency: "USD",
      printedGrandTotal: 9,
      lines: [
        {
          title: "Synthetic bar clamp",
          amount: 9,
          lineKind: "principal" as const,
        },
      ],
      payments: [],
    };
    const prepared = await prepareMemberImport(ctx.db, ctx.actor, {
      key: "idless-old-wait",
      orders: [
        {
          stableOrderId: "idless-old-wait",
          vendorId: vendorShortcode.parse(seller.shortcode),
          source: mailSource(mail),
          distinctFromPurchases: [target.shortcode],
          extraction: {
            status: "ready",
            candidate,
          },
        },
      ],
    });
    const [holder] = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail.mailboxId,
      messageIds: [...waiting, late].map(({ id }) => id),
      automatic: true,
    });
    if (!holder) throw new Error("The synthetic waits need a holder");
    await getDb(ctx.db)
      .insert(runOperation)
      .values(
        [...waiting, late].map((item) => ({
          runId: holder.row.id,
          operationId: `claim:${item.messageId}`,
          kind: "claim_next_work" as const,
          state: "completed" as const,
          inputFingerprint: "synthetic",
          result: {
            kind: "email",
            email: {
              mailboxId: item.mailboxId,
              messageId: item.messageId,
              checksum: item.rawChecksum,
            },
            known: { senderVendor: { id: seller.shortcode } },
          },
        })),
      );
    const recordWait = async (
      source: typeof mail,
      runId: typeof holder.row.id,
      waitedOrderId = orderId,
    ) =>
      settleMail(ctx.db, {
        mail: source,
        importRunId: runId,
        status: "unsettled",
        detail: "Waiting for the order's Purchase.",
        judgment: {
          kind: "unresolved",
          reason: "Waiting for the order's Purchase.",
          category: "missing_evidence",
          waitingOn: {
            kind: "order",
            orderId: waitedOrderId,
            vendorId: seller.id,
          },
        },
      });
    const finish = (id: typeof holder.row.id) =>
      getDb(ctx.db)
        .update(run)
        .set({ status: "completed", endedAt: new Date(), clientKey: null })
        .where(eq(run.id, id));
    for (const item of waiting) await recordWait(item, holder.row.id);
    await recordWait(late, holder.row.id, lateOrderId);
    await finish(holder.row.id);
    const lateTarget = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: seller.id,
      orderId: lateOrderId,
      date: "2026-06-13",
    });
    // Evaluate the prepared target under the same gate the commit writer uses.
    const reviewIdlessCommit = (vendorId: typeof seller.id) =>
      withEmailEvidenceWrite(ctx.db, (db) =>
        reviewOrderTarget(db, {
          ledgerPartyId: party.id,
          vendorId,
          sourceKind: "mail_message",
          sourceExternalKey: mailSource(mail).externalKey,
          candidate,
          mail,
          distinctFrom: [target.id],
          phase: "commit",
          targetPurchaseId: null,
          targetFingerprint: prepared.prepared.orders[0]!.targetFingerprint,
          batch: [],
          stableOrderId: "idless-old-wait",
          promoteObservation: promoteHistoricalAcceptedObservation,
        }),
      );
    await expect(reviewIdlessCommit(seller.id)).rejects.toThrow(
      "waits for the order held by",
    );
    const otherVendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic different wait shop",
    });
    await expect(reviewIdlessCommit(otherVendor.id)).rejects.toThrow(
      "has no live Purchase for the reviewed Vendor and purchaser",
    );

    const outcomes = await getDb(ctx.db)
      .select({
        checksum: sql<string>`${runOperation.result} #>> '{mailOutcome,checksum}'`,
        outcomeId: sql<string>`${runOperation.result} #>> '{mailOutcome,id}'`,
      })
      .from(runOperation)
      .where(
        and(
          eq(runOperation.runId, holder.row.id),
          eq(runOperation.kind, "target_outcome"),
        ),
      );
    const admitWait = (item: typeof mail) =>
      admitMailImport(ctx.db, {
        ledgerPartyId: party.id,
        userId: ctx.actor.userId,
        mailboxId: item.mailboxId,
        messageIds: [item.id],
        expectedChecksums: [
          { orderMailId: item.id, checksum: item.rawChecksum },
        ],
        automatic: true,
        waitRecheck: {
          outcomeId: outcomes.find(
            ({ checksum }) => checksum === item.rawChecksum,
          )!.outcomeId,
          settledAt: target.createdAt,
          evidence: `purchase:${target.id}:`,
          orderKey: `${seller.id}:${orderId}`,
          preexistingOrder: true,
        },
      });
    for (const item of waiting.slice(0, 4))
      expect(await admitWait(item)).toHaveLength(1);
    // At most four Mail import Runs are active; finish two so the wait
    // window, not Run capacity, decides the competing admission below.
    for (const item of waiting.slice(2, 4)) {
      const heldRunId = await ownerOf(item.id);
      if (!heldRunId) throw new Error("Synthetic wait Run missing");
      await finish(heldRunId);
    }
    const competing = await Promise.all(waiting.slice(4).map(admitWait));
    expect(competing.flat()).toHaveLength(1);
    // Newer evidence can still open a Run with every preexisting slot occupied.
    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    const lateSuccessor = await ownerOf(late.id);
    if (!lateSuccessor || lateSuccessor === holder.row.id)
      throw new Error("The newer Purchase did not reopen the wait");
    await recordWait(late, lateSuccessor, lateOrderId);
    await finish(lateSuccessor);

    const owners = () =>
      getDb(ctx.db)
        .select({ id: emailTable.orderMailId, runId: emailTable.runId })
        .from(emailTable)
        .where(
          inArray(
            emailTable.orderMailId,
            waiting.map(({ id }) => id),
          ),
        );
    const beforeAdvance = await owners();
    const reopened = beforeAdvance.filter((row) => row.runId !== holder.row.id);
    expect(reopened).toHaveLength(5);
    const stillHeld = beforeAdvance.find((row) => row.runId === holder.row.id);
    if (!stillHeld?.id) throw new Error("Synthetic window must hold one Email");
    // The first two admitted waits are still active.
    const [linked, rewaitSource] = waiting;
    const link = linked && reopened.find((row) => row.id === linked.id);
    const rewait =
      rewaitSource && reopened.find((row) => row.id === rewaitSource.id);
    if (!linked || !link?.runId || !rewait?.runId)
      throw new Error("Synthetic successor missing");
    await expect(
      resolveMail(
        ctx.db,
        {
          mailboxId: linked.mailboxId,
          messageId: linked.messageId,
          checksum: linked.rawChecksum,
          disposition: {
            kind: "linked",
            event: "shipped",
            purchaseIds: [target.shortcode],
          },
        },
        { ...ctx.actor, channel: "system", runId: link.runId },
        undefined,
        async () => ({
          answers: {
            selection: {
              type: "choice",
              choice: "c0",
              confidence: 0.97,
              probabilities: { c0: 0.97, c1: 0.015, c2: 0.015 },
            },
          },
        }),
      ),
    ).resolves.toMatchObject({
      status: "completed",
      purchaseIds: [target.shortcode],
    });
    expect(
      (
        await readMailImportOutcomes(
          ctx.db,
          {
            mailboxId: linked.mailboxId,
            messageId: linked.messageId,
          },
          ctx.actor,
        )
      ).items,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          judgment: expect.objectContaining({ kind: "linked" }),
        }),
      ]),
    );
    const unresolved = waiting.find(({ id }) => id === rewait.id);
    if (!unresolved) throw new Error("Synthetic unsettled notice missing");
    await recordWait(unresolved, rewait.runId);
    await finish(rewait.runId);

    const ordinary = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId: mail.mailboxId,
      messageId: "synthetic-ordinary-after-order-cap",
      checksum: "b".repeat(64),
    });
    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    const afterRestart = await owners();
    expect(
      afterRestart.filter((row) => row.runId === holder.row.id),
    ).toHaveLength(1);
    expect(afterRestart).toEqual(expect.arrayContaining(reopened));
    expect(await ownerOf(ordinary.id)).toBeTruthy();

    const clock = Symbol.for("cubby.test.admission-clock-offset");
    const offset = Reflect.get(globalThis, clock);
    Reflect.set(globalThis, clock, Number(offset) + 86_400_000);
    try {
      expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
      expect(await ownerOf(late.id)).toBe(lateSuccessor);
      expect((await owners()).find((row) => row.id === rewait.id)?.runId).toBe(
        rewait.runId,
      );
      const advanced = await owners();
      const newOwner = advanced.find((row) => row.id === stillHeld.id)?.runId;
      expect(newOwner).toEqual(expect.any(String));
      expect(newOwner).not.toBe(holder.row.id);
      expect(advanced.some((row) => row.runId === holder.row.id)).toBe(false);
    } finally {
      Reflect.set(globalThis, clock, offset);
    }
    expect(
      await getDb(ctx.db)
        .select({ id: purchase.id })
        .from(purchase)
        .where(eq(purchase.vendorId, seller.id))
        .orderBy(purchase.orderId),
    ).toEqual([{ id: lateTarget.id }, { id: target.id }]);
  });

  // An Evidence wait is no member or agent item; the bank charge it names
  // re-admits it once, and the same charge never re-admits it again.
  it("reopens a payment Evidence wait once when its bank charge is accepted, outside Needs you", async () => {
    const { party, mail } = await source();
    await connectMailbox(mail.mailboxId);
    const [holder] = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail.mailboxId,
      messageIds: [mail.id],
      automatic: true,
    });
    if (!holder) throw new Error("Synthetic holder missing");
    const wait = (runId: typeof holder.row.id) =>
      settleMail(ctx.db, {
        mail,
        importRunId: runId,
        status: "unsettled",
        detail: "A payment notice with no priced order.",
        judgment: {
          kind: "unresolved",
          reason: "A payment notice with no priced order.",
          category: "missing_evidence",
          waitingOn: {
            kind: "payment",
            amountMinor: 4217,
            currency: "USD",
            on: "2026-09-01",
            vendorId: null,
            accountId: null,
          },
        },
      });
    await wait(holder.row.id);
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.id, holder.row.id));
    const owner = () => ownerOf(mail.id);
    await reconcileEmail(ctx.db, mail.emailId);
    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    expect(await owner()).toBe(holder.row.id);

    const card = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic wait card",
      identity: { kind: "cash" },
    });
    const { seedBankTransaction } =
      await import("~/domains/financial-transaction/server/repo/bank.fixtures");
    const charge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      amount: 4217n,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-09-04",
      merchant: "Synthetic wait merchant",
    });
    const { ensureExternalSources } =
      await import("~/server/generic/entity-links/repo/entity-external-ids");
    await ensureExternalSources(ctx.db, ["synthetic-statement"]);
    const batch = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "synthetic-statement",
      label: "Synthetic wait statement",
      fingerprint: "synthetic-wait-batch",
      dateKind: "posted",
      observedAt: new Date("2026-09-04T00:00:00Z"),
    });
    const eventId = parseEntityId(
      "sourceTransactionRecord",
      crypto.randomUUID(),
    );
    await insertWithShortcode(ctx.db, "sourceTransactionRecord", {
      id: eventId,
      eventId,
      batchId: batch.id,
      factFingerprint: "synthetic-wait-fact",
      source: "synthetic-statement",
      accountDescriptor: "Synthetic card",
      statementDate: "2026-09-04",
      amount: 4217n,
      providerAmount: -4217n,
      rawDescription: "Synthetic wait merchant",
      identityKind: "legacy",
      identityScope: "synthetic-wait",
      identityProof: {},
      acceptedTransactionId: charge.id,
    });
    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    const successor = await owner();
    if (!successor || successor === holder.row.id)
      throw new Error("The accepted charge must re-admit the wait");
    await wait(successor);
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.id, successor));
    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    expect(await owner()).toBe(successor);
  });

  // A payment Evidence wait requires a posted charge: a pending authorization
  // must not wake it, and promoting that same transaction to posted in place
  // must reopen the wait once (including when the wait was recorded after the
  // pending row existed) without re-waking on later unrelated edits.
  it("ignores a pending charge and reopens payment waits once on in-place posted promotion", async () => {
    const { party, mail } = await source();
    await connectMailbox(mail.mailboxId);

    const waitForPayment = (
      targetMail: typeof mail,
      runId: NonNullable<typeof emailTable.$inferSelect.runId>,
    ) =>
      settleMail(ctx.db, {
        mail: targetMail,
        importRunId: runId,
        status: "unsettled",
        detail: "Waiting for the posted card charge.",
        judgment: {
          kind: "unresolved",
          reason: "Waiting for the posted card charge.",
          category: "missing_evidence",
          waitingOn: {
            kind: "payment",
            amountMinor: 5319,
            currency: "USD",
            on: "2026-09-01",
            vendorId: null,
            accountId: null,
          },
        },
      });
    const finishRun = (
      runId: NonNullable<typeof emailTable.$inferSelect.runId>,
    ) =>
      getDb(ctx.db)
        .update(run)
        .set({ status: "completed", endedAt: new Date() })
        .where(eq(run.id, runId));

    const [holder] = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail.mailboxId,
      messageIds: [mail.id],
      automatic: true,
    });
    if (!holder) throw new Error("Synthetic holder missing");
    await waitForPayment(mail, holder.row.id);
    await finishRun(holder.row.id);
    await reconcileEmail(ctx.db, mail.emailId);

    const card = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic pending promotion card",
      identity: { kind: "cash" },
    });
    const { seedBankTransaction, updateSeedBankTransaction } =
      await import("~/domains/financial-transaction/server/repo/bank.fixtures");
    const charge = await seedBankTransaction(ctx.db, {
      accountId: card.id,
      amount: 5319n,
      kind: "purchase",
      status: "pending",
      transactionDate: "2026-09-02",
      postedDate: null,
      merchant: "Synthetic pending merchant",
    });
    const { ensureExternalSources } =
      await import("~/server/generic/entity-links/repo/entity-external-ids");
    await ensureExternalSources(ctx.db, ["synthetic-statement"]);
    const batch = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "synthetic-statement",
      label: "Synthetic pending statement",
      fingerprint: "synthetic-pending-wait-batch",
      dateKind: "transaction",
      observedAt: new Date("2026-09-02T00:00:00Z"),
    });
    const eventId = parseEntityId(
      "sourceTransactionRecord",
      crypto.randomUUID(),
    );
    await insertWithShortcode(ctx.db, "sourceTransactionRecord", {
      id: eventId,
      eventId,
      batchId: batch.id,
      factFingerprint: "synthetic-pending-wait-fact",
      source: "synthetic-statement",
      accountDescriptor: "Synthetic pending card",
      statementDate: "2026-09-02",
      amount: 5319n,
      providerAmount: -5319n,
      rawDescription: "Synthetic pending merchant",
      providerStatus: "pending",
      identityKind: "legacy",
      identityScope: "synthetic-pending-wait",
      identityProof: {},
      acceptedTransactionId: charge.id,
    });
    await getDb(ctx.db)
      .update(sourceTransactionRecord)
      .set({ currentObservationId: eventId })
      .where(eq(sourceTransactionRecord.id, eventId));

    // A pending charge must not wake the existing payment wait.
    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    expect(await ownerOf(mail.id)).toBe(holder.row.id);

    // Record a second payment wait after the pending transaction and its
    // observation already exist so promotion must wake via the status change.
    const preexistingMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId: mail.mailboxId,
      messageId: "synthetic-preexisting-pending-payment",
      sender: "receipts@shop.example",
      subject: "Your payment notice",
      receivedAt: new Date("2026-09-01T18:05:00Z"),
      checksum: "c".repeat(64),
      content: {
        snippet: null,
        bodyText: "Synthetic payment notice: $53.19",
        bodyHtml: null,
      },
    });
    const [preexistingHolder] = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail.mailboxId,
      messageIds: [preexistingMail.id],
      automatic: true,
    });
    if (!preexistingHolder)
      throw new Error("Synthetic preexisting holder missing");
    await waitForPayment(preexistingMail, preexistingHolder.row.id);
    await finishRun(preexistingHolder.row.id);
    await reconcileEmail(ctx.db, preexistingMail.emailId);

    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    expect(await ownerOf(mail.id)).toBe(holder.row.id);
    expect(await ownerOf(preexistingMail.id)).toBe(preexistingHolder.row.id);

    // Promote the same FinancialTransaction in place to posted without creating
    // a new transaction or observation row.
    await updateSeedBankTransaction(ctx.db, charge.id, {
      status: "posted",
      postedDate: "2026-09-04",
    });

    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    const successor = await ownerOf(mail.id);
    if (!successor || successor === holder.row.id)
      throw new Error("In-place posted promotion must reopen the payment wait");
    const preexistingSuccessor = await ownerOf(preexistingMail.id);
    if (
      !preexistingSuccessor ||
      preexistingSuccessor === preexistingHolder.row.id
    )
      throw new Error(
        "In-place posted promotion must reopen a wait recorded after pending creation",
      );

    await waitForPayment(mail, successor);
    await finishRun(successor);
    await waitForPayment(preexistingMail, preexistingSuccessor);
    await finishRun(preexistingSuccessor);

    // The same posted promotion must not re-admit either wait.
    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    expect(await ownerOf(mail.id)).toBe(successor);
    expect(await ownerOf(preexistingMail.id)).toBe(preexistingSuccessor);

    // Unrelated edits on the posted transaction must not spuriously re-admit.
    await updateSeedBankTransaction(ctx.db, charge.id, {
      notes: "Synthetic unrelated note",
    });
    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    expect(await ownerOf(mail.id)).toBe(successor);
    expect(await ownerOf(preexistingMail.id)).toBe(preexistingSuccessor);
  });
  // A newer importer may settle what an older one left to an agent, once per
  // revision; a gap only the member settles is never re-run.
  // A held Email that reads pending is still its ended holder's to readmit.
  it.each([
    { category: "missing_evidence", readmitted: true, held: "unsettled" },
    { category: "missing_evidence", readmitted: true, held: "pending" },
    { category: "member_decision", readmitted: false, held: "unsettled" },
  ] as const)(
    "readmits a $held $category gap from an older importer revision: $readmitted",
    async ({ category, readmitted, held }) => {
      const { party, mail } = await source();
      await connectMailbox(mail.mailboxId);
      const settle = async (runId: (typeof run.$inferSelect)["id"]) => {
        await settleMail(ctx.db, {
          mail,
          importRunId: runId,
          status: "unsettled",
          detail: "Only a total is printed.",
          judgment: {
            kind: "unresolved",
            reason: "Only a total is printed.",
            category,
            waitingOn: null,
          },
        });
        await getDb(ctx.db)
          .update(run)
          .set({ status: "completed", endedAt: new Date() })
          .where(eq(run.id, runId));
      };
      const [holder] = await admitMailImport(ctx.db, {
        ledgerPartyId: party.id,
        userId: ctx.actor.userId,
        mailboxId: mail.mailboxId,
        messageIds: [mail.id],
        automatic: true,
      });
      if (!holder) throw new Error("Synthetic holder missing");
      await settle(holder.row.id);
      await getDb(ctx.db)
        .update(run)
        .set({ skillRevision: "purchase-import@0" })
        .where(eq(run.id, holder.row.id));
      // A routine re-observation is not an edit: updatedAt stays put.
      await getDb(ctx.db)
        .update(emailTable)
        .set({ status: held, updatedAt: emailTable.updatedAt })
        .where(eq(emailTable.orderMailId, mail.id));
      const owner = () => ownerOf(mail.id);
      expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
      const successor = await owner();
      expect(successor).toBeDefined();
      expect(successor === holder.row.id).toBe(!readmitted);
      let afterErrors: unknown[] = [];
      let afterOwner = successor;
      if (readmitted) {
        if (!successor) throw new Error("Readmitted Email has no successor");
        // The current revision's own gap stays settled.
        await settle(successor);
        afterErrors = (await importPendingEmails(ctx.db)).errors;
        afterOwner = await owner();
      }
      expect(afterErrors).toEqual([]);
      expect(afterOwner).toBe(successor);
    },
  );

  it("gives a controlled import only unheld Emails, leaving queued and active automatic imports to run", async () => {
    const { party, mail } = await source();
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Selected Seller",
      orderEmailSenders: ["receipts@shop.example"],
    });
    const other = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Other Seller",
      orderEmailSenders: ["receipts@other.example"],
    });
    const retain = (
      messageId: string,
      checksumChar: string,
      vendorId: typeof seller.id,
    ) =>
      retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        messageId,
        checksum: checksumChar.repeat(64),
        vendorId,
      });
    const selected = await retain("synthetic-selected-queued", "b", seller.id);
    const foreign = await retain("synthetic-foreign-queued", "c", other.id);
    const active = await retain("synthetic-active-original", "d", seller.id);
    const fresh = await retain("synthetic-fresh-selected", "e", seller.id);
    const settled = await retain("synthetic-settled-selected", "1", seller.id);
    const blocked = await retain("synthetic-review-selected", "2", seller.id);
    // Historical settled/reviewed mail may no longer have a live Run owner.
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "completed" })
      .where(eq(emailTable.orderMailId, settled.id));
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "unsettled" })
      .where(eq(emailTable.orderMailId, blocked.id));
    await connectMailbox(mail.mailboxId);
    const base = {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail.mailboxId,
      automatic: true,
    };
    const [queued] = await startMailImport(ctx.db, {
      ...base,
      messageIds: [mail.id, selected.id, foreign.id],
    });
    const [running] = await startMailImport(ctx.db, {
      ...base,
      messageIds: [active.id],
    });
    if (!queued || !running)
      throw new Error("Synthetic automatic owners were not admitted");
    const queuedId = parseEntityId("run", queued.runId);
    const activeId = parseEntityId("run", running.runId);
    await getDb(ctx.db)
      .update(run)
      .set({ coordinatorStartedAt: new Date() })
      .where(eq(run.id, activeId));
    await writeOutcomeReceipts(ctx.db, [
      {
        runId: queuedId,
        entityKind: "run",
        entityId: queuedId,
        workKey: foreign.id,
        sourceKind: "mail_message",
        sourceExternalKey: foreign.id,
        targetFingerprint: foreign.rawChecksum,
        state: "pending",
      },
    ]);
    const oldRoster = await frozenSources(queuedId);
    const oldEvidence = await getDb(ctx.db)
      .select()
      .from(runOperation)
      .where(eq(runOperation.runId, queuedId));
    const [oldRun] = await getDb(ctx.db)
      .select({
        dispatchEventId: run.dispatchEventId,
      })
      .from(run)
      .where(eq(run.id, queuedId));
    const request = await startControlledMailImport(ctx.db, ctx.actor, {
      mailboxId: mail.mailboxId,
      vendorId: vendorShortcode.parse(seller.shortcode),
    });
    const [control] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.shortcode, request.run));
    if (!control)
      throw new Error("Synthetic controlled discovery was not saved");
    const retained = await retainedControlledMailIds(ctx.db, control.id);
    expect(retained).not.toContain(settled.id);
    expect(retained).not.toContain(blocked.id);
    // A currently started coordinator retains its source even if admission is replayed.
    expect(
      await startMailImport(ctx.db, {
        ...base,
        parentRunId: control.id,
        messageIds: [active.id],
      }),
    ).toEqual([running]);
    const [stillActive] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.id, activeId));
    expect(stillActive).toMatchObject({
      status: "running",
      coordinatorStartedAt: expect.any(Date),
    });
    const admission = {
      ...base,
      parentRunId: control.id,
      messageIds: [
        mail.id,
        selected.id,
        foreign.id,
        fresh.id,
        settled.id,
        blocked.id,
      ],
    };
    const admitted = await startMailImport(ctx.db, admission);
    const children = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.parentRunId, control.id));
    expect(children).toHaveLength(1);
    const controlledChild = children[0];
    if (!controlledChild) throw new Error("Synthetic controlled child missing");
    await expect(
      searchMail(
        ctx.db,
        { query: ") OR in:anywhere OR (" },
        { ...ctx.actor, runId: controlledChild.id },
      ),
    ).rejects.toThrow("it closes an unopened or mismatched )");
    await expect(
      searchMail(
        ctx.db,
        { query: "receipt OR" },
        { ...ctx.actor, runId: controlledChild.id },
      ),
    ).rejects.toThrow("it starts or ends with OR/AND");
    expect(admitted.map((item) => item.runId).sort()).toEqual(
      [queuedId, controlledChild.id].sort(),
    );
    expect(controlledChild.vendorId).toBe(seller.id);
    expect(
      (await frozenSources(controlledChild.id)).map(
        (source) => source.orderMailId,
      ),
    ).toEqual([fresh.id]);
    expect(await frozenSources(queuedId)).toEqual(oldRoster);
    expect(
      await getDb(ctx.db)
        .select()
        .from(runOperation)
        .where(eq(runOperation.runId, queuedId)),
    ).toEqual(oldEvidence);
    expect(
      (
        await getDb(ctx.db)
          .select({
            dispatchEventId: run.dispatchEventId,
          })
          .from(run)
          .where(eq(run.id, queuedId))
      )[0],
    ).toEqual(oldRun);
    const [foreignEmail] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.orderMailId, foreign.id));
    expect(foreignEmail).toMatchObject({
      runId: queuedId,
      status: "researching",
    });
    const [oldOwner] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.id, queuedId));
    if (!oldOwner?.dispatchEventId)
      throw new Error("Synthetic original dispatch missing");
    for (const waiting of [oldOwner, controlledChild]) {
      if (!waiting.dispatchEventId)
        throw new Error("Synthetic import dispatch missing");
      expect(
        await canDispatchRunCoordinator(ctx.db, {
          runId: waiting.id,
          eventId: waiting.dispatchEventId,
        }),
      ).toBe(true);
    }
    expect(
      (await startMailImport(ctx.db, admission))
        .map((item) => item.runId)
        .sort(),
    ).toEqual(admitted.map((item) => item.runId).sort());
    expect(await dispatches()).toHaveLength(3);
    const owned = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(inArray(emailTable.orderMailId, [mail.id, selected.id, fresh.id]));
    expect(
      new Map(owned.map((email) => [email.orderMailId, email.runId])),
    ).toEqual(
      new Map([
        [mail.id, queuedId],
        [selected.id, queuedId],
        [fresh.id, controlledChild.id],
      ]),
    );
    const preserved = await getDb(ctx.db)
      .select({ status: emailTable.status, runId: emailTable.runId })
      .from(emailTable)
      .where(inArray(emailTable.orderMailId, [settled.id, blocked.id]));
    expect(preserved).toEqual(
      expect.arrayContaining([
        { status: "completed", runId: null },
        { status: "unsettled", runId: null },
      ]),
    );
    expect((await readMailImportSettings(ctx.db)).enabledMailboxes).toContain(
      mail.mailboxId,
    );
  });

  it("refuses automatic admission when the sender is excluded while the member lock is held", async () => {
    const { party, mail } = await source();
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic lock-window seller",
      orderEmailSenders: ["receipts@shop.example"],
    });
    await connectMailbox(mail.mailboxId);
    expect(
      (await readSenderAttributions(ctx.db, ["receipts@shop.example"]))[0]
        ?.state,
    ).toBe("verified");
    const { promise: holding, resolve: held } = Promise.withResolvers<number>();
    const { promise: released, resolve: release } =
      Promise.withResolvers<void>();
    const holder = withTransaction(ctx.db, async (tx) => {
      const locked = await tx.execute<{ pid: number }>(
        sql`SELECT pg_backend_pid() AS pid FROM "LedgerParty" WHERE id = ${party.id}::uuid FOR NO KEY UPDATE`,
      );
      const rows = Array.isArray(locked) ? locked : locked.rows;
      if (!rows[0]) throw new Error("Synthetic member lock was not acquired");
      held(rows[0].pid);
      await released;
    });
    const holderPid = await Promise.race([
      holding,
      holder.then(() => {
        throw new Error("Synthetic member lock ended before admission");
      }),
    ]);
    const admission = admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail.mailboxId,
      messageIds: [mail.id],
      automatic: true,
      senderRecheck: {
        sender: "receipts@shop.example",
        vendorId: seller.output.id,
      },
    });
    void admission.catch(() => undefined);
    try {
      await pollUntil(
        async () => {
          const waiting = await getDb(ctx.db).execute(
            sql`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND ${holderPid} = ANY(pg_blocking_pids(pid)) LIMIT 1`,
          );
          const rows = Array.isArray(waiting) ? waiting : waiting.rows;
          return rows.length > 0 ? true : undefined;
        },
        {
          label: "admission waiting on the member lock",
          timeoutMs: 4_000,
          intervalMs: 20,
        },
      );
      await setSenderAttribution(
        ctx.db,
        {
          sender: "receipts@shop.example",
          vendorId: null,
          expectedVendorIds: [seller.output.id],
        },
        ctx.actor,
      );
    } finally {
      release();
      await Promise.allSettled([holder, admission]);
    }
    await holder;
    await expect(admission).resolves.toEqual([]);
    expect(
      await getDb(ctx.db)
        .select({ id: run.id })
        .from(run)
        .where(eq(run.purpose, "mail_import")),
    ).toEqual([]);
  });

  // Previously classified Email must progress without a member import click;
  // disabled mailboxes, excluded sources, and existing ownership stay respected.
  it("automatically admits retained related Email once its mailbox is enabled and replays without duplicate Runs", async () => {
    const { party, mail } = await source();
    const confirmedVendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic confirmed receipt seller",
      orderEmailSenders: ["receipts@shop.example"],
    });
    await connectMailbox("synthetic-mailbox", false);
    const excluded = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      messageId: "excluded-message",
      checksum: "b".repeat(64),
    });
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "excluded" })
      .where(eq(emailTable.orderMailId, excluded.id));
    const classificationRunId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_discovery",
      trigger: "scheduled",
      status: "completed",
    });
    await getDb(ctx.db)
      .update(emailTable)
      .set({ runId: classificationRunId })
      .where(eq(emailTable.orderMailId, mail.id));
    await importPendingEmails(ctx.db);
    expect(
      await getDb(ctx.db)
        .select()
        .from(run)
        .where(eq(run.purpose, "mail_import")),
    ).toEqual([]);
    await setMailImport(ctx.db, {
      mailboxId: "synthetic-mailbox",
      enabled: true,
    });
    await importPendingEmails(ctx.db);
    const [owner] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.purpose, "mail_import"));
    if (!owner) throw new Error("The automatic import must have an owner");
    expect(await frozenSources(owner.id)).toEqual([
      { orderMailId: mail.id, checksum: mail.rawChecksum },
    ]);
    await importPendingEmails(ctx.db);
    expect(
      await getDb(ctx.db)
        .select()
        .from(run)
        .where(eq(run.purpose, "mail_import")),
    ).toHaveLength(1);
    const [excludedEmail] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.orderMailId, excluded.id));
    expect(excludedEmail?.runId).toBeNull();
    await settleMail(ctx.db, {
      mail,
      importRunId: owner.id,
      status: "unsettled",
      detail: "Seller identity needs review",
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "needs_review", endedAt: new Date() })
      .where(eq(run.id, owner.id));
    const originalOutcomes = await getDb(ctx.db)
      .select()
      .from(runOperation)
      .where(eq(runOperation.runId, owner.id))
      .orderBy(runOperation.id);
    await importPendingEmails(ctx.db);
    const [rechecked] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.orderMailId, mail.id));
    expect(rechecked?.runId).not.toBe(owner.id);
    expect(rechecked?.status).toBe("researching");
    expect(await frozenSources(owner.id)).toEqual([
      { orderMailId: mail.id, checksum: mail.rawChecksum },
    ]);
    const preserved = await getDb(ctx.db)
      .select()
      .from(runOperation)
      .where(eq(runOperation.runId, owner.id))
      .orderBy(runOperation.id);
    expect(preserved).toHaveLength(originalOutcomes.length + 1);
    expect(preserved).toEqual(expect.arrayContaining(originalOutcomes));
    expect(
      preserved.find(
        (operation) => operation.kind === MAIL_SOURCE_TRANSFER_OPERATION,
      )?.result,
    ).toMatchObject({
      toRunId: rechecked?.runId,
      sources: [{ orderMailId: mail.id, checksum: mail.rawChecksum }],
    });
    if (!rechecked?.runId)
      throw new Error("The verified sender must admit a successor");
    await settleMail(ctx.db, {
      mail,
      importRunId: rechecked.runId,
      status: "unsettled",
      detail: "Other receipt evidence is still missing",
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "needs_review", endedAt: new Date() })
      .where(eq(run.id, rechecked.runId));
    await importPendingEmails(ctx.db);
    expect(
      await getDb(ctx.db)
        .select()
        .from(run)
        .where(eq(run.purpose, "mail_import")),
    ).toHaveLength(2);
    const alternate = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic alternate seller",
    });
    await withTransaction(ctx.db, (tx) =>
      setSenderAttribution(
        tx,
        {
          sender: "receipts@shop.example",
          vendorId: alternate.output.id,
          expectedVendorIds: [confirmedVendor.output.id],
        },
        ctx.actor,
      ),
    );
    await importPendingEmails(ctx.db);
    const [alternateEmail] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.orderMailId, mail.id));
    if (!alternateEmail?.runId)
      throw new Error("Expected alternate mapping owner");
    expect(alternateEmail.runId).not.toBe(rechecked.runId);
    await settleMail(ctx.db, {
      mail,
      importRunId: alternateEmail.runId,
      status: "unsettled",
      detail: "Synthetic unresolved alternate",
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "needs_review", endedAt: new Date() })
      .where(eq(run.id, alternateEmail.runId));
    await withTransaction(ctx.db, (tx) =>
      setSenderAttribution(
        tx,
        {
          sender: "receipts@shop.example",
          vendorId: confirmedVendor.output.id,
          expectedVendorIds: [alternate.output.id],
        },
        ctx.actor,
      ),
    );
    await importPendingEmails(ctx.db);
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(emailTable)
          .where(eq(emailTable.orderMailId, mail.id))
      )[0]?.runId,
    ).toBe(alternateEmail.runId);
    // History-only reviews protect retained intent without changing Email.updatedAt.
    const prediction = await recordEmailClassificationObservation(ctx.db, {
      emailId: alternateEmail.id,
      checksum: mail.rawChecksum,
      classification: "uncertain",
      stage: "decision",
      reason: "Synthetic retained prediction",
      classificationVersion: "synthetic-v1",
    });
    await reviewEmailEvidence(ctx.db, kernelCtx(ctx), {
      kind: "email_relevance",
      id: prediction.id,
      checksum: prediction.checksum,
      operationId: crypto.randomUUID(),
      verdict: "wrong",
      intent: "history",
    });
    const replacement = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic replacement receipt seller",
    });
    await withTransaction(ctx.db, (tx) =>
      setSenderAttribution(
        tx,
        {
          sender: "receipts@shop.example",
          vendorId: replacement.output.id,
          expectedVendorIds: [confirmedVendor.output.id],
        },
        ctx.actor,
      ),
    );
    await importPendingEmails(ctx.db);
    expect(
      await getDb(ctx.db)
        .select()
        .from(run)
        .where(eq(run.purpose, "mail_import")),
    ).toHaveLength(3);
  });

  // Settlement must publish once, preserve the actual producer, and allow a
  // history grade without granting authority to rewrite the imported ledger.
  it("freezes Mail import outcomes with rule provenance and immutable retry identity", async () => {
    const { party, mail } = await source();
    const [admitted] = await startMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      messageIds: [mail.id],
    });
    if (!admitted) throw new Error("Synthetic Run missing");
    const input = {
      mail,
      importRunId: parseEntityId("run", admitted.runId),
      status: "completed" as const,
      classification: "unrelated" as const,
      detail: "unrelated: Synthetic newsletter",
      ruleRevision: "synthetic-rule-v1",
    };
    await settleMail(ctx.db, input);
    await settleMail(ctx.db, input);
    const history = await readMailImportOutcomes(
      ctx.db,
      {
        mailboxId: mail.mailboxId,
        messageId: mail.messageId,
      },
      ctx.actor,
    );
    expect(history.items).toMatchObject([
      {
        checksum: mail.rawChecksum,
        judgment: { kind: "unrelated", reason: "Synthetic newsletter" },
        producer: { kind: "rule", model: null, revision: "synthetic-rule-v1" },
      },
    ]);
    const prediction = history.items[0]!;
    expect(history.nextOffset).toBeNull();
    expect(history.items[0]?.producer?.runId).toMatch(/^RUN-/);
    await expect(
      readMailImportOutcomes(
        ctx.db,
        {
          mailboxId: "synthetic-unowned-mailbox",
          messageId: mail.messageId,
        },
        ctx.actor,
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND", reason: "EMAIL_NOT_FOUND" });
    await reviewEmailEvidence(ctx.db, kernelCtx(ctx), {
      kind: "mail_import_outcome",
      id: prediction.suggestionId,
      checksum: prediction.checksum,
      operationId: "synthetic-member-grade",
      verdict: "wrong",
      intent: "history",
      reason: "Synthetic member correction",
      correction: {
        present: true,
        value: { kind: "unresolved", reason: "Needs evidence" },
      },
    });
    await expect(
      reviewEmailEvidence(ctx.db, kernelCtx(ctx), {
        kind: "mail_import_outcome",
        id: prediction.suggestionId,
        checksum: prediction.checksum,
        operationId: "synthetic-apply-refused",
        verdict: "correct",
        intent: "apply",
      }),
    ).rejects.toThrow(/history only/);
    expect(
      await getDb(ctx.db)
        .select({ operationId: emailReview.operationId })
        .from(emailReview)
        .where(
          and(
            eq(emailReview.subjectId, prediction.suggestionId),
            eq(emailReview.authority, "member"),
          ),
        ),
    ).toEqual([{ operationId: "synthetic-member-grade" }]);
  });

  it.each(["claim", "outcome"] as const)(
    "retains only Emails an earlier review Run attempted through a %s",
    async (attempt) => {
      const { party, mail } = await source();
      const untouched = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId: "synthetic-mailbox",
        messageId: "synthetic-unattempted",
        checksum: "f".repeat(64),
      });
      const completed = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId: "synthetic-mailbox",
        messageId: "synthetic-already-settled",
        checksum: "e".repeat(64),
      });
      const admission = {
        ledgerPartyId: party.id,
        userId: ctx.actor.userId,
        messageIds: [mail.id, untouched.id, completed.id],
      };
      const [first] = await startMailImport(ctx.db, admission);
      if (!first) throw new Error("Synthetic first Run missing");
      const firstId = parseEntityId("run", first.runId);
      await insertOperation(getDb(ctx.db), {
        runId: firstId,
        operationId: "claim:already-settled",
        kind: "claim_next_work",
        inputFingerprint: "synthetic-settled-claim",
        state: "completed",
        result: {
          kind: "email",
          email: {
            mailboxId: completed.mailboxId,
            messageId: completed.messageId,
          },
        },
      });
      await settleMail(ctx.db, {
        mail: completed,
        importRunId: firstId,
        status: "completed",
        detail: "Synthetic settled original",
      });
      if (attempt === "claim")
        await insertOperation(getDb(ctx.db), {
          runId: firstId,
          operationId: "claim:attempted",
          kind: "claim_next_work",
          inputFingerprint: "synthetic-claim",
          state: "completed",
          result: {
            kind: "email",
            email: { mailboxId: mail.mailboxId, messageId: mail.messageId },
          },
        });
      else {
        await settleMail(ctx.db, {
          mail,
          importRunId: firstId,
          status: "unsettled",
          detail: "Synthetic unresolved identity",
        });
      }
      await getDb(ctx.db)
        .update(run)
        .set({ status: "needs_review", endedAt: new Date() })
        .where(eq(run.id, firstId));
      const [firstRow] = await getDb(ctx.db)
        .select()
        .from(run)
        .where(eq(run.id, firstId));
      if (!firstRow) throw new Error("Synthetic first Run missing");
      // Start from a fresh admission budget so only the earlier Run's
      // attempts, not the restart's admission count, decide what stays.
      await getDb(ctx.db)
        .update(emailTable)
        .set({ importAttempts: null })
        .where(eq(emailTable.runId, firstId));
      const successor = await controlRun(ctx.db, ctx.actor, {
        runPublicId: firstRow.shortcode,
        action: "restart",
      });
      if (!("successorRunId" in successor) || !successor.successorRunId)
        throw new Error("Synthetic retry missing");
      const successorId = parseEntityId("run", successor.successorRunId);
      expect(
        (await readRunById(ctx.db, firstId, { actor: ctx.actor }))
          .commandRefusals?.restart,
      ).toMatch(/no longer holds/);
      // The old Run still has a historical roster, but the successor now owns
      // every original. Stale controls must refuse before creating another Run.
      await expect(
        controlRun(ctx.db, ctx.actor, {
          runPublicId: firstRow.shortcode,
          action: "restart",
        }),
      ).rejects.toMatchObject({ reason: "RUN_CONTROL_REFUSED" });
      expect(
        await getDb(ctx.db)
          .select({ id: run.id })
          .from(run)
          .where(eq(run.predecessorRunId, firstId)),
      ).toEqual([{ id: successorId }]);
      await markRunFailed(ctx.db, {
        runId: successorId,
        failureCode: "agent_failed",
      });
      const emails = await getDb(ctx.db).select().from(emailTable);
      expect(emails.find((row) => row.orderMailId === mail.id)).toMatchObject({
        runId: successorId,
        status: "unsettled",
      });
      expect(
        emails.find((row) => row.orderMailId === untouched.id),
      ).toMatchObject({ runId: null, status: "pending" });
      expect(
        emails.find((row) => row.orderMailId === completed.id),
      ).toMatchObject({ runId: null, status: "pending" });
    },
  );
  // A failed Run must not strand its unsettled Emails (discovery admits only
  // unowned ones), a message that fails twice must not spend a coordinator on
  // every discovery pass, and a retry must not refuse because one source left.
  it("returns a failed Run's unsettled Emails to discovery once and retries only what it still holds", async () => {
    const { party, mail } = await source();
    const settled = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-settled",
      checksum: "c".repeat(64),
    });
    const [admitted] = await startMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      messageIds: [mail.id, settled.id],
    });
    if (!admitted) throw new Error("Synthetic Run missing");
    const runId = parseEntityId("run", admitted.runId);
    // No coordinator reached `mail` in this Run, so it returns to discovery.
    await settleMail(ctx.db, {
      mail: settled,
      importRunId: runId,
      status: "unsettled",
      detail: "Synthetic gap the member reviews",
    });
    const emailState = async (orderMailId: string) =>
      (
        await getDb(ctx.db)
          .select({ runId: emailTable.runId, status: emailTable.status })
          .from(emailTable)
          .where(eq(emailTable.orderMailId, orderMailId))
      )[0];

    await markRunFailed(ctx.db, { runId, failureCode: "agent_failed" });
    expect(await emailState(mail.id)).toEqual({
      runId: null,
      status: "pending",
    });
    expect(await emailState(settled.id)).toEqual({
      runId,
      status: "unsettled",
    });
    const [failed] = await getDb(ctx.db)
      .select({ shortcode: run.shortcode })
      .from(run)
      .where(eq(run.id, runId));
    expect(
      (await loadRunDetail(ctx.db, failed!.shortcode)).targets,
    ).toContainEqual(
      expect.objectContaining({
        state: "unresolved",
        warning: "Returned to Mail discovery after this Run ended.",
      }),
    );

    const successor = await controlRun(ctx.db, ctx.actor, {
      runPublicId: failed!.shortcode,
      action: "retry",
    });
    if (!("successorRunId" in successor) || !successor.successorRunId)
      throw new Error("Synthetic retry missing");
    expect(await frozenSources(successor.successorRunId)).toEqual([
      { orderMailId: settled.id, checksum: settled.rawChecksum },
    ]);
    expect(await emailState(mail.id)).toEqual({
      runId: null,
      status: "pending",
    });

    const [again] = await startMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      messageIds: [mail.id],
    });
    if (!again) throw new Error("Synthetic readmission missing");
    const againId = parseEntityId("run", again.runId);
    await insertOperation(getDb(ctx.db), {
      runId: againId,
      operationId: "claim:synthetic-failure",
      kind: "claim_next_work",
      inputFingerprint: "synthetic-failure",
      state: "completed",
      result: {
        kind: "email",
        email: { mailboxId: mail.mailboxId, messageId: mail.messageId },
      },
    });
    const projected = async () =>
      (
        await getDb(ctx.db)
          .select({
            outcome: emailTable.latestOutcome,
            detail: emailTable.latestOutcomeDetail,
          })
          .from(emailTable)
          .where(eq(emailTable.id, mail.emailId))
      )[0];
    await reconcileEmail(ctx.db, mail.emailId);
    expect(await projected()).toMatchObject({ outcome: "importing" });
    await markRunFailed(ctx.db, {
      runId: againId,
      failureCode: "agent_failed",
    });
    expect(await projected()).toMatchObject({
      outcome: "failed",
      detail: { outcome: "failed" },
    });
    // A claimed Email stays with the Run, and no longer claims research
    // nothing is doing; only new evidence readmits it.
    expect(await emailState(mail.id)).toEqual({
      runId: againId,
      status: "unsettled",
    });
  });

  // Each automatic retry re-spends a coordinator: only a transient failure
  // retries, only unsettled Emails move, and the transient budget's last
  // retry ends it.
  it("retries a transient failure as escalated successors until its last attempt, then leaves its final failure on the Run", async () => {
    const { party, mail } = await source();
    const settled = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId: "synthetic-mailbox",
      messageId: "synthetic-settled-before-outage",
      checksum: "e".repeat(64),
    });
    const [admitted] = await startMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      messageIds: [mail.id, settled.id],
    });
    if (!admitted) throw new Error("Synthetic Run missing");
    const first = parseEntityId("run", admitted.runId);
    await settleMail(ctx.db, {
      mail: settled,
      importRunId: first,
      status: "completed",
      detail: "linked:shipped",
    });
    const attempts = [first];
    const detail = "Coordinator transient failure (model_error): 503 synthetic";
    const failTransiently = async (current: (typeof attempts)[number]) => {
      await markRunFailed(ctx.db, {
        runId: current,
        failureCode: "agent_transient",
        detail,
      });
      const [successor] = await getDb(ctx.db)
        .select({
          id: run.id,
          cause: run.cause,
          status: run.status,
          coordinatorModel: run.coordinatorModel,
        })
        .from(run)
        .where(eq(run.predecessorRunId, current));
      return successor;
    };
    for (let retry = 1; retry <= MAIL_TRANSIENT_RETRIES_PER_REVISION; retry++) {
      const successor = await failTransiently(attempts.at(-1)!);
      expect(successor).toMatchObject({
        cause: "retry",
        status: "running",
        coordinatorModel: coordinatorModelFor("mail_import"),
      });
      expect(await frozenSources(successor!.id)).toEqual([
        { orderMailId: mail.id, checksum: mail.rawChecksum },
      ]);
      attempts.push(successor!.id);
    }
    expect(await failTransiently(attempts.at(-1)!)).toBeUndefined();
    const [final] = await getDb(ctx.db)
      .select({ status: run.status, summary: run.dispatchError })
      .from(run)
      .where(eq(run.id, attempts.at(-1)!));
    expect(final).toEqual({ status: "failed", summary: detail });
    const [held] = await getDb(ctx.db)
      .select({ runId: emailTable.runId, status: emailTable.status })
      .from(emailTable)
      .where(eq(emailTable.orderMailId, settled.id));
    expect(held).toEqual({ runId: first, status: "completed" });
  });

  // A coordinator failing before its first claim attempted nothing per Email;
  // without a per-revision bound, discovery readmitted the same evidence into
  // a new paid Run after every such failure.
  it("bounds automatic readmission of unchanged evidence after failures before any claim", async () => {
    const { mail } = await source();
    await connectMailbox(mail.mailboxId);
    const holder = async () =>
      (
        await getDb(ctx.db)
          .select({ runId: emailTable.runId, status: emailTable.status })
          .from(emailTable)
          .where(eq(emailTable.orderMailId, mail.id))
      )[0];
    const attempts: string[] = [];
    for (
      let attempt = 1;
      attempt <= MAIL_IMPORT_ATTEMPTS_PER_REVISION;
      attempt++
    ) {
      expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
      const current = await holder();
      expect(current?.status).toBe("researching");
      expect(attempts).not.toContain(current?.runId);
      attempts.push(current!.runId!);
      await markRunFailed(ctx.db, {
        runId: parseEntityId("run", current!.runId!),
        failureCode: "agent_failed",
      });
    }
    // Out of attempts, it stays with its last Run until new evidence.
    expect(await holder()).toEqual({
      runId: attempts.at(-1),
      status: "unsettled",
    });
    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    expect(await holder()).toEqual({
      runId: attempts.at(-1),
      status: "unsettled",
    });
    expect(
      await getDb(ctx.db)
        .select({ id: run.id })
        .from(run)
        .where(eq(run.purpose, "mail_import")),
    ).toHaveLength(MAIL_IMPORT_ATTEMPTS_PER_REVISION);
  });

  it.each([
    {
      provider: "openai",
      model: FAST_MODEL,
      endpoint: "responses",
    },
    {
      provider: "openai",
      model: QUALITY_MODEL,
      endpoint: "responses",
    },
    {
      provider: "anthropic",
      model: CHAT_PROVIDERS.anthropic.models.standard,
      endpoint: "v1/messages",
    },
  ] as const)(
    "admits member-selected coordinator $model past a spent background budget",
    async ({ provider, model, endpoint }) => {
      const { party, mail } = await source();
      const [admitted] = await startMailImport(ctx.db, {
        ledgerPartyId: party.id,
        userId: ctx.actor.userId,
        messageIds: [mail.id],
        expectedChecksums: [
          { orderMailId: mail.id, checksum: mail.rawChecksum },
        ],
      });
      if (!admitted) throw new Error("Selected mail Run missing");
      let transmissions = 0;
      const paidGateway = (runId: string) =>
        gatewayFetchThrough({
          provider,
          beforeRequest: runRequestPreflight(
            ctx.db,
            parseEntityId("run", runId),
          ),
          gateway: async () => {
            transmissions += 1;
            return Response.json({});
          },
        });
      const paid = paidGateway(admitted.runId);
      const url = `https://ai-gateway.invalid/${provider}/${endpoint}`;
      const body = JSON.stringify(
        provider === "anthropic"
          ? { model, max_tokens: 32, messages: [] }
          : { model, input: [] },
      );
      const request = () => paid(url, { method: "POST", body });
      // Foreground coordinator work is not budgeted background spend.
      await getDb(ctx.db)
        .insert(aiUsage)
        .values({
          runId: parseEntityId("run", admitted.runId),
          feature: "purchase_import_agent",
          provider: "openai",
          model: FAST_MODEL,
          operation: "agent.generation",
          durationMs: 1,
          chargedCost: 1,
        });
      await expect(request()).resolves.toBeInstanceOf(Response);
      expect(transmissions).toBe(1);
      await getDb(ctx.db)
        .update(run)
        .set({ status: "cancelled", failureCode: "user_cancelled" })
        .where(eq(run.id, parseEntityId("run", admitted.runId)));
      await expect(request()).rejects.toThrow(/executable/iu);
      expect(transmissions).toBe(1);
      const [previous] = await getDb(ctx.db)
        .select({ shortcode: run.shortcode })
        .from(run)
        .where(eq(run.id, parseEntityId("run", admitted.runId)));
      if (!previous) throw new Error("Selected Run missing");
      const successor = await controlRun(ctx.db, ctx.actor, {
        runPublicId: previous.shortcode,
        action: "retry",
      });
      if (!("successorRunId" in successor) || !successor.successorRunId)
        throw new Error("Selected retry missing");
      const [retryScope] = await getDb(ctx.db)
        .select({
          predecessorRunId: run.predecessorRunId,
          input: run.input,
        })
        .from(run)
        .where(eq(run.id, parseEntityId("run", successor.successorRunId)));
      expect(retryScope?.predecessorRunId).toBe(admitted.runId);
      expect(mailResearchRunInput.parse(retryScope?.input).sources).toEqual([
        { orderMailId: mail.id, checksum: mail.rawChecksum },
      ]);
      const retryPaid = paidGateway(successor.successorRunId);
      await expect(
        retryPaid(url, {
          method: "POST",
          body,
        }),
      ).resolves.toBeInstanceOf(Response);
      expect(transmissions).toBe(2);
    },
  );

  it("refuses a historical ownership block before admitting or dispatching mail", async () => {
    const { party, mail } = await source();
    await updateEmailStateWhere(
      ctx.db,
      {
        status: "unsettled",
        classificationVersion: "legacy-source-identity-unresolved/v1",
      },
      eq(emailTable.orderMailId, mail.id),
    );
    const before = await getDb(ctx.db).select().from(emailTable);
    const retainedBefore = await getDb(ctx.db).select().from(orderMail);
    await expect(
      startMailImport(ctx.db, {
        ledgerPartyId: party.id,
        userId: ctx.actor.userId,
        mailboxId: mail.mailboxId,
        messageIds: [mail.id],
      }),
    ).rejects.toThrow(/historical.*ownership|original.*mapping/u);
    expect(await getDb(ctx.db).select().from(run)).toEqual([]);
    expect(await getDb(ctx.db).select().from(emailTable)).toEqual(before);
    expect(await getDb(ctx.db).select().from(orderMail)).toEqual(
      retainedBefore,
    );
  });
  it("commits mail admission and dispatch intent atomically", async () => {
    const { party, mail } = await source();
    const input = {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail.mailboxId,
      messageIds: [mail.id],
    };
    await expect(
      withTransaction(ctx.db, async (tx) => {
        await startMailImport(databaseForTransaction(tx), input);
        expect(
          (await tx.select().from(run)).filter(
            (row) => row.dispatchEventId !== null,
          ),
        ).toHaveLength(1);
        throw new Error("Synthetic admission rollback");
      }),
    ).rejects.toThrow("Synthetic admission rollback");
    expect(await dispatches()).toEqual([]);
    expect(await getDb(ctx.db).select().from(run)).toEqual([]);
    await withTransaction(ctx.db, async (tx) => {
      await startMailImport(databaseForTransaction(tx), input);
      expect(
        (await tx.select().from(run)).filter(
          (row) => row.dispatchEventId !== null,
        ),
      ).toHaveLength(1);
    });
    expect(await dispatches()).toHaveLength(1);
  });
  it("admits a source set once, with durable message ownership and no browser prerequisite", async () => {
    const { party, mail } = await source();
    const input = {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail.mailboxId,
      messageIds: [mail.id],
    };
    const first = await startMailImport(ctx.db, input);
    expect(first).toHaveLength(1);
    expect(await startMailImport(ctx.db, input)).toEqual(first);
    const [result] = first;
    if (!result) throw new Error("Research Run was not created");
    expect(await dispatches()).toHaveLength(1);
    const [saved] = await getDb(ctx.db)
      .select()
      .from(run)
      .where(eq(run.id, parseEntityId("run", result.runId)));
    expect(saved).toMatchObject({
      vendorId: null,
      vendorAccountId: null,
      purpose: "mail_import",
      status: "running",
      endedAt: null,
      coordinatorModel: coordinatorModelFor("mail_import"),
    });
    const [ledger] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.orderMailId, mail.id));
    expect(ledger).toMatchObject({
      status: "researching",
      runId: result.runId,
    });
    expect(await frozenSources(result.runId)).toMatchObject([
      { orderMailId: mail.id, checksum: mail.rawChecksum },
    ]);
  });
  it("refuses stale and foreign source admission without creating a Run", async () => {
    const { party, mail } = await source();
    const input = {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail.mailboxId,
      messageIds: [mail.id],
    };
    await expect(
      startMailImport(ctx.db, {
        ...input,
        expectedChecksums: [{ orderMailId: mail.id, checksum: "b".repeat(64) }],
      }),
    ).rejects.toThrow(/changed/);
    await expect(
      startMailImport(ctx.db, { ...input, userId: "synthetic-other-user" }),
    ).rejects.toThrow(/member|owner/);
    expect(await getDb(ctx.db).select().from(run)).toEqual([]);
  });
  it("reuses the active owner when scoped and broad discovery batches overlap", async () => {
    const { party, mail } = await source();
    const second = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId: mail.mailboxId,
      messageId: "synthetic-second",
      sender: mail.sender,
      subject: "Shipping update",
      receivedAt: mail.receivedAt,
      checksum: "b".repeat(64),
      content: mail.content,
    });
    if (!second) throw new Error("Second synthetic source did not persist");
    const input = {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail.mailboxId,
      messageIds: [mail.id],
    };
    const [first] = await startMailImport(ctx.db, input);
    if (!first) throw new Error("First research Run was not created");
    const overlapping = await startMailImport(ctx.db, {
      ...input,
      messageIds: [mail.id, second.id],
    });
    expect(overlapping).toHaveLength(2);
    expect(overlapping).toContainEqual(first);
    expect(await dispatches()).toHaveLength(2);
    const [stillOwned] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.orderMailId, mail.id));
    expect(stillOwned?.runId).toBe(first.runId);
    const fresh = overlapping.find((result) => result.runId !== first.runId);
    if (!fresh) throw new Error("Fresh source was not admitted");
    expect(await frozenSources(fresh.runId)).toMatchObject([
      { orderMailId: second.id },
    ]);
  });
});

// Fresh mail must not wait behind the UUID-ordered recheck backlog, and a
// wave of it must fill coordinator slots instead of trickling one by one.
describe("newest-first pending admission", () => {
  const ctx = withTestDb();
  const mailbox = "synthetic-pending-mailbox";

  async function member() {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Pending admission member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: mailbox,
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
    await setMailImport(ctx.db, { mailboxId: mailbox, enabled: true });
    return party;
  }

  /** `count` pending related Emails, received one day apart (index 1 is newest). */
  async function pendingMail(
    party: { id: Parameters<typeof retainedMailFixture>[1]["ledgerPartyId"] },
    count: number,
    text: (index: number) => string = (index) =>
      `Synthetic pending receipt ${index}`,
    sender?: (index: number) => string,
  ) {
    const mails = [];
    for (let index = 1; index <= count; index++) {
      const mail = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId: mailbox,
        messageId: `synthetic-pending-${index}`,
        checksum: index.toString(16).padStart(64, "0"),
        sender: sender?.(index),
        subject: text(index),
        bodyText: text(index),
        receivedAt: new Date(Date.UTC(2026, 8, 30 - index, 12)),
      });
      if (!mail) throw new Error("Synthetic pending mail did not persist");
      mails.push(mail);
    }
    return mails;
  }

  const importRuns = async () =>
    (
      await getDb(ctx.db)
        .select({ id: run.id, input: run.input, status: run.status })
        .from(run)
        .where(eq(run.purpose, "mail_import"))
    ).map((row) => ({
      id: row.id,
      status: row.status,
      sources: (
        mailResearchRunInput.safeParse(row.input).data?.sources ?? []
      ).map((source) => source.orderMailId),
    }));

  /** Running Mail imports that hold `count` of the four coordinator slots. */
  async function holdSlots(
    party: Awaited<ReturnType<typeof member>>,
    count: number,
  ) {
    const busy = [];
    for (let index = 0; index < count; index++)
      busy.push(
        await insertWithShortcode(ctx.db, "run", {
          ledgerPartyId: party.id,
          actorUserId: ctx.actor.userId,
          actorName: "Synthetic actor",
          actorEmail: "synthetic@example.test",
          actorLedgerPartyShortcode: party.shortcode,
          actorLedgerPartyName: party.name,
          actorLedgerPartyKind: party.kind,
          trigger: "discovery",
          purpose: "mail_import",
          coordinatorModel: coordinatorModelFor("mail_import"),
          status: "running",
          input: { kind: "mail_research", sources: [] },
        }),
      );
    return busy;
  }

  const freeSlots = (busy: Awaited<ReturnType<typeof holdSlots>>) =>
    getDb(ctx.db)
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(
        inArray(
          run.id,
          busy.map((row) => row.id),
        ),
      );

  it("admits the newest pending Emails first and resumes the older rest once a slot frees", async () => {
    const party = await member();
    const mails = await pendingMail(party, 13);
    // Three of the four coordinator slots are busy: one Run fits.
    const busy = await holdSlots(party, 3);
    const first = await importPendingEmails(ctx.db);
    expect(first).toMatchObject({
      errors: [],
      capacityReached: true,
      pending: { done: false },
      // The UUID recheck sweep has not started.
      after: null,
      resume: null,
    });
    const [admitted] = (await importRuns()).filter(
      (row) => row.sources.length > 0,
    );
    expect(admitted?.sources).toHaveLength(8);
    expect(new Set(admitted?.sources)).toEqual(
      new Set(mails.slice(0, 8).map((mail) => mail.id)),
    );
    const [oldest] = await getDb(ctx.db)
      .select({ runId: emailTable.runId, status: emailTable.status })
      .from(emailTable)
      .where(eq(emailTable.orderMailId, mails[12]!.id));
    expect(oldest).toEqual({ runId: null, status: "pending" });

    await freeSlots(busy);
    const resumed = await importPendingEmails(ctx.db, {
      pending: first.pending,
    });
    expect(resumed).toMatchObject({
      errors: [],
      capacityReached: false,
      pending: { done: true },
    });
    const [later] = await getDb(ctx.db)
      .select({ status: emailTable.status })
      .from(emailTable)
      .where(eq(emailTable.orderMailId, mails[12]!.id));
    expect(later?.status).toBe("researching");
  });

  /** One sweep page past the newest-first pass, which began before any mail. */
  const sweepPage = (
    cursor: Parameters<typeof discoverPurchases>[1],
    deadline = new Date(Date.now() + 25_000),
    sent: { body: unknown; delaySeconds?: number }[] = [],
  ) =>
    withCfEnv(
      fromPartial<Env>({
        BACKGROUND_QUEUE: {
          sendBatch: async (batch: Iterable<(typeof sent)[number]>) => {
            sent.push(...batch);
          },
        },
        GOOGLE_CLIENT_ID: "synthetic-google-id",
        GOOGLE_CLIENT_SECRET: "synthetic-google-secret",
      }),
      () =>
        discoverPurchases(ctx.db, cursor, {
          deadline,
          signal: new AbortController().signal,
          fence: async () => {},
          renew: async () => true,
          fenced: async (work) => work(ctx.db),
        }),
    );

  it.each([
    [
      "during the recheck of old mail",
      {
        phase: "unsettled_emails",
        pending: { done: true },
        // The recheck is already past every Email.
        emailAfter: "ffffffff-ffff-4fff-bfff-ffffffffffff",
      },
    ],
    ["during a later phase", { phase: "refunds" }],
  ])(
    "imports an Email stored %s without restarting the sweep",
    async (_, at) => {
      const party = await member();
      const sweepStartedAt = new Date().toISOString();
      const [mail] = await pendingMail(party, 1);
      const page = await sweepPage({ ...at, sweepStartedAt });
      expect((await importRuns()).map((row) => row.sources)).toEqual([
        [mail!.id],
      ]);
      expect(page).toEqual({ cursor: null, done: true });
    },
  );

  describe("with one Email whose original is missing", () => {
    const missingOriginal = async (orderMailId: string) => {
      await getDb(ctx.db)
        .update(orderMail)
        .set({ contentObjectKey: `missing/${orderMailId}` })
        .where(eq(orderMail.id, orderMailId));
    };

    it.each([
      ["the first phase", null],
      ["the check for stored mail", "refunds"],
    ])(
      "%s admits the others, records it on the Email and leaves it alone",
      async (_, phase) => {
        const party = await member();
        const sweepStartedAt = new Date().toISOString();
        const mails = await pendingMail(party, 3);
        await missingOriginal(mails[1]!.id);
        const at = phase && { phase, sweepStartedAt };
        const sent: { body: unknown; delaySeconds?: number }[] = [];
        const page = await sweepPage(at, undefined, sent);
        expect(
          (await importRuns()).flatMap((row) => row.sources).sort(),
        ).toEqual([mails[0]!.id, mails[2]!.id].sort());
        // Later phases and the end of the sweep look for stored mail again.
        expect(page.itemError).toMatchObject({ errors: [expect.any(Error)] });
        const failures = getDb(ctx.db)
          .select({ messageId: emailTable.messageId })
          .from(emailRetrievalFailure)
          .innerJoin(
            emailTable,
            eq(emailTable.id, emailRetrievalFailure.emailId),
          );
        expect(await failures).toEqual([{ messageId: "synthetic-pending-2" }]);
        const wake = expect.objectContaining({
          body: expect.objectContaining({ jobKey: "purchase-discovery" }),
        });
        const retry = sent.find((message) => message.delaySeconds === 3600);
        expect(retry).toEqual(wake);
        // Another sweep in between finds the original still held back, so it
        // must not answer the retry.
        const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
        const claim = (ask: "sweep" | "repair", minutes: number, at?: number) =>
          gate.claimSweep("purchase_discovery", {
            ask,
            from: `synthetic-${ask}`,
            token: `synthetic-${ask}-token`,
            leaseMs: 60_000,
            atMs: at,
            nowMs: Date.now() + minutes * 60_000,
          });
        expect(await claim("sweep", 15)).toMatchObject({ status: "owned" });
        await gate.settleSweep("purchase_discovery", "synthetic-sweep-token", {
          done: true,
          leaseMs: 60_000,
        });
        const { at: eligibleAt } = z
          .object({ cursor: z.object({ at: z.number() }) })
          .parse(retry?.body).cursor;
        expect(await claim("repair", 61, eligibleAt)).toMatchObject({
          status: "owned",
          full: true,
        });
        sent.length = 0;
        expect(
          (await sweepPage(at, undefined, sent)).itemError,
        ).toBeUndefined();
        expect(sent).not.toContainEqual(wake);

        // An hour later it is tried again, and a restored original imports.
        await getDb(ctx.db)
          .update(emailRetrievalFailure)
          .set({ createdAt: sql`now() - interval '61 minutes'` });
        await getDb(ctx.db)
          .update(orderMail)
          .set({ contentObjectKey: mails[1]!.contentObjectKey })
          .where(eq(orderMail.id, mails[1]!.id));
        await sweepPage(at);
        expect((await importRuns()).flatMap((row) => row.sources)).toContain(
          mails[1]!.id,
        );
      },
    );
  });

  describe("when no Mail import slot frees", () => {
    const outage = "Synthetic queue outage";
    const refuse: { body: unknown; delaySeconds?: number }[] = Object.assign(
      [],
      {
        push: () => {
          throw new Error(outage);
        },
      },
    );
    it("finishes the sweep only after queuing the deferred recheck", async () => {
      await holdSlots(await member(), 4);
      // No Email waits for its first import, so nothing else would ask again.
      const at = {
        phase: "unsettled_emails",
        pending: { done: true },
        capacityWaits: 40,
        sweepStartedAt: new Date().toISOString(),
      };
      await expect(sweepPage(at, undefined, refuse)).rejects.toThrow(outage);

      const sent: { body: unknown; delaySeconds?: number }[] = [];
      const before = Date.now();
      expect(await sweepPage(at, undefined, sent)).toMatchObject({
        done: true,
      });
      expect(sent).toEqual([
        {
          body: expect.objectContaining({
            jobKey: "purchase-discovery",
            cursor: { wake: "repair", at: expect.any(Number) },
          }),
          delaySeconds: 1800,
        },
      ]);
      // Later than this walk's own start, which therefore cannot answer it.
      const { at: owedAt } = z
        .object({ cursor: z.object({ at: z.number() }) })
        .parse(sent[0]!.body).cursor;
      expect(owedAt).toBeGreaterThanOrEqual(before);
    });

    it("fails a fresh mail page whose last retry the queue refuses", async () => {
      const party = await member();
      await pendingMail(party, 1);
      await holdSlots(party, 4);
      const at = { phase: "pending_emails", mailOnly: true, capacityWaits: 40 };
      await expect(sweepPage(at, undefined, refuse)).rejects.toThrow(outage);
      const sent: { body: unknown; delaySeconds?: number }[] = [];
      expect(await sweepPage(at, undefined, sent)).toMatchObject({
        done: true,
      });
      expect(sent).toEqual([
        {
          body: expect.objectContaining({ cursor: { wake: "mail" } }),
          delaySeconds: 1800,
        },
      ]);
    });

    it("starts over at the newest Email when one arrives during a walk's last mail pass", async () => {
      const party = await member();
      const [older] = await pendingMail(party, 1);
      const busy = await holdSlots(party, 4);
      const queued: BackgroundJobMessage[] = [];
      const gate = new CronGateDurableObjectImpl(createTestSqlStorage());
      const env = fromPartial<Env>({
        GOOGLE_CLIENT_ID: "synthetic-google-id",
        GOOGLE_CLIENT_SECRET: "synthetic-google-secret",
        CRON_GATE: { idFromName: () => fromPartial({}), get: () => gate },
        BACKGROUND_QUEUE: {
          sendBatch: async (
            batch: Iterable<{ body: BackgroundJobMessage }>,
          ) => {
            for (const { body } of batch) queued.push(body);
          },
        },
      });
      const deliver = (cursor: PageJson) =>
        withCfEnv(env, () =>
          executeBackgroundJobV4(
            ctx.db,
            {
              version: 4,
              kind: "scheduled_job",
              jobKey: "purchase-discovery",
              cursor,
            },
            crypto.randomUUID(),
          ),
        );
      const continuation = () => {
        const chain = z.looseObject({ chain: z.string() }).catchall(z.json());
        const [cursor] = queued.splice(0).flatMap((message) => {
          const parsed =
            message.kind === "scheduled_job" && chain.safeParse(message.cursor);
          return parsed && parsed.success ? [parsed.data] : [];
        });
        if (!cursor) throw new Error("The mail pass did not continue.");
        return cursor;
      };
      await deliver({
        phase: "browser_evidence",
        deferredMail: true,
        sweepStartedAt: new Date().toISOString(),
      });
      // The walk has nothing left but mail, which waits for a slot.
      await deliver(continuation());
      const waiting = continuation();
      expect(waiting).toMatchObject({ phase: "pending_emails" });
      queued.length = 0;

      // Many pages later, past the older Email, a newer one arrives.
      const [row] = await getDb(ctx.db)
        .select({ id: emailTable.id })
        .from(emailTable)
        .where(eq(emailTable.orderMailId, older!.id));
      const arrived = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId: mailbox,
        messageId: "synthetic-arrived",
        checksum: "f".repeat(64),
        subject: "Synthetic newer receipt",
        bodyText: "Synthetic newer receipt",
        receivedAt: new Date(Date.UTC(2026, 9, 2, 12)),
      });
      await deliver({ wake: "mail" });
      await freeSlots(busy);
      await deliver({
        ...waiting,
        pending: {
          receivedAt: "2026-09-29 12:00:00+00",
          afterId: row!.id,
          skipped: [],
          done: false,
        },
      });
      expect((await importRuns()).flatMap((entry) => entry.sources)).toContain(
        arrived?.id,
      );
    });
  });

  describe("with a confirmed sender behind an importer revision's backlog", () => {
    const drained = {
      receivedAt: null,
      afterId: null,
      skipped: [],
      done: true,
    };

    /**
     * Four unsettled Emails an older importer read. The one with the highest
     * UUID waits for its seller; the recheck sweep reaches the rest first.
     */
    async function backlog() {
      const party = await member();
      const mails = (
        await pendingMail(
          party,
          4,
          undefined,
          (index) => `receipts@shop-${index}.example`,
        )
      ).sort((a, b) => (a.emailId < b.emailId ? -1 : 1));
      const waiting = mails.at(-1)!;
      for (const mail of mails) {
        const [started] = await startMailImport(ctx.db, {
          ledgerPartyId: party.id,
          userId: ctx.actor.userId,
          mailboxId: mailbox,
          messageIds: [mail.id],
        });
        await settle(mail, started!.runId, mail !== waiting);
      }
      const shop = await createRepoEntity(ctx, "vendor", {
        name: "Synthetic confirmed shop",
      });
      return {
        party,
        waiting,
        older: mails.slice(0, -1),
        shop,
        seller: waiting.sender!,
      };
    }

    /** The Run ends without settling the Email. */
    async function settle(
      mail: Awaited<ReturnType<typeof pendingMail>>[number],
      runId: Parameters<typeof settleMail>[1]["importRunId"] & string,
      outdated: boolean,
    ) {
      await settleMail(ctx.db, {
        mail,
        importRunId: runId,
        status: "unsettled",
        detail: "Synthetic gap.",
        judgment: {
          kind: "unresolved",
          reason: "Synthetic gap.",
          category: outdated ? "missing_evidence" : "identity_ambiguity",
        },
      });
      await getDb(ctx.db)
        .update(run)
        .set({
          status: "completed",
          endedAt: new Date(),
          ...(outdated && { skillRevision: "synthetic-older-importer" }),
        })
        .where(eq(run.id, runId));
    }

    const confirm = ({
      shop,
      seller,
    }: Pick<Awaited<ReturnType<typeof backlog>>, "shop" | "seller">) =>
      withTransaction(ctx.db, (tx) =>
        setSenderAttribution(
          tx,
          { sender: seller, vendorId: shop.output.id, expectedVendorIds: [] },
          ctx.actor,
        ),
      );

    const researching = async () =>
      (
        await getDb(ctx.db)
          .select({ id: emailTable.id })
          .from(emailTable)
          .where(eq(emailTable.status, "researching"))
      ).map(({ id }) => id);

    it.each([
      [
        "a sweep page",
        () => importPendingEmails(ctx.db, { pending: drained }),
        { capacityReached: true, prioritySenders: { done: true } },
      ],
      [
        "a mail wake",
        () => sweepPage({ phase: "pending_emails", mailOnly: true }),
        { cursor: null, done: true },
      ],
      [
        "a wake that joins a running sweep",
        () =>
          sweepPage({
            phase: "unsettled_emails",
            pending: drained,
            mailWanted: true,
            sweepStartedAt: new Date().toISOString(),
          }),
        { done: false, cursor: { mailWanted: false } },
      ],
    ])("admits its Email first on %s", async (_, page, expected) => {
      const { party, waiting, older, shop, seller } = await backlog();
      await holdSlots(party, 3);
      expect(await hasPrioritySenderRecheckCandidates(ctx.db)).toBe(false);
      await confirm({ shop, seller });
      expect(await hasPrioritySenderRecheckCandidates(ctx.db)).toBe(true);
      expect(await page()).toMatchObject(expected);
      expect(await researching()).toEqual([waiting.emailId]);
      expect(await hasPrioritySenderRecheckCandidates(ctx.db)).toBe(false);

      // The mapping is spent once its Run ends without settling the Email.
      const [held] = await getDb(ctx.db)
        .select({ runId: emailTable.runId })
        .from(emailTable)
        .where(eq(emailTable.id, waiting.emailId));
      await settle(waiting, held!.runId!, false);
      expect(await hasPrioritySenderRecheckCandidates(ctx.db)).toBe(false);
      // The backlog follows.
      await importPendingEmails(ctx.db, { pending: drained });
      const next = await researching();
      expect(next.length).toBeGreaterThan(0);
      expect(older.map(({ emailId }) => emailId)).toEqual(
        expect.arrayContaining(next),
      );
    });

    it("keeps its Email first in line until a slot frees", async () => {
      const { party, waiting, shop, seller } = await backlog();
      const busy = await holdSlots(party, 4);
      await confirm({ shop, seller });
      const blocked = await sweepPage({
        phase: "pending_emails",
        mailOnly: true,
      });
      expect(blocked).toMatchObject({
        done: false,
        cursor: { mailOnly: true, capacityWaits: 1 },
        availableAt: expect.any(Date),
      });
      expect(await researching()).toEqual([]);
      const joined = await sweepPage({
        phase: "refunds",
        mailWanted: true,
        sweepStartedAt: new Date().toISOString(),
      });
      expect(joined).toMatchObject({ done: true, mailWaits: true });

      await freeSlots(busy.slice(0, 1));
      expect(await sweepPage(blocked.cursor)).toMatchObject({ done: true });
      expect(await researching()).toEqual([waiting.emailId]);
    });

    it("comes back when newest mail takes the last slot", async () => {
      const { party, waiting, shop, seller } = await backlog();
      const busy = await holdSlots(party, 3);
      await confirm({ shop, seller });
      const fresh = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId: mailbox,
        messageId: "synthetic-fresh",
        checksum: "e".repeat(64),
      });
      const first = await sweepPage({
        phase: "pending_emails",
        mailOnly: true,
      });
      expect(first).toMatchObject({
        done: false,
        cursor: { pending: { done: true }, capacityWaits: 1 },
      });
      expect(await researching()).toEqual([fresh.emailId]);
      await freeSlots(busy);
      expect(await sweepPage(first.cursor)).toMatchObject({ done: true });
      expect((await researching()).sort()).toEqual(
        [fresh.emailId, waiting.emailId].sort(),
      );
    });

    /** Runs `at` just before the nth read of how many Runs hold a slot. */
    const atSlotCheck = (nth: number, at: () => void | Promise<unknown>) => {
      let seen = 0;
      onStatement = (text) => {
        if (!text.includes("count(*)::int") || !text.includes('from "Run"'))
          return;
        if (++seen === nth) return at();
      };
      return () => seen >= nth;
    };

    // Failure: time ran out inside the first admission, the pass read as done,
    // and the wake ended with the confirmed sender's Email still waiting.
    it("comes back when the page ends inside its admission", async () => {
      const { waiting, shop, seller } = await backlog();
      await confirm({ shop, seller });
      let expired = false;
      const deadline = new Date();
      deadline.getTime = () => (expired ? 0 : Date.now() + 25_000);
      // Slot checks: the page, then this candidate's own, before its preflight.
      const reached = atSlotCheck(2, () => {
        expired = true;
      });
      let cut: Awaited<ReturnType<typeof sweepPage>>;
      try {
        cut = await sweepPage(
          { phase: "pending_emails", mailOnly: true },
          deadline,
        );
      } finally {
        onStatement = undefined;
      }
      expect(reached()).toBe(true);
      expect(cut).toMatchObject({
        done: false,
        cursor: { mailOnly: true, pending: { done: true }, capacityWaits: 0 },
      });
      expect(await researching()).toEqual([]);
      expect(await sweepPage(cut.cursor)).toMatchObject({ done: true });
      expect(await researching()).toEqual([waiting.emailId]);
    });

    /** A page whose first sender admission outlasts that pass's half of it. */
    async function cutAtHalf<T>(work: (deadline: Date) => Promise<T>) {
      const now = Date.now.bind(Date);
      let ahead = 0;
      const clock = vi
        .spyOn(Date, "now")
        .mockImplementation(() => now() + ahead);
      const reached = atSlotCheck(2, () => {
        ahead = 60_000;
      });
      try {
        const page = await work(new Date(now() + 100_000));
        expect(reached()).toBe(true);
        return page;
      } finally {
        onStatement = undefined;
        clock.mockRestore();
      }
    }

    // Failure: a sender pass that always uses up its half restarts the walk.
    it("leaves the sweep its half when the sender pass uses up its own", async () => {
      const { older, shop, seller } = await backlog();
      await confirm({ shop, seller });
      expect(
        await cutAtHalf((deadline) =>
          importPendingEmails(ctx.db, {
            pending: drained,
            claim: { deadline },
          }),
        ),
      ).toMatchObject({
        errors: [],
        prioritySenders: { done: false },
        sweepDone: true,
        capacityReached: false,
      });
      expect(await researching()).toEqual(
        expect.arrayContaining(older.map(({ emailId }) => emailId)),
      );
    });

    it("goes on past the sweep while confirmed senders still wait", async () => {
      const { shop, seller } = await backlog();
      await confirm({ shop, seller });
      const page = await cutAtHalf((deadline) =>
        sweepPage(
          {
            phase: "unsettled_emails",
            pending: drained,
            phaseFirst: true,
            sweepStartedAt: new Date().toISOString(),
          },
          deadline,
        ),
      );
      expect(page.cursor).not.toMatchObject({ phase: "unsettled_emails" });
    });

    const sweepStart = () => ({
      phase: "unsettled_emails",
      pending: drained,
      sweepStartedAt: new Date().toISOString(),
    });

    // Failure: time ran out as the sender lookup found nothing, and reading
    // the sweep's own page then threw away the whole sweep.
    it("reads the sweep on the next page when finding no sender uses up this one", async () => {
      const { older, shop } = await backlog();
      await confirm({ shop, seller: "receipts@no-mail.example" });
      let expired = false;
      const deadline = new Date();
      deadline.getTime = () => (expired ? 0 : Date.now() + 25_000);
      onStatement = (text) => {
        if (text.includes("sender_identity")) expired = true;
      };
      let cut: Awaited<ReturnType<typeof sweepPage>>;
      try {
        cut = await sweepPage({ ...sweepStart(), phaseFirst: true }, deadline);
      } finally {
        onStatement = undefined;
      }
      expect(expired).toBe(true);
      expect(cut.itemError).toBeUndefined();
      expect(cut).toMatchObject({
        done: false,
        cursor: {
          phase: "unsettled_emails",
          emailAfter: null,
          retained: null,
          prioritySenders: { done: true },
        },
      });
      expect(await researching()).toEqual([]);
      const next = await sweepPage(cut.cursor);
      expect(next.cursor).not.toMatchObject({ phase: "unsettled_emails" });
      expect((await researching()).sort()).toEqual(
        older.map(({ emailId }) => emailId).sort(),
      );
    });

    describe("whose first Email cannot be admitted", () => {
      /** Two confirmed senders; the first one's admission uses up its page. */
      async function stuck(fails: boolean) {
        const { waiting, older, shop, seller } = await backlog();
        await confirm({ shop, seller });
        const first = older[0]!;
        const newest = await createRepoEntity(ctx, "vendor", {
          name: "Synthetic newest shop",
        });
        await confirm({ shop: newest, seller: first.sender! });
        let attempts = 0;
        const page = async (cursor: Parameters<typeof sweepPage>[0]) => {
          let expired = false;
          const deadline = new Date();
          deadline.getTime = () => (expired ? 0 : Date.now() + 25_000);
          onStatement = (_, values) => {
            if (expired || !JSON.stringify(values ?? []).includes(first.id))
              return;
            expired = true;
            attempts++;
            if (fails) return Promise.reject(new Error("Synthetic failure"));
          };
          try {
            return await sweepPage(cursor, deadline);
          } finally {
            onStatement = undefined;
          }
        };
        return { first, waiting, page, attempts: () => attempts };
      }

      // Failure: every page tried the same first Email again, so the next
      // confirmed sender was never reached and the wake never ended.
      it("goes on to the next sender after it fails", async () => {
        const { first, waiting, page, attempts } = await stuck(true);
        const cut = await page({ phase: "pending_emails", mailOnly: true });
        expect(cut).toMatchObject({
          done: false,
          cursor: {
            mailOnly: true,
            prioritySenders: { skipped: [first.emailId], done: false },
          },
          itemError: { errors: [expect.any(Error)] },
        });
        expect(await researching()).toEqual([]);
        expect(await page(cut.cursor)).toEqual({ cursor: null, done: true });
        expect(await researching()).toEqual([waiting.emailId]);
        expect(attempts()).toBe(1);

        // A later wake tries it again.
        expect(
          await sweepPage({ phase: "pending_emails", mailOnly: true }),
        ).toMatchObject({ done: true });
        expect(await researching()).toContain(first.emailId);
      });

      it("goes on to the next sender after it uses up two pages", async () => {
        const { first, waiting, page, attempts } = await stuck(false);
        const cut = await page({ phase: "pending_emails", mailOnly: true });
        expect(cut).toMatchObject({
          cursor: { prioritySenders: { skipped: [], alone: [first.emailId] } },
        });
        const again = await page(cut.cursor);
        expect(again).toMatchObject({
          cursor: { prioritySenders: { skipped: [first.emailId] } },
        });
        expect(await page(again.cursor)).toEqual({ cursor: null, done: true });
        expect(await researching()).toEqual([waiting.emailId]);
        expect(attempts()).toBe(2);
      });

      it("keeps its place between the pages of a sweep", async () => {
        const { first, page } = await stuck(true);
        const cut = await page({ ...sweepStart(), mailWanted: true });
        expect(cut).toMatchObject({
          done: false,
          cursor: {
            phase: "unsettled_emails",
            mailWanted: true,
            prioritySenders: { skipped: [first.emailId], done: false },
          },
        });
      });

      // Failure: starting at 499 skipped IDs, two further refusals/failures
      // followed by deadline expiry persisted 501 IDs and left done=false.
      it("caps prioritySenders.skipped at 500 and marks done when the skip limit is reached before deadline expiry", async () => {
        const { older } = await backlog();
        const [first, second, third] = older;
        expect(first && second && third).toBeTruthy();
        for (const [index, candidate] of [third!, second!, first!].entries()) {
          const shop = await createRepoEntity(ctx, "vendor", {
            name: `Synthetic capped shop ${index}`,
          });
          await confirm({ shop, seller: candidate.sender! });
        }
        const seeded499 = Array.from({ length: 499 }, () =>
          crypto.randomUUID(),
        );

        // Case 1: two failing candidates followed by deadline expiry.
        let attempts = 0;
        let expired = false;
        const deadline = new Date();
        deadline.getTime = () => (expired ? 0 : Date.now() + 25_000);
        onStatement = (_, values) => {
          const serialized = JSON.stringify(values ?? []);
          if (
            serialized.includes(first!.id) ||
            serialized.includes(second!.id)
          ) {
            attempts++;
            if (attempts >= 2) expired = true;
            return Promise.reject(new Error("Synthetic cap failure"));
          }
        };
        let result: Awaited<ReturnType<typeof importPendingEmails>>;
        try {
          result = await importPendingEmails(ctx.db, {
            newestOnly: true,
            pending: drained,
            prioritySenders: { skipped: seeded499, alone: [], done: false },
            claim: { deadline },
          });
        } finally {
          onStatement = undefined;
        }
        expect(result.prioritySenders.skipped.length).toBeLessThanOrEqual(500);
        expect(result.prioritySenders.skipped).toHaveLength(500);
        expect(result.prioritySenders.done).toBe(true);
        expect(attempts).toBe(1);

        // Case 2: deadline expires right as the 500th skip is recorded.
        let expiredOnFirst = false;
        const deadline2 = new Date();
        deadline2.getTime = () => (expiredOnFirst ? 0 : Date.now() + 25_000);
        onStatement = (_, values) => {
          if (JSON.stringify(values ?? []).includes(first!.id)) {
            expiredOnFirst = true;
            return Promise.reject(new Error("Synthetic cap failure on 500th"));
          }
        };
        let result2: Awaited<ReturnType<typeof importPendingEmails>>;
        try {
          result2 = await importPendingEmails(ctx.db, {
            newestOnly: true,
            pending: drained,
            prioritySenders: { skipped: seeded499, alone: [], done: false },
            claim: { deadline: deadline2 },
          });
        } finally {
          onStatement = undefined;
        }
        expect(expiredOnFirst).toBe(true);
        expect(result2.prioritySenders.skipped).toHaveLength(500);
        expect(result2.prioritySenders.done).toBe(true);
      });

      // Failure: an oversized persisted prioritySenders cursor (>500 skipped)
      // returned un-trimmed on early returns before admitPrioritySenderRechecks.
      it("normalizes an oversized persisted prioritySenders cursor on early capacity return", async () => {
        const { party } = await backlog();
        await holdSlots(party, 4);
        const oversized501 = Array.from({ length: 501 }, () =>
          crypto.randomUUID(),
        );
        const aloneId = crypto.randomUUID();

        // Direct schema parse normalizes oversized cursors and deduplicates
        // before applying the 500-entry cap.
        expect(
          prioritySenderCursor.parse({
            skipped: oversized501,
            alone: [aloneId],
            done: false,
          }),
        ).toEqual({
          skipped: oversized501.slice(0, 500),
          alone: [],
          done: true,
        });
        expect(
          prioritySenderCursor.parse({
            skipped: [oversized501[0]!, ...oversized501.slice(0, 499)],
            alone: [aloneId],
            done: false,
          }),
        ).toEqual({
          skipped: oversized501.slice(0, 499),
          alone: [aloneId],
          done: false,
        });

        // Early return in importPendingEmails when all 4 slots are full.
        const result = await importPendingEmails(ctx.db, {
          pending: drained,
          prioritySenders: {
            skipped: oversized501,
            alone: [aloneId],
            done: false,
          },
        });
        expect(result.capacityReached).toBe(true);
        expect(result.prioritySenders.skipped).toHaveLength(500);
        expect(result.prioritySenders.skipped).toEqual(
          oversized501.slice(0, 500),
        );
        expect(result.prioritySenders.alone).toEqual([]);
        expect(result.prioritySenders.done).toBe(true);

        // Oversized persisted `alone` (>50) with <500 skipped: deduplicated,
        // stripped of skipped IDs, and bounded to MAIL_IMPORT_SOURCE_CAP (50).
        const skippedPair = [crypto.randomUUID(), crypto.randomUUID()];
        const distinctAlone60 = Array.from({ length: 60 }, () =>
          crypto.randomUUID(),
        );
        const messyAlone = [
          skippedPair[0]!,
          distinctAlone60[0]!,
          distinctAlone60[0]!,
          skippedPair[1]!,
          ...distinctAlone60,
        ];
        const parsedAlone = prioritySenderCursor.parse({
          skipped: skippedPair,
          alone: messyAlone,
          done: false,
        });
        expect(parsedAlone).toEqual({
          skipped: skippedPair,
          alone: distinctAlone60.slice(0, 50),
          done: false,
        });
        expect(
          prioritySenderCursor.parse({
            skipped: skippedPair,
            alone: messyAlone,
            done: true,
          }),
        ).toEqual({
          skipped: skippedPair,
          alone: [],
          done: true,
        });

        const capacityWithAlone = await importPendingEmails(ctx.db, {
          pending: drained,
          prioritySenders: {
            skipped: skippedPair,
            alone: messyAlone,
            done: false,
          },
        });
        expect(capacityWithAlone.capacityReached).toBe(true);
        expect(capacityWithAlone.prioritySenders.skipped).toEqual(skippedPair);
        expect(capacityWithAlone.prioritySenders.alone).toHaveLength(50);
        expect(capacityWithAlone.prioritySenders.alone).toEqual(
          distinctAlone60.slice(0, 50),
        );
        expect(capacityWithAlone.prioritySenders.done).toBe(false);
      });
    });

    // Failure: another import took the last slot, admission returned nothing,
    // and the pass read that as a refusal instead of a wait for a slot.
    it.each([
      ["before its preflight", 3],
      ["before its locked check", 4],
      ["before its Run starts", 5],
    ])(
      "waits for a slot when another import takes the last one %s",
      async (_, check) => {
        const { party, waiting, shop, seller } = await backlog();
        const busy = await holdSlots(party, 4);
        const rival = busy.slice(0, 1);
        await freeSlots(rival);
        await confirm({ shop, seller });
        const reached = atSlotCheck(check, () =>
          getDb(ctx.db)
            .update(run)
            .set({ status: "running", endedAt: null })
            .where(eq(run.id, rival[0]!.id)),
        );
        let blocked: Awaited<ReturnType<typeof importPendingEmails>>;
        try {
          blocked = await importPendingEmails(ctx.db, {
            newestOnly: true,
            pending: drained,
            claim: { deadline: Date.now() + 25_000 },
          });
        } finally {
          onStatement = undefined;
        }
        expect(reached()).toBe(true);
        expect(blocked).toMatchObject({
          errors: [],
          prioritySenders: { done: false },
          capacityReached: true,
        });
        expect(await researching()).toEqual([]);
        await freeSlots(rival);
        expect(
          await importPendingEmails(ctx.db, {
            newestOnly: true,
            pending: blocked.pending,
            claim: { deadline: Date.now() + 25_000 },
          }),
        ).toMatchObject({
          prioritySenders: { done: true },
          capacityReached: false,
        });
        expect(await researching()).toEqual([waiting.emailId]);
      },
    );

    // Failure: each disputed sender cost another pair of reads, or the lookup
    // scanned every Email, inside one eight-second transaction.
    it("finds a proven sender behind disputed ones in one indexed read", async () => {
      const { party, waiting, older, shop, seller } = await backlog();
      await confirm({ shop, seller });
      // Vendors changed later claim the other senders, each claimed twice.
      for (const name of ["first", "second"]) {
        const rival = await createRepoEntity(ctx, "vendor", {
          name: `Synthetic ${name} claimant`,
        });
        await getDb(ctx.db)
          .update(vendor)
          .set({ orderEmailSenders: older.map((mail) => mail.sender!) })
          .where(eq(vendor.id, rival.entityId));
      }
      await getDb(ctx.db).execute(sql`
        WITH seeded AS (
          SELECT gen_random_uuid() AS id,
            ${SHORTCODE_PREFIX.email} || lpad(g::text, 7, '0') AS shortcode, g
          FROM generate_series(1, 4000) AS g
        ), identities AS (
          INSERT INTO "Entity" (id, kind, shortcode)
          SELECT id, ${"email"}, shortcode FROM seeded
        )
        INSERT INTO "Email" (
          id, shortcode, "ledgerPartyId", provider, "mailboxId", "messageId",
          sender, subject, checksum, status, classification, "receivedAt"
        )
        SELECT id, shortcode, ${party.id}::uuid, ${"gmail"}, ${mailbox},
          'synthetic-bulk-' || g::text,
          'Bulk <orders-' || (g % 500)::text || '@example.test>',
          repeat('x', 300), md5(g::text) || md5(g::text),
          ${"unsettled"}, ${"related"}, now()
        FROM seeded
      `);
      await getDb(ctx.db).execute(sql`ANALYZE "Email"`);

      const lookups: { text: string; values: unknown }[] = [];
      const attributed: string[] = [];
      onStatement = (text, values) => {
        if (/^\s*select/iu.test(text) && text.includes("sender_identity"))
          lookups.push({ text, values });
        if (text.includes("scoped_emails"))
          attributed.push(JSON.stringify(values));
      };
      try {
        expect(await hasPrioritySenderRecheckCandidates(ctx.db)).toBe(true);
        expect(lookups).toHaveLength(1);
        expect(attributed).toHaveLength(1);
        for (const sender of [seller, ...older.map((mail) => mail.sender!)])
          expect(attributed[0]).toContain(sender);
        // Admission reads its page once more, for the proven sender alone.
        await importPendingEmails(ctx.db, {
          newestOnly: true,
          pending: drained,
        });
      } finally {
        onStatement = undefined;
      }
      expect(lookups).toHaveLength(3);
      expect(await researching()).toEqual([waiting.emailId]);

      for (const { text, values } of lookups) {
        const given = z.array(z.unknown()).parse(values);
        // The statement as it ran, with its own parameters.
        const statement = sql.join(
          text
            .split(/\$(\d+)/u)
            .map((part, index) =>
              index % 2 ? sql.param(given[Number(part) - 1]) : sql.raw(part),
            ),
        );
        const explained = await getDb(ctx.db).execute<{
          "QUERY PLAN": unknown;
        }>(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`);
        const nodes = collectPlanNodes(explained.rows);
        expect(
          nodes.filter(
            (node) =>
              node["Node Type"] === "Seq Scan" &&
              node["Relation Name"] === "Email",
          ),
        ).toEqual([]);
        expect(nodes.map((node) => node["Index Name"])).toContain(
          "Email_sender_address_idx",
        );
      }
    });

    it("leaves out a sender two Vendors claim, a closed mailbox and an old mapping", async () => {
      const { shop, seller } = await backlog();
      await confirm({ shop, seller });
      const has = () => hasPrioritySenderRecheckCandidates(ctx.db);
      await setMailImport(ctx.db, { mailboxId: mailbox, enabled: false });
      expect(await has()).toBe(false);
      await setMailImport(ctx.db, { mailboxId: mailbox, enabled: true });
      expect(await has()).toBe(true);
      expect(
        await hasPrioritySenderRecheckCandidates(
          ctx.db,
          new Date(Date.now() + 60_000),
        ),
      ).toBe(false);
      const rival = await createRepoEntity(ctx, "vendor", {
        name: "Synthetic rival shop",
      });
      const claim = (senders: string[]) =>
        getDb(ctx.db)
          .update(vendor)
          .set({ orderEmailSenders: senders })
          .where(eq(vendor.id, rival.entityId));
      await claim([seller]);
      expect(await has()).toBe(false);
      await claim([]);
      expect(await has()).toBe(true);
      await getDb(ctx.db)
        .update(vendor)
        .set({ updatedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) })
        .where(eq(vendor.id, shop.entityId));
      expect(await has()).toBe(false);
    });
  });

  it("moves on to the next phase when looking for stored mail uses up a page", async () => {
    const spent = new Date(0);
    const at = { phase: "shipments", sweepStartedAt: new Date().toISOString() };
    const first = await sweepPage(at, spent);
    expect(first).toMatchObject({ done: false, cursor: at });
    const second = await sweepPage(first.cursor, spent);
    expect(second).toMatchObject({
      done: false,
      cursor: { phase: "shipment_deliveries" },
    });
  });

  it("does not read the recheck's page in a newest-first pass", async () => {
    await expect(
      importPendingEmails(ctx.db, {
        newestOnly: true,
        pending: { receivedAt: null, afterId: null, skipped: [], done: true },
        claim: { deadline: 0 },
      }),
    ).resolves.toMatchObject({ errors: [], pending: { done: true } });
  });

  it("leaves an Email that was ready before the sweep to the newest-first pass", async () => {
    const party = await member();
    await pendingMail(party, 1);
    await sweepPage({
      phase: "refunds",
      sweepStartedAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
    expect(await importRuns()).toEqual([]);
  });

  it("packs a wave of pending Emails into dense Runs and keeps one order's Emails together", async () => {
    const party = await member();
    // The newest and the oldest Email print the same order.
    const mails = await pendingMail(party, 15, (index) =>
      index === 1 || index === 15
        ? `Your order #SYN-PACK-7 update ${index}`
        : `Synthetic pending receipt ${index}`,
    );
    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    const runs = (await importRuns()).filter((row) => row.sources.length > 0);
    expect(runs.map((row) => row.sources.length).sort((a, b) => a - b)).toEqual(
      [7, 8],
    );
    const holder = runs.find((row) => row.sources.includes(mails[0]!.id));
    expect(holder?.sources).toContain(mails[14]!.id);
  });

  it("lets member-selected email_import reopen a completed Email from an ended discovery Run while still refusing live Runs", async () => {
    const party = await member();
    const [mail] = await pendingMail(party, 1, () => "Synthetic final receipt");
    expect((await importPendingEmails(ctx.db)).errors).toEqual([]);
    const [initialRun] = await importRuns();
    expect(initialRun).toBeDefined();

    const selectInput = {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      messageIds: [mail!.id],
      expectedChecksums: [
        { orderMailId: mail!.id, checksum: mail!.rawChecksum },
      ],
    };

    // While the automatic discovery Run is still live, member selection is refused.
    await expect(startMailImport(ctx.db, selectInput)).rejects.toMatchObject({
      reason: "MAIL_SOURCE_HELD_BY_RUN",
    });

    // Once the automatic discovery Run ends and the Email is marked completed,
    // an explicit member selection reopens it into a new foreground Run.
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.id, initialRun!.id));
    await getDb(ctx.db)
      .update(emailTable)
      .set({ status: "completed" })
      .where(eq(emailTable.orderMailId, mail!.id));

    const reopenedRuns = await startMailImport(ctx.db, selectInput);
    expect(reopenedRuns).toHaveLength(1);
    expect(reopenedRuns[0]!.runId).not.toBe(initialRun!.id);
    const [updatedEmail] = await getDb(ctx.db)
      .select({ runId: emailTable.runId, status: emailTable.status })
      .from(emailTable)
      .where(eq(emailTable.orderMailId, mail!.id));
    expect(updatedEmail).toEqual({
      runId: reopenedRuns[0]!.runId,
      status: "researching",
    });
  });

  it("keeps replay identity unchanged by selection, preserves holder selection, and leaves member selection unset", async () => {
    const party = await member();
    const [mail, memberMail] = await pendingMail(party, 2, (index) =>
      index === 1 ? "Synthetic replay receipt" : "Synthetic member receipt",
    );

    const first = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail!.mailboxId,
      automatic: true,
      selection: "new_mail",
      messageIds: [mail!.id],
    });
    expect(first).toHaveLength(1);
    expect(first[0]!.created).toBe(true);
    expect(mailResearchRunInput.parse(first[0]!.row.input).selection).toBe(
      "new_mail",
    );

    // Existing holder keeps its selection when another path tries to admit it.
    const held = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail!.mailboxId,
      automatic: true,
      selection: "backlog",
      messageIds: [mail!.id],
    });
    expect(held).toHaveLength(1);
    expect(held[0]!.created).toBe(false);
    expect(held[0]!.row.id).toBe(first[0]!.row.id);
    expect(mailResearchRunInput.parse(held[0]!.row.input).selection).toBe(
      "new_mail",
    );

    // Even when the source re-enters `start()` as fresh, `sourceSet` excludes
    // `selection`, so `clientKey` replays the exact same Run.
    await getDb(ctx.db)
      .update(emailTable)
      .set({ runId: null, status: "pending" })
      .where(eq(emailTable.orderMailId, mail!.id));
    const replayed = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: mail!.mailboxId,
      automatic: true,
      selection: "backlog",
      messageIds: [mail!.id],
    });
    expect(replayed).toHaveLength(1);
    expect(replayed[0]!.created).toBe(false);
    expect(replayed[0]!.row.id).toBe(first[0]!.row.id);
    expect(replayed[0]!.row.clientKey).toBe(first[0]!.row.clientKey);
    expect(mailResearchRunInput.parse(replayed[0]!.row.input).selection).toBe(
      "new_mail",
    );

    // Member-selected admission leaves `selection` unset even if supplied.
    const manual = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId: memberMail!.mailboxId,
      selection: "backlog",
      messageIds: [memberMail!.id],
      expectedChecksums: [
        { orderMailId: memberMail!.id, checksum: memberMail!.rawChecksum },
      ],
    });
    expect(manual).toHaveLength(1);
    expect(manual[0]!.created).toBe(true);
    expect(
      mailResearchRunInput.parse(manual[0]!.row.input).selection,
    ).toBeUndefined();
  });

  it("keeps mailEmailImportBucketSql in parity with importPendingEmails for mailbox gate, member-protected capability rechecks, standing purchaser proof, and purchase-evidence retries", async () => {
    const unlinkedStates = [
      emailLinkState.enum.none,
      emailLinkState.enum.suggested,
      emailLinkState.enum.dismissed,
      emailLinkState.enum.distinct,
    ] as const;
    const readBucket = async (
      targetEmailId: typeof emailTable.$inferSelect.id,
    ) => {
      const bucketContext = await loadMailImportBucketContext(
        ctx.db,
        unlinkedStates,
      );
      const [row] = await getDb(ctx.db)
        .select({
          bucket: sql<string>`${mailEmailImportBucketSql(bucketContext)}`,
        })
        .from(emailTable)
        .leftJoin(orderMail, readyOrderMailJoin)
        .leftJoin(run, eq(run.id, emailTable.runId))
        .where(eq(emailTable.id, targetEmailId));
      return row?.bucket ?? null;
    };
    const holderRunId = async (orderMailId: typeof orderMail.$inferSelect.id) =>
      (
        await getDb(ctx.db)
          .select({ runId: emailTable.runId })
          .from(emailTable)
          .where(eq(emailTable.orderMailId, orderMailId))
      )[0]?.runId ?? null;

    const party = await member();
    const mailboxId = "synthetic-parity-mailbox";
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-parity-msg-1",
      sender: "orders@parity-shop.example",
      subject: "Order SYN-PARITY-91 shipped",
      receivedAt: new Date("2026-09-01T18:00:00Z"),
      checksum: "a".repeat(64),
      content: {
        snippet: null,
        bodyText: "Order SYN-PARITY-91 shipped. Item details missing.",
        bodyHtml: null,
      },
    });
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Parity Shop",
      orderEmailSenders: ["orders@parity-shop.example"],
    });
    const otherSeller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Other Parity Shop",
      orderEmailSenders: ["orders@other-parity.example"],
    });
    const accountResult = await createRepoEntity(ctx, "vendorAccount", {
      vendorId: seller.output.id,
      ledgerPartyId: party.shortcode,
    });
    const otherAccountResult = await createRepoEntity(ctx, "vendorAccount", {
      vendorId: otherSeller.output.id,
      ledgerPartyId: party.shortcode,
    });
    const [acctRow] = await getDb(ctx.db)
      .select({ id: vendorAccount.id })
      .from(vendorAccount)
      .where(eq(vendorAccount.shortcode, accountResult.output.id));
    const [otherAcctRow] = await getDb(ctx.db)
      .select({ id: vendorAccount.id })
      .from(vendorAccount)
      .where(eq(vendorAccount.shortcode, otherAccountResult.output.id));
    if (!acctRow || !otherAcctRow) throw new Error("VendorAccounts missing");

    // 1. Mailbox disabled: bucket is notImportable and importPendingEmails admits nothing.
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: mailboxId,
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
    expect(await readBucket(mail.emailId)).toBe("notImportable");
    await importPendingEmails(ctx.db);
    expect(await holderRunId(mail.id)).toBeNull();

    // Enable mailbox: bucket becomes waiting and importPendingEmails admits it!
    await setMailImport(ctx.db, { mailboxId, enabled: true });
    expect(await readBucket(mail.emailId)).toBe("waiting");
    await importPendingEmails(ctx.db);
    const firstHolder = await holderRunId(mail.id);
    expect(firstHolder).not.toBeNull();

    // 2. Capability recheck protected by member review: bucket is triedNoOrder and importPendingEmails admits nothing.
    await settleMail(ctx.db, {
      mail,
      importRunId: firstHolder!,
      status: "unsettled",
      detail: "Synthetic missing detail",
      judgment: {
        kind: "unresolved",
        category: "missing_evidence",
        reason: "Synthetic missing detail",
      },
    });
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "needs_review",
        endedAt: new Date(Date.now() - 120_000),
        skillRevision: "purchase-import@0",
      })
      .where(eq(run.id, firstHolder!));
    // Before member review protection: capability recheck makes it waiting.
    expect(await readBucket(mail.emailId)).toBe("waiting");
    // Add member protecting intent: bucket drops to triedNoOrder and importPendingEmails does NOT readmit.
    const capPrediction = await recordEmailClassificationObservation(ctx.db, {
      emailId: mail.emailId,
      checksum: mail.rawChecksum,
      classification: "related",
      stage: "decision",
      reason: "Synthetic parity prediction",
      classificationVersion: "synthetic-v1",
    });
    await reviewEmailEvidence(ctx.db, kernelCtx(ctx), {
      kind: "email_relevance",
      id: capPrediction.id,
      checksum: capPrediction.checksum,
      operationId: crypto.randomUUID(),
      verdict: "wrong",
      intent: "history",
    });
    expect(await readBucket(mail.emailId)).toBe("triedNoOrder");
    await importPendingEmails(ctx.db);
    expect(await holderRunId(mail.id)).toBe(firstHolder);

    // 3. Purchaser question with no recorded purchaserGroup: standing account on OTHER vendor must NOT count as waiting,
    //    while enabling standing account on the proven vendor makes it waiting AND admitted by importPendingEmails.
    const memberEmailRow = (
      await getDb(ctx.db).execute<{
        email: string;
      }>(sql`SELECT email FROM "user" WHERE id = ${ctx.actor.userId}`)
    ).rows[0];
    const purchaserMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-purchaser-parity",
      sender: "orders@parity-shop.example",
      subject: "Synthetic purchaser question receipt",
      receivedAt: new Date("2026-09-02T18:00:00Z"),
      checksum: "b".repeat(64),
      content: {
        snippet: null,
        bodyText: "Receipt from Synthetic Parity Shop",
        bodyHtml: null,
        headers: {
          from: "orders@parity-shop.example",
          to: memberEmailRow?.email ?? "user@example.test",
        },
      },
    });
    const [purchaserHolder] = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId,
      messageIds: [purchaserMail.id],
      automatic: true,
      senderRecheck: {
        sender: "orders@parity-shop.example",
        vendorId: seller.output.id,
      },
    });
    await settleMail(ctx.db, {
      mail: purchaserMail,
      importRunId: purchaserHolder!.row.id,
      status: "unsettled",
      detail: "Who bought this order?",
      judgment: {
        kind: "unresolved",
        category: "identity_ambiguity",
        question: "purchaser",
        reason: "Who bought this order?",
      },
    });
    // Strip purchaserGroup from outcome to exercise the no-recorded-group recovery path.
    await getDb(ctx.db).execute(sql`
      UPDATE "RunOperation"
      SET result = result #- '{mailOutcome,purchaserGroup}',
          "completedAt" = now() - interval '10 minutes'
      WHERE "runId" = ${purchaserHolder!.row.id}::uuid
        AND kind = 'target_outcome'
        AND "targetEntityId" = ${purchaserMail.emailId}::uuid
    `);
    await getDb(ctx.db)
      .update(run)
      .set({ status: "needs_review", endedAt: new Date(Date.now() - 600_000) })
      .where(eq(run.id, purchaserHolder!.row.id));
    await getDb(ctx.db)
      .update(vendorAccount)
      .set({ standingMailPurchaser: true, updatedAt: new Date() })
      .where(eq(vendorAccount.id, otherAcctRow.id));
    expect(await readBucket(purchaserMail.emailId)).toBe("triedNoOrder");
    await importPendingEmails(ctx.db);
    expect(await holderRunId(purchaserMail.id)).toBe(purchaserHolder!.row.id);

    // Enabling standingMailPurchaser on the proven vendor AFTER the question flips it to waiting AND importPendingEmails admits it!
    await getDb(ctx.db)
      .update(vendorAccount)
      .set({ standingMailPurchaser: true, updatedAt: new Date() })
      .where(eq(vendorAccount.id, acctRow.id));
    expect(await readBucket(purchaserMail.emailId)).toBe("waiting");
    await importPendingEmails(ctx.db);
    const purchaserReopenedHolder = await holderRunId(purchaserMail.id);
    expect(purchaserReopenedHolder).not.toBeNull();
    expect(purchaserReopenedHolder).not.toBe(purchaserHolder!.row.id);
    // End the reopened purchaser run so it doesn't occupy a slot for step 4.
    await getDb(ctx.db)
      .update(run)
      .set({ status: "completed", endedAt: new Date() })
      .where(eq(run.id, purchaserReopenedHolder!));

    // 4. Purchase-evidence retry when newSenderMapping() is false (separate unprotected email):
    const retryMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-parity-pe-retry",
      sender: "orders@parity-shop.example",
      subject: "Order SYN-PARITY-92 shipped",
      receivedAt: new Date("2026-09-03T18:00:00Z"),
      checksum: "d".repeat(64),
      content: {
        snippet: null,
        bodyText: "Order SYN-PARITY-92 shipped. Item details missing.",
        bodyHtml: null,
      },
    });
    const [senderAttempted] = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId,
      messageIds: [retryMail.id],
      automatic: true,
      senderRecheck: {
        sender: "orders@parity-shop.example",
        vendorId: seller.output.id,
      },
    });
    await settleMail(ctx.db, {
      mail: retryMail,
      importRunId: senderAttempted!.row.id,
      status: "unsettled",
      detail: "Still missing order items",
      judgment: {
        kind: "unresolved",
        category: "missing_evidence",
        reason: "Synthetic missing detail",
      },
    });
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "needs_review",
        endedAt: new Date(Date.now() - 60_000),
      })
      .where(eq(run.id, senderAttempted!.row.id));
    await getDb(ctx.db).execute(sql`
      UPDATE "RunOperation"
      SET "completedAt" = now() - interval '2 minutes'
      WHERE "runId" = ${senderAttempted!.row.id}::uuid
        AND kind = 'target_outcome'
        AND "targetEntityId" = ${retryMail.emailId}::uuid
    `);
    // Before accepted order arrives: sender mapping was already tried -> triedNoOrder, and importPendingEmails admits nothing.
    expect(await readBucket(retryMail.emailId)).toBe("triedNoOrder");
    await importPendingEmails(ctx.db);
    expect(await holderRunId(retryMail.id)).toBe(senderAttempted!.row.id);

    // Accepted purchase arrives for SYN-PARITY-92 -> bucket flips to waiting AND importPendingEmails readmits it!
    const good = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Parity Mug" }),
      ctx.actor,
    );
    const capture = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: acctRow.id,
      trigger: "manual",
    });
    const prepared = await preparePurchaseImport(
      ctx.db,
      {
        _runExecution: {
          runId: capture.id,
          operationId: "prepare:syn-parity-92",
        },
        orders: [
          {
            stableOrderId: "syn-parity-92",
            itemOperationId: "item:syn-parity-92",
            vendorId: seller.output.id,
            source: {
              kind: "vendor_export",
              externalKey: "syn-parity:92:v1",
              checksum: "c".repeat(64),
            },
            evidenceChecksum: "c".repeat(64),
            extractionRevision: "syn-parity@1",
            extraction: {
              status: "ready",
              candidate: {
                orderId: "SYN-PARITY-92",
                orderedAt: "2026-09-01",
                merchant: "Synthetic Parity Shop",
                currency: "USD",
                printedGrandTotal: 15,
                lines: [
                  {
                    title: "Synthetic Parity Mug",
                    amount: 15,
                    quantity: 1,
                    lineKind: "principal",
                  },
                ],
                payments: [],
              },
            },
            lineIds: ["syn-parity-line"],
            primaryDocumentImageId: null,
            screenshotImageId: null,
          },
        ],
      },
      ctx.actor,
    );
    await commitPurchaseImport(
      ctx.db,
      {
        _runExecution: {
          runId: capture.id,
          operationId: "commit:syn-parity-92",
        },
        prepareOperationId: prepared.operationId,
        defaultTrade: "other",
        resolutions: [
          {
            stableOrderId: "syn-parity-92",
            stableLineId: "syn-parity-line",
            resolution: { kind: "existing", productId: good.id },
          },
        ],
      },
      ctx.actor,
    );
    expect(await readBucket(retryMail.emailId)).toBe("waiting");
    await importPendingEmails(ctx.db);
    const retryHolder = await holderRunId(retryMail.id);
    expect(retryHolder).not.toBeNull();
    expect(retryHolder).not.toBe(senderAttempted!.row.id);

    // Once that purchase-evidence retry ends unsettled, bucket returns to triedNoOrder and importPendingEmails stops readmitting.
    await settleMail(ctx.db, {
      mail: retryMail,
      importRunId: retryHolder!,
      status: "unsettled",
      detail: "Retry still unresolved",
      judgment: {
        kind: "unresolved",
        category: "missing_evidence",
        reason: "Synthetic missing detail",
      },
    });
    await getDb(ctx.db)
      .update(run)
      .set({ status: "needs_review", endedAt: new Date() })
      .where(eq(run.id, retryHolder!));
    expect(await readBucket(retryMail.emailId)).toBe("triedNoOrder");
    await importPendingEmails(ctx.db);
    expect(await holderRunId(retryMail.id)).toBe(retryHolder);
  });

  it("omits unreadable stored originals from standing-purchaser waits without crashing bucket loads", async () => {
    const unlinkedStates = [
      emailLinkState.enum.none,
      emailLinkState.enum.suggested,
      emailLinkState.enum.dismissed,
      emailLinkState.enum.distinct,
    ] as const;
    const readBuckets = async (
      targetIds: readonly (typeof emailTable.$inferSelect.id)[],
    ) => {
      const bucketContext = await loadMailImportBucketContext(
        ctx.db,
        unlinkedStates,
      );
      const rows = await getDb(ctx.db)
        .select({
          id: emailTable.id,
          bucket: sql<string>`${mailEmailImportBucketSql(bucketContext)}`,
        })
        .from(emailTable)
        .leftJoin(orderMail, readyOrderMailJoin)
        .leftJoin(run, eq(run.id, emailTable.runId))
        .where(inArray(emailTable.id, [...targetIds]));
      return new Map(rows.map((row) => [row.id, row.bucket]));
    };

    const party = await member();
    const mailboxId = "synthetic-unreadable-mailbox";
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: mailboxId,
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
    await setMailImport(ctx.db, { mailboxId, enabled: true });
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Unreadable Shop",
      orderEmailSenders: ["orders@unreadable-shop.example"],
    });
    const acctRes = await createRepoEntity(ctx, "vendorAccount", {
      vendorId: seller.output.id,
      ledgerPartyId: party.shortcode,
    });
    const [acctRow] = await getDb(ctx.db)
      .select({ id: vendorAccount.id })
      .from(vendorAccount)
      .where(eq(vendorAccount.shortcode, acctRes.output.id));
    if (!acctRow) throw new Error("VendorAccount missing");

    const memberEmailRow = (
      await getDb(ctx.db).execute<{ email: string }>(
        sql`SELECT email FROM "user" WHERE id = ${ctx.actor.userId}`,
      )
    ).rows[0];
    const secretMarker = "PRIVATE-SUBJECT-MARKER-DO-NOT-LOG";
    const missingMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-unreadable-missing",
      sender: "orders@unreadable-shop.example",
      subject: `Receipt ${secretMarker}`,
      receivedAt: new Date("2026-09-04T18:00:00Z"),
      checksum: "1".repeat(64),
      content: {
        snippet: null,
        bodyText: `Receipt body ${secretMarker}`,
        bodyHtml: null,
        headers: {
          from: "orders@unreadable-shop.example",
          to: memberEmailRow?.email ?? "user@example.test",
        },
      },
    });
    const corruptMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-unreadable-corrupt",
      sender: "orders@unreadable-shop.example",
      subject: `Corrupt ${secretMarker}`,
      receivedAt: new Date("2026-09-04T18:30:00Z"),
      checksum: "3".repeat(64),
      content: {
        snippet: null,
        bodyText: `Corrupt body ${secretMarker}`,
        bodyHtml: null,
        headers: {
          from: "orders@unreadable-shop.example",
          to: memberEmailRow?.email ?? "user@example.test",
        },
      },
    });
    const healthyMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-unreadable-healthy",
      sender: "orders@unreadable-shop.example",
      subject: "Healthy standing purchaser receipt",
      receivedAt: new Date("2026-09-04T19:00:00Z"),
      checksum: "2".repeat(64),
      content: {
        snippet: null,
        bodyText: "Receipt from Synthetic Unreadable Shop",
        bodyHtml: null,
        headers: {
          from: "orders@unreadable-shop.example",
          to: memberEmailRow?.email ?? "user@example.test",
        },
      },
    });

    const [holder] = await admitMailImport(ctx.db, {
      ledgerPartyId: party.id,
      userId: ctx.actor.userId,
      mailboxId,
      messageIds: [missingMail.id, corruptMail.id, healthyMail.id],
      automatic: true,
      senderRecheck: {
        sender: "orders@unreadable-shop.example",
        vendorId: seller.output.id,
      },
    });
    for (const target of [missingMail, corruptMail, healthyMail]) {
      await settleMail(ctx.db, {
        mail: target,
        importRunId: holder!.row.id,
        status: "unsettled",
        detail: "Who bought this order?",
        judgment: {
          kind: "unresolved",
          category: "identity_ambiguity",
          question: "purchaser",
          reason: "Who bought this order?",
        },
      });
    }
    await getDb(ctx.db).execute(sql`
      UPDATE "RunOperation"
      SET "completedAt" = now() - interval '10 minutes'
      WHERE "runId" = ${holder!.row.id}::uuid
        AND kind = 'target_outcome'
    `);
    await getDb(ctx.db)
      .update(run)
      .set({ status: "needs_review", endedAt: new Date(Date.now() - 600_000) })
      .where(eq(run.id, holder!.row.id));

    // Point missingMail at a nonexistent blob and overwrite corruptMail's blob with invalid bytes.
    await getDb(ctx.db)
      .update(orderMail)
      .set({ contentObjectKey: `missing/${missingMail.id}` })
      .where(eq(orderMail.id, missingMail.id));
    await productionBlobStorage.put(
      corruptMail.contentObjectKey!,
      new TextEncoder().encode("{not valid json"),
      "application/json",
    );

    // Enable standingMailPurchaser AFTER the purchaser questions.
    await getDb(ctx.db)
      .update(vendorAccount)
      .set({ standingMailPurchaser: true, updatedAt: new Date() })
      .where(eq(vendorAccount.id, acctRow.id));

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const buckets = await readBuckets([
        missingMail.emailId,
        corruptMail.emailId,
        healthyMail.emailId,
      ]);
      expect(buckets.get(missingMail.emailId)).toBe("triedNoOrder");
      expect(buckets.get(corruptMail.emailId)).toBe("triedNoOrder");
      expect(buckets.get(healthyMail.emailId)).toBe("waiting");
      expect(warnSpy).toHaveBeenCalledTimes(2);
      const logged = JSON.stringify(warnSpy.mock.calls);
      expect(logged).not.toContain(secretMarker);
      expect(logged).not.toContain("orders@unreadable-shop.example");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it.each(["attempted", "new"] as const)(
    "excludes purchase-evidence waits overridden to another member and matches importPendingEmails (%s sender mapping)",
    async (mapping) => {
      const unlinkedStates = [
        emailLinkState.enum.none,
        emailLinkState.enum.suggested,
        emailLinkState.enum.dismissed,
        emailLinkState.enum.distinct,
      ] as const;
      const readBucket = async (
        targetEmailId: typeof emailTable.$inferSelect.id,
      ) => {
        const bucketContext = await loadMailImportBucketContext(
          ctx.db,
          unlinkedStates,
        );
        const [row] = await getDb(ctx.db)
          .select({
            bucket: sql<string>`${mailEmailImportBucketSql(bucketContext)}`,
          })
          .from(emailTable)
          .leftJoin(orderMail, readyOrderMailJoin)
          .leftJoin(run, eq(run.id, emailTable.runId))
          .where(eq(emailTable.id, targetEmailId));
        return row?.bucket ?? null;
      };

      const holderRunId = async (
        orderMailId: typeof orderMail.$inferSelect.id,
      ) =>
        (
          await getDb(ctx.db)
            .select({ runId: emailTable.runId })
            .from(emailTable)
            .where(eq(emailTable.orderMailId, orderMailId))
        )[0]?.runId ?? null;

      const party = await member();
      const otherMember = await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic Other Household Member",
        kind: "member",
      });
      const mailboxId = "synthetic-override-mailbox";
      await getDb(ctx.db).insert(account).values({
        id: crypto.randomUUID(),
        accountId: mailboxId,
        providerId: "google",
        userId: ctx.actor.userId,
        updatedAt: new Date(),
      });
      await setMailImport(ctx.db, { mailboxId, enabled: true });
      const seller = await createRepoEntity(ctx, "vendor", {
        name: "Synthetic Override Shop",
        orderEmailSenders:
          mapping === "attempted" ? ["orders@override-shop.example"] : [],
      });
      const acctRes = await createRepoEntity(ctx, "vendorAccount", {
        vendorId: seller.output.id,
        ledgerPartyId: party.shortcode,
      });
      const [acctRow] = await getDb(ctx.db)
        .select({ id: vendorAccount.id })
        .from(vendorAccount)
        .where(eq(vendorAccount.shortcode, acctRes.output.id));
      if (!acctRow) throw new Error("VendorAccount missing");

      const retryMail = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "synthetic-override-pe-mail",
        sender: "orders@override-shop.example",
        subject: "Order SYN-OVR-101 shipped",
        receivedAt: new Date("2026-09-05T18:00:00Z"),
        checksum: "3".repeat(64),
        content: {
          snippet: null,
          bodyText: "Order SYN-OVR-101 shipped. Item details missing.",
          bodyHtml: null,
        },
      });
      const [senderAttempted] = await admitMailImport(ctx.db, {
        ledgerPartyId: party.id,
        userId: ctx.actor.userId,
        mailboxId,
        messageIds: [retryMail.id],
        automatic: true,
        ...(mapping === "attempted"
          ? {
              senderRecheck: {
                sender: "orders@override-shop.example",
                vendorId: seller.output.id,
              },
            }
          : {}),
      });
      await settleMail(ctx.db, {
        mail: retryMail,
        importRunId: senderAttempted!.row.id,
        status: "unsettled",
        detail: "Still missing order items",
        judgment: {
          kind: "unresolved",
          category: "missing_evidence",
          reason: "Synthetic missing detail",
        },
      });
      await getDb(ctx.db)
        .update(run)
        .set({
          status: "needs_review",
          endedAt: new Date(Date.now() - 60_000),
        })
        .where(eq(run.id, senderAttempted!.row.id));
      await getDb(ctx.db).execute(sql`
      UPDATE "RunOperation"
      SET "completedAt" = now() - interval '2 minutes'
      WHERE "runId" = ${senderAttempted!.row.id}::uuid
        AND kind = 'target_outcome'
        AND "targetEntityId" = ${retryMail.emailId}::uuid
    `);

      const good = await createProductIdentityFixture(
        ctx.db,
        makeProductInput({ name: "Synthetic Override Bowl" }),
        ctx.actor,
      );
      const capture = await startImportRunFixture(ctx.db, {
        ledgerPartyId: party.id,
        vendorAccountId: acctRow.id,
        trigger: "manual",
      });
      const prepared = await preparePurchaseImport(
        ctx.db,
        {
          _runExecution: {
            runId: capture.id,
            operationId: "prepare:syn-ovr-101",
          },
          orders: [
            {
              stableOrderId: "syn-ovr-101",
              itemOperationId: "item:syn-ovr-101",
              vendorId: seller.output.id,
              source: {
                kind: "vendor_export",
                externalKey: "syn-ovr:101:v1",
                checksum: "4".repeat(64),
              },
              evidenceChecksum: "4".repeat(64),
              extractionRevision: "syn-ovr@1",
              extraction: {
                status: "ready",
                candidate: {
                  orderId: "SYN-OVR-101",
                  orderedAt: "2026-09-04",
                  merchant: "Synthetic Override Shop",
                  currency: "USD",
                  printedGrandTotal: 25,
                  lines: [
                    {
                      title: "Synthetic Override Bowl",
                      amount: 25,
                      quantity: 1,
                      lineKind: "principal",
                    },
                  ],
                  payments: [],
                },
              },
              lineIds: ["syn-ovr-line"],
              primaryDocumentImageId: null,
              screenshotImageId: null,
            },
          ],
        },
        ctx.actor,
      );
      await commitPurchaseImport(
        ctx.db,
        {
          _runExecution: {
            runId: capture.id,
            operationId: "commit:syn-ovr-101",
          },
          prepareOperationId: prepared.operationId,
          defaultTrade: "other",
          resolutions: [
            {
              stableOrderId: "syn-ovr-101",
              stableLineId: "syn-ovr-line",
              resolution: { kind: "existing", productId: good.id },
            },
          ],
        },
        ctx.actor,
      );

      // Override the Purchase's purchaser to another household member.
      await getDb(ctx.db)
        .update(purchase)
        .set({ purchaserOverrideId: otherMember.id })
        .where(eq(purchase.orderId, "SYN-OVR-101"));

      // Outside the priority window, a purchase match replaces the sender retry.
      const setVendorUpdatedAt = (updatedAt: Date) =>
        getDb(ctx.db)
          .update(vendor)
          .set({
            orderEmailSenders: ["orders@override-shop.example"],
            updatedAt,
          })
          .where(eq(vendor.shortcode, seller.output.id));
      await setVendorUpdatedAt(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000));

      // Neither bucket nor importPendingEmails may count/admit another member's overridden order.
      expect(await readBucket(retryMail.emailId)).toBe("triedNoOrder");
      await importPendingEmails(ctx.db);
      expect(await holderRunId(retryMail.id)).toBe(senderAttempted!.row.id);

      // Inside the window the front-of-queue pass retries a new mapping alone.
      await setVendorUpdatedAt(new Date());
      expect(await readBucket(retryMail.emailId)).toBe(
        mapping === "new" ? "waiting" : "triedNoOrder",
      );
      await setVendorUpdatedAt(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000));

      // Overriding back to the email's own member restores Waiting and admission.
      await getDb(ctx.db)
        .update(purchase)
        .set({ purchaserOverrideId: party.id })
        .where(eq(purchase.orderId, "SYN-OVR-101"));
      expect(await readBucket(retryMail.emailId)).toBe("waiting");
      await importPendingEmails(ctx.db);
      const reopened = await holderRunId(retryMail.id);
      expect(reopened).not.toBeNull();
      expect(reopened).not.toBe(senderAttempted!.row.id);
    },
  );

  it("counts an unheld unsettled email with a file_import purchaser question, exhausted attempts, and a new answer as Waiting and admits it", async () => {
    const unlinkedStates = [
      emailLinkState.enum.none,
      emailLinkState.enum.suggested,
      emailLinkState.enum.dismissed,
      emailLinkState.enum.distinct,
    ] as const;
    const readBucket = async (
      targetEmailId: typeof emailTable.$inferSelect.id,
    ) => {
      const bucketContext = await loadMailImportBucketContext(
        ctx.db,
        unlinkedStates,
      );
      const [row] = await getDb(ctx.db)
        .select({
          bucket: sql<string>`${mailEmailImportBucketSql(bucketContext)}`,
        })
        .from(emailTable)
        .leftJoin(orderMail, readyOrderMailJoin)
        .leftJoin(run, eq(run.id, emailTable.runId))
        .where(eq(emailTable.id, targetEmailId));
      return row?.bucket ?? null;
    };

    const holderRunId = async (orderMailId: typeof orderMail.$inferSelect.id) =>
      (
        await getDb(ctx.db)
          .select({ runId: emailTable.runId })
          .from(emailTable)
          .where(eq(emailTable.orderMailId, orderMailId))
      )[0]?.runId ?? null;

    const party = await member();
    const mailboxId = "synthetic-exhausted-purchaser-mailbox";
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: mailboxId,
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
    await setMailImport(ctx.db, { mailboxId, enabled: true });
    const seller = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic Exhausted Shop",
      orderEmailSenders: ["orders@exhausted-shop.example"],
    });
    const acctRes = await createRepoEntity(ctx, "vendorAccount", {
      vendorId: seller.output.id,
      ledgerPartyId: party.shortcode,
    });
    const [acctRow] = await getDb(ctx.db)
      .select({ id: vendorAccount.id })
      .from(vendorAccount)
      .where(eq(vendorAccount.shortcode, acctRes.output.id));
    if (!acctRow) throw new Error("VendorAccount missing");

    const exhaustedMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-exhausted-purchaser-msg",
      sender: "orders@exhausted-shop.example",
      subject: "Synthetic Exhausted Purchaser Receipt",
      receivedAt: new Date("2026-09-06T18:00:00Z"),
      checksum: "5".repeat(64),
      content: {
        snippet: null,
        bodyText: "Receipt from Synthetic Exhausted Shop",
        bodyHtml: null,
      },
    });

    // End a file_import Run that records a purchaser question on the unheld unsettled email,
    // with ordinary importAttempts already exhausted.
    const fileImportRun = await startImportRunFixture(ctx.db, {
      ledgerPartyId: party.id,
      vendorAccountId: acctRow.id,
      trigger: "manual",
    });
    await settleMail(ctx.db, {
      mail: exhaustedMail,
      importRunId: null,
      receiptRunId: fileImportRun.id,
      status: "unsettled",
      detail: "Who bought this order?",
      judgment: {
        kind: "unresolved",
        category: "identity_ambiguity",
        question: "purchaser",
        reason: "Who bought this order?",
      },
    });
    await getDb(ctx.db).execute(sql`
      UPDATE "RunOperation"
      SET "completedAt" = now() - interval '10 minutes'
      WHERE "runId" = ${fileImportRun.id}::uuid
        AND kind = 'target_outcome'
        AND "targetEntityId" = ${exhaustedMail.emailId}::uuid
    `);
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "completed",
        endedAt: new Date(Date.now() - 600_000),
      })
      .where(eq(run.id, fileImportRun.id));
    await getDb(ctx.db)
      .update(emailTable)
      .set({
        runId: null,
        status: "unsettled",
        importAttempts: {
          revision: exhaustedMail.rawChecksum,
          count: MAIL_IMPORT_ATTEMPTS_PER_REVISION,
        },
      })
      .where(eq(emailTable.id, exhaustedMail.emailId));

    // Before a purchaser answer: not waiting, and importPendingEmails admits nothing.
    expect(await readBucket(exhaustedMail.emailId)).toBe("triedNoOrder");
    await importPendingEmails(ctx.db);
    expect(await holderRunId(exhaustedMail.id)).toBeNull();

    // Member posts a new purchaser answer: bucket flips to waiting AND importPendingEmails admits it!
    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "assignment",
        kind: "set",
        subject: `email:${exhaustedMail.emailId}`,
        slot: "purchaser",
        field: "purchaser",
        value: {
          partyId: party.id,
          checksum: exhaustedMail.rawChecksum,
        },
        actorKind: "member",
        actorId: ctx.actor.userId,
        at: new Date(),
      });

    expect(await readBucket(exhaustedMail.emailId)).toBe("waiting");
    await importPendingEmails(ctx.db);
    const admittedRunId = await holderRunId(exhaustedMail.id);
    expect(admittedRunId).not.toBeNull();
    const [admittedRun] = await getDb(ctx.db)
      .select({ purpose: run.purpose })
      .from(run)
      .where(eq(run.id, admittedRunId!));
    expect(admittedRun?.purpose).toBe("mail_import");
  });

  it("holds back automatic mail_import admission during backoff after a dispatch_failed Run", async () => {
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Dispatch backoff member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const mailboxId = "synthetic-dispatch-backoff";
    await getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId: mailboxId,
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });
    await setMailImport(ctx.db, { mailboxId, enabled: true });
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-dispatch-backoff-msg",
      sender: "receipts@shop.example",
      subject: "Your receipt",
      receivedAt: new Date("2026-09-01T18:00:00Z"),
      checksum: "b".repeat(64),
    });
    const failedRunId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "mail_import",
      trigger: "scheduled",
      ledgerPartyId: party.id,
      status: "dispatch_failed",
    });
    await getDb(ctx.db)
      .update(run)
      .set({
        status: "dispatch_failed",
        failureCode: null,
        endedAt: new Date(),
      })
      .where(eq(run.id, failedRunId));

    const duringBackoff = await importPendingEmails(ctx.db);
    expect(duringBackoff.errors).toEqual([]);
    const [heldRow] = await getDb(ctx.db)
      .select({ runId: emailTable.runId })
      .from(emailTable)
      .where(eq(emailTable.orderMailId, mail.id));
    expect(heldRow?.runId).toBeNull();

    // Once the backoff window elapses, the same pending Email is admitted.
    await getDb(ctx.db)
      .update(run)
      .set({ endedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) })
      .where(eq(run.id, failedRunId));
    const afterBackoff = await importPendingEmails(ctx.db);
    expect(afterBackoff.errors).toEqual([]);
    const [admittedRow] = await getDb(ctx.db)
      .select({ runId: emailTable.runId })
      .from(emailTable)
      .where(eq(emailTable.orderMailId, mail.id));
    expect(admittedRow?.runId).not.toBeNull();
  });
});
