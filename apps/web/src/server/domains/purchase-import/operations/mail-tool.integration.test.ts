import { emailPurchaseDecisionInput } from "@cubby/schemas/email-actions";
/**
 * Failures: search reaches a mailbox the member never connected, follows a
 * page into another mailbox, pages without Spam/Trash exclusion, or advances
 * mailbox coverage (also after an upstream 429); revoked Gmail authorization
 * surfaces as a crash instead of a reconnect result; `purchase_import_read.mail_read` returns
 * another message's attachment, loses the original once storage moves to its
 * Image, serves changed bytes, or truncates an oversized original; an
 * unrelated disposition deletes an original a Purchase still depends on, a
 * disposal lost after the disposition commits is never retried, or a replay
 * fails once the original is gone, or confirming an already-disposed automated
 * negative loses the member resolution and leaves it awaiting review; a cancelled, retired or deleted Mail import
 * Run still reads, resolves, or spends on search; linking a shipping-label Email
 * promotes printable labels to Purchase documents or discards its cost evidence.
 */
import {
  parseShortcodeFor,
  type PurchaseId,
  type VendorId,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  MAIL_ATTACHMENT_MAX_BYTES,
  MAIL_READ_RESPONSE_MAX_BYTES,
  mailResolveInput,
} from "@cubby/schemas/mailbox-research";
import { importWriterInput } from "@cubby/schemas/purchase-import";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import { shipmentEvidence } from "@cubby/schemas/shipment-evidence";
import { moneyToMinor } from "@cubby/shared";
import { sha256Hex } from "@cubby/shared/sha256";
import { fromAny, fromPartial } from "@total-typescript/shoehorn";
import { and, eq, inArray } from "drizzle-orm";
import { seedEmailLinkDecision } from "tooling/shared-suggestion-fixtures";
import { withTestDb } from "tooling/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DecisionPort } from "~/server/ai/decision-model";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { wrapAiGatewayError } from "~/server/ai/gateway-error";
import * as s3 from "~/server/clients/s3";
import { account } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import {
  emailClassificationObservation,
  importSourceClaim,
  sourceOrderObservation,
  mailboxCursor,
  email as emailTable,
  orderMail,
  purchase,
  orderMailAttachment,
  orderMailEvent,
  run,
  entityIdentity,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  entityAttachment,
  shipment,
  shipmentObservation,
  expense,
  inventoryEntry,
  runOperation,
} from "~/server/db/schema";
import { emailReviewsRead as emailReview } from "~/server/domains/email/repo/email-decision-sql";
import { publishEmailLinkDecision } from "~/server/domains/email/repo/email-link-write";
import { updateEmailStateWhere } from "~/server/domains/email/repo/email-state-mutations";
import { emailWorkSources } from "~/server/domains/email/repo/work-sources";
import { seedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import {
  createPurchaseEventRecord,
  insertPurchaseEventRows,
  updatePurchaseEventWhere,
} from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import {
  readRetainedMail,
  type RetainedMail,
  retainedMailJoin,
} from "~/server/domains/mail/repo/retained-mail";
import { acceptedOrders } from "~/server/domains/purchase-import/repo/accepted-order-read";
import {
  decideEmailPurchase,
  purchaseLinkQuestionActions,
} from "~/server/domains/purchase-import/repo/email-purchase-decision";
import {
  appendOrderEvidence,
  orderEventKey,
} from "~/server/domains/purchase-import/repo/order-evidence";
import {
  assertMemberDistinctForImport,
  mailOutcomeHistory,
} from "~/server/domains/purchase-import/repo/purchase-link-choice";
import { readSenderAttributions } from "~/server/domains/purchase-import/repo/sender-attribution-read";
import { settleOrderEvidence } from "~/server/domains/purchase-import/repo/settle-order-evidence";
import { deletePurchases } from "~/server/domains/purchase/repo/purchase";
import {
  completeMemberSessionAssignment,
  readMemberSession,
  startMemberSession,
} from "~/server/domains/run/repo/member-session";
import { readRecordWorkQueue } from "~/server/domains/work/service/work-queue-read";
import { decide, recordSubject } from "~/server/kernel/api";
import { HouseholdWriteBusyError } from "~/server/kernel/gate";
import { activeEmailPurchaseDecision as orderMailCandidateDecision } from "~/server/testing/email-link.fixtures";
import { readMemberWorkRecordsFixture as readMemberWorkRecordsWith } from "~/server/testing/work-queue.fixtures";
import { readWorkQueueFixtureWith as readWorkQueueWith } from "~/server/testing/work-queue.fixtures";

import { loadMailAttachmentOriginal } from "../repo/gmail/attachment-original";
import type { OrderMailAttachmentStorage } from "../repo/gmail/attachment-storage";
import { disposeUnrelatedOriginals } from "../repo/gmail/persistence";
import * as gmail from "../repo/gmail/provider";
import { GmailAuthorizationError } from "../repo/gmail/tokens";
import { GmailApiError, type GmailProvider } from "../repo/gmail/types";
import * as ingestModule from "../service/gmail/ingest";
import * as routing from "../service/gmail/triage-model";
import { readMail, resolveMail, searchMail, settleMail } from "./mail-tool";
import {
  mailSource,
  memberImport,
  memberImportWorld,
  retainedMailFixture,
} from "./order-import.fixtures";

const mailboxId = "synthetic-mailbox";
const receiptBytes = new TextEncoder().encode(
  "%PDF-1.4\nSynthetic kettle: XL copper variant\n%%EOF\n",
);

describe("public mail tool", () => {
  const ctx = withTestDb();
  afterEach(() => vi.restoreAllMocks());

  const acceptSource = async (input: {
    mail: RetainedMail;
    purchaseId: PurchaseId;
    vendorId: VendorId;
    runId: RunId;
    sourceClaimId: string;
    orderKey: string;
  }) => {
    const observations = await appendOrderEvidence(ctx.db, [
      {
        emailId: input.mail.emailId,
        retainedSubject: {
          sourceClaimId: input.sourceClaimId,
          purchaseId: input.purchaseId,
        },
        orderKey: input.orderKey,
        input: importWriterInput.parse({
          ledgerPartyId: input.mail.ledgerPartyId,
          vendorId: input.vendorId,
          runId: input.runId,
          vendorAccountId: null,
          source: mailSource(input.mail),
          extraction: {
            status: "ready",
            candidate: {
              orderId: null,
              orderedAt: null,
              merchant: "Synthetic accepted mail source",
              currency: "USD",
              printedGrandTotal: null,
              lines: [],
              payments: [],
            },
          },
          primaryDocumentImageId: null,
          screenshotImageId: null,
        }),
      },
    ]);
    await decide(
      ctx.db,
      ctx.actor,
      observations.map((observation) => ({
        channel: "assignment",
        kind: "set",
        subject: orderEventKey(observation),
        field: "purchaseId",
        value: input.purchaseId,
        scopes: [{ kind: "purchaseEvent", key: orderEventKey(observation) }],
      })),
    );
    await settleOrderEvidence(ctx.db, observations);
    const observation = observations[0];
    if (!observation) throw new Error("Synthetic accepted source missing");
    return observation;
  };

  const member = () =>
    insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic mail member",
      kind: "member",
      userId: ctx.actor.userId,
    });

  const connect = (accountId: string) =>
    getDb(ctx.db).insert(account).values({
      id: crypto.randomUUID(),
      accountId,
      providerId: "google",
      userId: ctx.actor.userId,
      updatedAt: new Date(),
    });

  it("records split-package evidence atomically with Email association without money or inventory", async () => {
    const party = await member();
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Package Shop",
    });
    const target = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      orderId: "SYN-SPLIT-101",
    });
    const original = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "split-package-notice",
      checksum: "d".repeat(64),
      bodyText: "Order SYN-SPLIT-101: parcel A delivered; parcel B in transit.",
    });
    const packet = (number: string, kind: "delivered" | "in_transit") =>
      shipmentEvidence.parse({
        shipmentId: null,
        sourceShipmentKey: number,
        distinctPackageEvidence: null,
        carrierId: null,
        carrierName: "Synthetic Lifecycle Carrier",
        trackingNumber: number,
        extraTrackingNumbers: [],
        purpose: "incoming",
        observations: [
          {
            sourceEventKey: null,
            kind,
            timeBasis: "stated_event",
            time: { kind: "date", value: "2026-10-20" },
            rawStatus: kind,
            location: null,
            carrierId: null,
            carrierName: "Synthetic Lifecycle Carrier",
            trackingNumber: number,
          },
        ],
      });
    const input = mailResolveInput.parse({
      mailboxId,
      messageId: original.messageId,
      checksum: original.rawChecksum,
      disposition: {
        kind: "linked",
        event: "shipped",
        purchaseIds: [target.shortcode],
        shipments: [
          {
            purchaseId: target.shortcode,
            shipments: [
              packet("SYN-PARCEL-A", "delivered"),
              packet("SYN-PARCEL-B", "in_transit"),
            ],
          },
        ],
      },
    });
    const expensesBefore = await getDb(ctx.db).select().from(expense);
    const inventoryBefore = await getDb(ctx.db).select().from(inventoryEntry);
    await expect(
      resolveMail(ctx.db, { ...input, checksum: "f".repeat(64) }, ctx.actor),
    ).rejects.toThrow("changed");
    expect(await getDb(ctx.db).select().from(shipment)).toEqual([]);
    await resolveMail(ctx.db, input, ctx.actor);
    await resolveMail(ctx.db, input, ctx.actor);
    const packages = await getDb(ctx.db).select().from(shipment);
    expect(packages).toHaveLength(2);
    expect(packages.every((row) => row.purchaseId === target.id)).toBe(true);
    const events = await getDb(ctx.db).select().from(shipmentObservation);
    expect(events).toHaveLength(2);
    expect(events.map((row) => row.event.kind).sort()).toEqual([
      "delivered",
      "in_transit",
    ]);
    expect(await getDb(ctx.db).select().from(expense)).toEqual(expensesBefore);
    expect(await getDb(ctx.db).select().from(inventoryEntry)).toEqual(
      inventoryBefore,
    );

    const later = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "later-package-notice",
      checksum: "e".repeat(64),
      bodyText: "Order SYN-SPLIT-101: parcel B delivered.",
    });
    const enrichment = mailResolveInput.parse({
      ...input,
      messageId: later.messageId,
      checksum: later.rawChecksum,
      disposition: {
        kind: "linked",
        event: "delivered",
        purchaseIds: [target.shortcode],
        shipments: [
          {
            purchaseId: target.shortcode,
            shipments: [packet("SYN-PARCEL-B", "delivered")],
          },
        ],
      },
    });
    await resolveMail(ctx.db, enrichment, ctx.actor);
    await resolveMail(ctx.db, enrichment, ctx.actor);
    const enriched = await getDb(ctx.db).select().from(shipment);
    expect(enriched.map((row) => row.id).sort()).toEqual(
      packages.map((row) => row.id).sort(),
    );
    expect(await getDb(ctx.db).select().from(shipmentObservation)).toHaveLength(
      3,
    );
    expect(await getDb(ctx.db).select().from(expense)).toEqual(expensesBefore);
    expect(await getDb(ctx.db).select().from(inventoryEntry)).toEqual(
      inventoryBefore,
    );

    const invalid = mailResolveInput.parse({
      ...input,
      disposition: {
        kind: "linked",
        event: "shipped",
        purchaseIds: [target.shortcode],
        shipments: [
          {
            purchaseId: target.shortcode,
            shipments: [
              {
                ...packet("SYN-ROLLBACK", "in_transit"),
                shipmentId: "SHIP-ABCDE",
              },
            ],
          },
        ],
      },
    });
    await expect(resolveMail(ctx.db, invalid, ctx.actor)).rejects.toThrow(
      /Shipment|shipment/,
    );
    expect(await getDb(ctx.db).select().from(shipmentObservation)).toHaveLength(
      3,
    );
  });

  it("records a member resolution after an automated unrelated original was disposed", async () => {
    const party = await member();
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "disposed-newsletter",
      checksum: "e".repeat(64),
    });
    await updateEmailStateWhere(
      ctx.db,
      {
        classification: "unrelated",
        classificationStage: "decision",
        classificationReason: "Newsletter",
        status: "completed",
        orderMailId: null,
        contentClearedAt: new Date(),
      },
      eq(emailTable.messageId, mail.messageId),
    );
    const input = {
      mailboxId,
      messageId: mail.messageId,
      checksum: mail.rawChecksum,
      disposition: {
        kind: "unrelated",
        reason: "Reviewed the original: editorial newsletter only",
      },
    } satisfies Parameters<typeof resolveMail>[1];
    const admitted = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "different-admitted-message",
      checksum: "a".repeat(64),
    });
    const delegatedRun = await insertWithShortcode(ctx.db, "run", {
      purpose: "mail_import",
      status: "running",
      trigger: "manual",
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: party.name,
      actorEmail: "synthetic@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: "member",
      input: mailResearchRunInput.parse({
        kind: "mail_research",
        sources: [{ orderMailId: admitted.id, checksum: admitted.rawChecksum }],
      }),
    });
    await resolveMail(ctx.db, input, { ...ctx.actor, runId: delegatedRun.id });
    const [stillAutomated] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.messageId, mail.messageId));
    expect(stillAutomated?.classificationStage).toBe("decision");
    await resolveMail(ctx.db, input, ctx.actor);
    const [resolved] = await getDb(ctx.db)
      .select()
      .from(emailTable)
      .where(eq(emailTable.messageId, mail.messageId));
    expect(resolved).toMatchObject({
      classification: "unrelated",
      classificationStage: "resolution",
      classificationReason: `unrelated: ${input.disposition.reason}`,
      orderMailId: null,
      status: "completed",
    });
    const history = () =>
      getDb(ctx.db)
        .select()
        .from(emailClassificationObservation)
        .where(eq(emailClassificationObservation.emailId, resolved!.id));
    expect(await history()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          checksum: mail.rawChecksum,
          stage: "decision",
          reason: "Newsletter",
        }),
        expect.objectContaining({
          checksum: mail.rawChecksum,
          stage: "resolution",
          reason: `unrelated: ${input.disposition.reason}`,
        }),
      ]),
    );
    const memberResolution = await getDb(ctx.db)
      .select({
        actor: emailReview.actorUserId,
        authority: emailReview.authority,
      })
      .from(emailReview)
      .where(
        and(
          eq(emailReview.family, "email_relevance"),
          eq(emailReview.authority, "member"),
        ),
      );
    expect(memberResolution).toContainEqual({
      actor: ctx.actor.userId,
      authority: "member",
    });
    const beforeReplay = await history();
    await resolveMail(ctx.db, input, ctx.actor);
    expect(await history()).toEqual(beforeReplay);
    await expect(
      resolveMail(ctx.db, { ...input, checksum: "f".repeat(64) }, ctx.actor),
    ).rejects.toThrow(/No retained Email/);
    expect(await history()).toEqual(beforeReplay);
    await getDb(ctx.db)
      .update(emailTable)
      .set({ orderMailId: mail.id })
      .where(eq(emailTable.id, resolved!.id));
    await expect(
      settleMail(ctx.db, {
        mail: {
          ledgerPartyId: party.id,
          mailboxId,
          messageId: mail.messageId,
          rawChecksum: mail.rawChecksum,
        },
        importRunId: null,
        status: "completed",
        classification: "unrelated",
        detail: `unrelated: ${input.disposition.reason}`,
      }),
    ).rejects.toThrow(/changed/);
    expect(await history()).toEqual(beforeReplay);
  });

  it("links shipping-label cost evidence without promoting printable labels, retaining receipts and originals", async () => {
    const party = await member();
    const source = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-label-cost",
      subject: "Your shipping label is ready",
      checksum: "d".repeat(64),
      content: {
        bodyText: "Shipping label cost USD 8.50",
        bodyHtml: null,
        snippet: "Shipping label cost USD 8.50",
      },
    });
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic marketplace",
    });
    const target = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: seller.id,
      orderId: "SYNTHETIC-SALE",
    });
    const receipt = await insertWithShortcode(ctx.db, "image", {
      key: "synthetic/receipt.pdf",
      filename: "receipt.pdf",
      size: receiptBytes.length,
      contentType: "application/pdf",
      status: "UPLOADED",
    });
    const printable = await insertWithShortcode(ctx.db, "image", {
      key: "synthetic/return-label.pdf",
      filename: "return-label.pdf",
      size: receiptBytes.length,
      contentType: "application/pdf",
      status: "UPLOADED",
    });
    const originals = await getDb(ctx.db)
      .insert(orderMailAttachment)
      .values([
        {
          orderMailId: source.id,
          providerAttachmentId: "synthetic-label-pending",
          filename: "scan-001.pdf",
          mimeType: "application/octet-stream",
          checksum: "a".repeat(64),
          pendingObjectKey: "synthetic/label-pending",
        },
        {
          orderMailId: source.id,
          providerAttachmentId: "synthetic-label-image",
          filename: "invoice.pdf",
          mimeType: "application/pdf",
          checksum: "b".repeat(64),
          imageId: printable.id,
        },
        {
          orderMailId: source.id,
          providerAttachmentId: "synthetic-receipt",
          filename: "shipping-label.pdf",
          mimeType: "application/pdf",
          checksum: "c".repeat(64),
          imageId: receipt.id,
        },
      ])
      .returning();
    const fetch = vi
      .spyOn(s3, "getS3Object")
      .mockRejectedValue(
        new Error("Printable label bytes must not be fetched"),
      );
    const input = mailResolveInput.parse({
      mailboxId,
      messageId: source.messageId,
      checksum: source.rawChecksum,
      disposition: {
        kind: "linked",
        event: "other",
        purchaseIds: [target.shortcode],
      },
    });
    // Model answers deliberately contradict filename cues: two labels and a receipt.
    const decisionPort: DecisionPort = vi.fn<DecisionPort>(async (input) => {
      const evidence = JSON.parse(input.state);
      const choice =
        evidence.attachment.checksum === "c".repeat(64) ? "c0" : "c1";
      return {
        answers: {
          selection: {
            type: "choice",
            choice,
            confidence: 0.98,
            probabilities: {
              c0: choice === "c0" ? 0.98 : 0.01,
              c1: choice === "c1" ? 0.98 : 0.01,
              c2: 0.01,
            },
          },
        },
      };
    });
    await expect(
      resolveMail(ctx.db, input, ctx.actor, undefined, decisionPort),
    ).resolves.toMatchObject({
      status: "completed",
      purchaseIds: [target.shortcode],
    });
    await resolveMail(ctx.db, input, ctx.actor, undefined, decisionPort);
    expect(decisionPort).toHaveBeenCalledTimes(6);
    expect(fetch).not.toHaveBeenCalled();
    expect(
      await getDb(ctx.db)
        .select({ imageId: entityAttachment.imageId })
        .from(entityAttachment)
        .where(
          and(
            eq(entityAttachment.entityKind, "purchase"),
            eq(entityAttachment.entityId, target.id),
          ),
        ),
    ).toEqual([{ imageId: receipt.id }]);
    const retained = await getDb(ctx.db)
      .select()
      .from(orderMailAttachment)
      .where(eq(orderMailAttachment.orderMailId, source.id));
    expect(retained).toHaveLength(originals.length);
    expect(retained).toEqual(expect.arrayContaining(originals));
    const read = await readMail(
      ctx.db,
      { mailboxId, messageId: source.messageId },
      ctx.actor,
    );
    expect(read.content.bodyText).toBe("Shipping label cost USD 8.50");
    expect(read.purchaseIds).toEqual([target.shortcode]);
    expect(read.attachments).toHaveLength(3);
    let changed = false;
    const changingPort: DecisionPort = vi.fn<DecisionPort>(async (input) => {
      if (!changed) {
        changed = true;
        await getDb(ctx.db)
          .update(orderMailAttachment)
          .set({ filename: "changed-source.pdf" })
          .where(
            and(
              eq(orderMailAttachment.orderMailId, source.id),
              eq(
                orderMailAttachment.providerAttachmentId,
                "synthetic-label-pending",
              ),
            ),
          );
      }
      return decisionPort(input);
    });
    await expect(
      resolveMail(ctx.db, input, ctx.actor, undefined, changingPort),
    ).rejects.toThrow("evidence changed");
    expect(fetch).not.toHaveBeenCalled();
    expect(
      await getDb(ctx.db)
        .select({ imageId: entityAttachment.imageId })
        .from(entityAttachment)
        .where(
          and(
            eq(entityAttachment.entityKind, "purchase"),
            eq(entityAttachment.entityId, target.id),
          ),
        ),
    ).toEqual([{ imageId: receipt.id }]);
  });

  it("keeps reviewed refund associations explaining every refunded Purchase link, with or without a settlement", async () => {
    const party = await member();
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic partial-credit seller",
    });
    const purchases = await Promise.all(
      ["PARTIAL-1", "PARTIAL-2"].map((orderId) =>
        createPurchaseEventRecord(ctx.db, "purchase", {
          vendorId: seller.id,
          orderId,
        }),
      ),
    );
    const refundAccount = await insertWithShortcode(
      ctx.db,
      "financialAccount",
      {
        name: "Synthetic partial refund account",
        identity: {
          kind: "credit_card",

          network: "visa",
        },
        ledgerPartyId: party.id,
      },
    );
    const refund = await seedBankTransaction(ctx.db, {
      accountId: refundAccount.id,
      amount: moneyToMinor(-4),
      kind: "refund",
      status: "posted",
      transactionDate: "2026-10-08",
      postedDate: "2026-10-08",
    });
    await insertPurchaseEventRows(ctx.db, "FinancialTransactionAllocation", {
      transactionId: refund.id,
      purchaseId: purchases[0]!.id,
      amountMinor: moneyToMinor(-4),
    });
    const settlement = {
      refundAmount: -4,
      associations: [
        {
          transactionId: refund.shortcode,
          reviewedAccountId: refundAccount.shortcode,
          sourceAccountLabel: "Account ending 11111",
          reviewReason:
            "Member confirmed the label and the posted refund leg for the first order.",
        },
      ],
    };
    const source = async (name: string) => {
      const retained = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: `synthetic-${name}`,
        checksum: await sha256Hex(`Synthetic ${name}`),
        content: {
          snippet: `Synthetic ${name}`,
          bodyText: `Synthetic ${name}`,
          bodyHtml: null,
        },
      });
      if (!retained) throw new Error("Synthetic source unavailable");
      return retained;
    };
    const resolveRefund = (
      retained: Awaited<ReturnType<typeof source>>,
      purchaseIds: string[],
      withSettlement: boolean,
    ) =>
      resolveMail(
        ctx.db,
        mailResolveInput.parse({
          mailboxId,
          messageId: retained.messageId,
          checksum: retained.rawChecksum,
          disposition: {
            kind: "linked",
            event: "refunded",
            purchaseIds,
            ...(withSettlement ? { settlement } : {}),
          },
        }),
        ctx.actor,
      );
    const [first, second] = purchases.map((row) => row.shortcode);
    if (!first || !second) throw new Error("Synthetic Purchases missing");

    const reviewedFirst = await source("reviewed-then-extended");
    await resolveRefund(reviewedFirst, [first], true);
    await expect(resolveRefund(reviewedFirst, [second], false)).rejects.toThrow(
      "explain exactly the reviewed Purchases",
    );

    const linkedBoth = await source("linked-then-reviewed");
    await resolveRefund(linkedBoth, [first, second], false);
    await expect(resolveRefund(linkedBoth, [first], true)).rejects.toThrow(
      "explain exactly the reviewed Purchases",
    );

    // A deleted reviewed refund leg no longer wedges replaying the Email.
    await getDb(ctx.db)
      .update(financialTransaction)
      .set({ deletedAt: new Date() })
      .where(eq(financialTransaction.id, refund.id));
    await expect(
      resolveRefund(reviewedFirst, [first], false),
    ).resolves.toMatchObject({ status: "completed" });
  });

  it("atomically links a combined lifecycle Email to every Purchase and replays without duplicate evidence", async () => {
    const party = await member();
    const source = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-combined-refund",
      sender: "credits@bank.example.test",
      subject: "Combined merchant credit",
      receivedAt: new Date("2026-10-07T12:00:00Z"),
      checksum: await sha256Hex("Synthetic combined credit"),
      content: {
        snippet: "Synthetic combined credit",
        bodyText: "Synthetic combined credit",
        bodyHtml: null,
      },
    });
    if (!source) throw new Error("Synthetic source unavailable");
    const seller = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic combined-credit seller",
    });
    const purchases = await Promise.all(
      ["FIRST", "SECOND"].map((orderId) =>
        createPurchaseEventRecord(ctx.db, "purchase", {
          vendorId: seller.id,
          orderId,
        }),
      ),
    );
    const input = mailResolveInput.parse({
      mailboxId,
      messageId: source.messageId,
      checksum: source.rawChecksum,
      disposition: {
        kind: "linked",
        event: "refunded",
        purchaseIds: purchases.map((row) => row.shortcode),
      },
    });
    const secondPurchase = purchases[1];
    if (!secondPurchase) throw new Error("Synthetic second Purchase missing");
    const resolve = () => resolveMail(ctx.db, input, ctx.actor);
    await expect(
      resolveMail(ctx.db, { ...input, checksum: "f".repeat(64) }, ctx.actor),
    ).rejects.toThrow("changed");
    const [dismissalEvent] = await getDb(ctx.db)
      .insert(orderMailEvent)
      .values({
        orderMailId: source.id,
        event: "refunded",
        sourceKey: "synthetic-dismissal",
      })
      .returning();
    if (!dismissalEvent) throw new Error("Synthetic event missing");
    await seedEmailLinkDecision(ctx.db, {
      eventId: dismissalEvent.id,
      purchaseId: secondPurchase.id,
      decision: "dismissed",
      evidenceChecksum: source.rawChecksum,
      decidedByUserId: ctx.actor.userId,
    });
    await expect(resolve()).rejects.toThrow("dismissed");
    expect(
      await getDb(ctx.db)
        .select()
        .from(orderMailEvent)
        .where(eq(orderMailEvent.orderMailId, source.id)),
    ).toHaveLength(1);
    // A new member decision supersedes the dismissal; shared review history is immutable.
    await seedEmailLinkDecision(ctx.db, {
      eventId: dismissalEvent.id,
      purchaseId: secondPurchase.id,
      decision: "linked",
      evidenceChecksum: source.rawChecksum,
      decidedByUserId: ctx.actor.userId,
    });
    await expect(resolve()).resolves.toMatchObject({
      status: "completed",
      purchaseIds: expect.arrayContaining(
        purchases.map((row) => row.shortcode),
      ),
    });
    await expect(resolve()).resolves.toMatchObject({ status: "completed" });
    const events = await getDb(ctx.db)
      .select()
      .from(orderMailEvent)
      .where(eq(orderMailEvent.orderMailId, source.id));
    expect(events).toHaveLength(3);
    const decisions = await getDb(ctx.db)
      .select()
      .from(orderMailCandidateDecision)
      .where(
        inArray(
          orderMailCandidateDecision.eventId,
          events.map((row) => row.id),
        ),
      );
    expect(new Set(decisions.map((row) => row.purchaseId))).toEqual(
      new Set(purchases.map((row) => row.id)),
    );
    expect(decisions).toHaveLength(3);
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic refund account",
      identity: {
        kind: "credit_card",

        network: "amex",
      },
      ledgerPartyId: party.id,
    });
    const refunds = await Promise.all(
      purchases.map((_row, i) =>
        seedBankTransaction(ctx.db, {
          accountId: account.id,
          amount: moneyToMinor(i === 0 ? -3 : -7),
          kind: "refund",
          status: "posted",
          transactionDate: "2026-10-07",
          postedDate: "2026-10-07",
        }),
      ),
    );
    await insertPurchaseEventRows(
      ctx.db,
      "FinancialTransactionAllocation",
      refunds.map((row, i) => {
        const purchased = purchases[i];
        if (!purchased) throw new Error("Synthetic refund Purchase missing");
        return {
          transactionId: row.id,
          purchaseId: purchased.id,
          amountMinor: row.amount,
        };
      }),
    );
    const financialBefore = await getDb(ctx.db)
      .select()
      .from(financialTransaction);
    const allocationBefore = await getDb(ctx.db)
      .select()
      .from(financialTransactionAllocation);
    const accountBefore = await getDb(ctx.db).select().from(financialAccount);
    const reviewedInput = {
      ...input,
      disposition: {
        ...input.disposition,
        settlement: {
          refundAmount: -10,
          associations: refunds.map((row) => ({
            transactionId: row.shortcode,
            reviewedAccountId: account.shortcode,
            sourceAccountLabel: "Account ending 54321",
            reviewReason:
              "Member confirmed the source label belongs to this account; original merchant orders and posted refunds establish both legs.",
          })),
        },
      },
    };
    await expect(
      resolveMail(
        ctx.db,
        fromPartial<Parameters<typeof resolveMail>[1]>(reviewedInput),
        ctx.actor,
      ),
    ).resolves.toMatchObject({
      financialAssociations: expect.arrayContaining(
        refunds.map((row) =>
          expect.objectContaining({
            transactionId: row.shortcode,
            reviewedAccountId: account.shortcode,
          }),
        ),
      ),
    });
    await expect(
      resolveMail(
        ctx.db,
        fromPartial<Parameters<typeof resolveMail>[1]>(reviewedInput),
        ctx.actor,
      ),
    ).resolves.toMatchObject({ status: "completed" });
    expect(await getDb(ctx.db).select().from(financialTransaction)).toEqual(
      financialBefore,
    );
    expect(
      await getDb(ctx.db).select().from(financialTransactionAllocation),
    ).toEqual(allocationBefore);
    expect(await getDb(ctx.db).select().from(financialAccount)).toEqual(
      accountBefore,
    );
    const partialSource = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-fixed-review",
      checksum: await sha256Hex("Synthetic credit of three dollars"),
      content: {
        snippet: "Synthetic credit of three dollars",
        bodyText: "Synthetic credit of three dollars",
        bodyHtml: null,
      },
    });
    if (!partialSource) throw new Error("Synthetic partial source missing");
    const firstPurchase = purchases[0];
    const firstReview = reviewedInput.disposition.settlement.associations[0];
    if (!firstPurchase || !firstReview)
      throw new Error("Synthetic first review missing");
    const fixedInput = mailResolveInput.parse({
      ...reviewedInput,
      messageId: partialSource.messageId,
      checksum: partialSource.rawChecksum,
      disposition: {
        kind: "linked",
        event: "refunded",
        purchaseIds: [firstPurchase.shortcode],
        settlement: { refundAmount: -3, associations: [firstReview] },
      },
    });
    await resolveMail(ctx.db, fixedInput, ctx.actor);
    await expect(
      resolveMail(
        ctx.db,
        mailResolveInput.parse({
          ...reviewedInput,
          messageId: partialSource.messageId,
          checksum: partialSource.rawChecksum,
        }),
        ctx.actor,
      ),
    ).rejects.toThrow("different reviewed refund set");
    const readInput = { mailboxId, messageId: source.messageId };
    const codes = purchases.map((row) => row.shortcode).sort();
    const acceptedRun = await insertWithShortcode(ctx.db, "run", {
      purpose: "file_import",
      trigger: "manual",
      status: "completed",
      ledgerPartyId: party.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic accepted member",
      actorEmail: "mail@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorLedgerPartyName: party.name,
      actorLedgerPartyKind: "member",
    });
    const [acceptedClaim] = await getDb(ctx.db)
      .insert(importSourceClaim)
      .values({
        ledgerPartyId: party.id,
        kind: "mail_message",
        externalKey: `gmail:${mailboxId}:${source.messageId}`,
        checksum: source.rawChecksum,
        firstRunId: acceptedRun.id,
        lastRunId: acceptedRun.id,
      })
      .returning();
    if (!acceptedClaim) throw new Error("Synthetic accepted source missing");
    const acceptedOrder = await acceptSource({
      mail: source,
      purchaseId: secondPurchase.id,
      vendorId: seller.id,
      runId: acceptedRun.id,
      sourceClaimId: acceptedClaim.id,
      orderKey: "synthetic-review-handle",
    });
    const beforeDeletion = await readMail(ctx.db, readInput, ctx.actor);
    expect(beforeDeletion).toHaveProperty("acceptedSourceOrders", [
      {
        sourceOrderId: acceptedOrder.id,
        purchaseId: secondPurchase.shortcode,
        purchaseDeleted: false,
        source: {
          kind: "mail_message",
          externalKey: acceptedClaim.externalKey,
          checksum: source.rawChecksum,
        },
      },
    ]);
    expect(beforeDeletion).toMatchObject({
      purchaseIds: codes,
      purchaseAssociations: codes.map((purchaseId) => ({
        purchaseId,
        purchaseDeleted: false,
      })),
    });
    await getDb(ctx.db)
      .update(purchase)
      .set({ deletedAt: new Date() })
      .where(eq(purchase.id, secondPurchase.id));
    expect(await readMail(ctx.db, readInput, ctx.actor)).toMatchObject({
      purchaseIds: codes,
      acceptedSourceOrders: [
        {
          sourceOrderId: acceptedOrder.id,
          purchaseId: secondPurchase.shortcode,
          purchaseDeleted: true,
          source: {
            kind: "mail_message",
            externalKey: acceptedClaim.externalKey,
            checksum: source.rawChecksum,
          },
        },
      ],
      purchaseAssociations: codes.map((purchaseId) => ({
        purchaseId,
        purchaseDeleted: purchaseId === secondPurchase.shortcode,
      })),
    });
  });

  // Deleting an imported Purchase must neither drop it from its Email's
  // accepted history nor keep the source from importing again.
  // Failure: a member session's resolve retried after a timeout writes twice,
  // or a stale one sets an imported Email back to unsettled.
  it("refuses a stale session resolve over an imported Email and replays a recorded one", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const session = {
      ...ctx.actor,
      oauthClientId: "synthetic-session",
      agentId: "member-session:synthetic-session",
    };
    const retain = async (messageId: string) =>
      retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId,
        checksum: await sha256Hex(messageId),
      });
    const imported = await retain("session-imported");
    await memberImport(ctx.db, ctx.actor, {
      key: "session-imported",
      orders: [
        {
          stableOrderId: "session-imported",
          vendorId: vendor.shortcode,
          source: mailSource(imported),
          extraction: {
            status: "ready",
            candidate: {
              orderId: "SYN-SESSION-1",
              orderedAt: "2026-10-01T12:00:00Z",
              merchant: vendor.name,
              currency: "USD",
              printedGrandTotal: 12,
              lines: [
                {
                  title: "Synthetic gadget",
                  amount: 12,
                  lineKind: "principal",
                },
              ],
              payments: [],
              allShipmentsDelivered: false,
            },
          },
        },
      ],
      defaultTrade: "other",
    });
    const ref = (mail: RetainedMail) => ({
      mailboxId,
      messageId: mail.messageId,
      checksum: mail.rawChecksum,
    });
    const unresolved = {
      kind: "unresolved" as const,
      category: "unknown" as const,
      reason: "Synthetic gap",
    };
    await expect(
      resolveMail(
        ctx.db,
        { ...ref(imported), disposition: unresolved },
        session,
      ),
    ).rejects.toMatchObject({ reason: "MAIL_REQUEST_REFUSED" });
    const read = await readMail(ctx.db, ref(imported), session);
    expect(read.state).toMatchObject({ status: "completed" });
    await expect(
      resolveMail(
        ctx.db,
        {
          ...ref(imported),
          disposition: unresolved,
          expected: {
            status: "pending",
            outcome: null,
            runId: null,
            revision: null,
          },
          _runExecution: { operationId: "session:stale" },
        },
        session,
      ),
    ).rejects.toMatchObject({ reason: "MAIL_EVIDENCE_STALE" });
    await expect(
      resolveMail(
        ctx.db,
        {
          ...ref(imported),
          disposition: unresolved,
          expected: read.state,
          _runExecution: { operationId: "session:regress" },
        },
        session,
      ),
    ).rejects.toMatchObject({
      reason: "MAIL_EVIDENCE_STALE",
      message: expect.stringContaining("already"),
    });
    const status = async (mail: RetainedMail) =>
      (
        await getDb(ctx.db)
          .select({
            status: emailTable.status,
            updatedAt: emailTable.updatedAt,
          })
          .from(emailTable)
          .where(eq(emailTable.orderMailId, mail.id))
      )[0];
    expect((await status(imported))?.status).toBe("completed");

    const open = await retain("session-open");
    const request = {
      ...ref(open),
      disposition: unresolved,
      expected: (await readMail(ctx.db, ref(open), session)).state,
      _runExecution: { operationId: "session:open" },
    };
    const first = await resolveMail(ctx.db, request, session);
    expect(first).toMatchObject({
      status: "unsettled",
      runId: expect.any(String),
    });
    const after = await status(open);
    const operations = await getDb(ctx.db).select().from(runOperation);
    // A retry of the exact request replays the recorded result.
    await expect(resolveMail(ctx.db, request, session)).resolves.toEqual(first);
    expect(await getDb(ctx.db).select().from(runOperation)).toEqual(operations);
    expect(await status(open)).toEqual(after);
    // A changed request under the same id refuses.
    await expect(
      resolveMail(
        ctx.db,
        { ...request, disposition: { ...unresolved, reason: "Other gap" } },
        session,
      ),
    ).rejects.toMatchObject({ reason: "RUN_OPERATION_REPLAY_CONFLICT" });

    // Two waits read the same; a stale caller must not replace the newer one.
    const wait = (amountMinor: number, reason: string) => ({
      kind: "unresolved" as const,
      category: "missing_evidence" as const,
      reason,
      waitingOn: {
        kind: "payment" as const,
        amountMinor,
        currency: "USD",
        on: "2026-10-02",
        vendorId: null,
        accountId: null,
      },
    });
    // Later resolves of one batch name its Run instead of opening one each.
    const runs = async () => (await getDb(ctx.db).select().from(run)).length;
    const opened = await runs();
    const batch = { run: first.runId };
    await expect(
      resolveMail(
        ctx.db,
        {
          ...ref(open),
          disposition: wait(4_000, "Waiting on the $40 charge."),
          expected: (await readMail(ctx.db, ref(open), session)).state,
          _runExecution: { ...batch, operationId: "session:wait-40" },
        },
        session,
      ),
    ).resolves.toMatchObject({ runId: first.runId });
    const stale = (await readMail(ctx.db, ref(open), session)).state;
    await resolveMail(
      ctx.db,
      {
        ...ref(open),
        disposition: wait(4_500, "Waiting on the $45 charge."),
        expected: stale,
        _runExecution: { ...batch, operationId: "session:wait-45" },
      },
      session,
    );
    expect(await runs()).toBe(opened);
    await expect(
      resolveMail(
        ctx.db,
        {
          ...ref(open),
          disposition: wait(5_000, "Waiting on the $50 charge."),
          expected: stale,
          _runExecution: { operationId: "session:wait-stale" },
        },
        session,
      ),
    ).rejects.toMatchObject({ reason: "MAIL_EVIDENCE_STALE" });
  });

  it("keeps a deleted imported Purchase in its Email's history and imports the source again", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-deleted-import",
      checksum: await sha256Hex("Synthetic deleted import"),
    });
    const { createProductFixture, makeProductInput } =
      await import("~/server/testing/repo.fixtures");
    const item = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic retained widget" }),
      ctx.actor,
    );
    const importResult = async (key: string) => {
      const { committed } = await memberImport(ctx.db, ctx.actor, {
        key,
        orders: [
          {
            stableOrderId: key,
            resolutions: [{ kind: "existing", productId: item.id }],
            vendorId: vendor.shortcode,
            source: mailSource(mail),
            extraction: {
              status: "ready",
              candidate: {
                orderId: "SYN-DELETED-1",
                orderedAt: "2026-10-01T12:00:00Z",
                merchant: vendor.name,
                currency: "USD",
                printedGrandTotal: 12,
                lines: [
                  {
                    title: "Synthetic deleted widget",
                    amount: 12,
                    lineKind: "principal",
                  },
                ],
                payments: [],
                allShipmentsDelivered: false,
              },
            },
          },
        ],
      });
      return committed.items[0];
    };
    const importOrder = async (key: string) => {
      const code = (await importResult(key))?.purchaseId;
      if (!code) throw new Error("Synthetic import created no Purchase");
      return code;
    };
    const readInput = { mailboxId, messageId: mail.messageId };
    const deleted = await importOrder("deleted-import-first");
    const readSpending = () =>
      getDb(ctx.db)
        .select({
          id: expense.id,
          cost: expense.cost,
          productId: expense.productId,
          productQuantity: expense.productQuantity,
        })
        .from(expense);
    const { updatePurchaseEventWhere } =
      await import("~/server/domains/financial-transaction/repo/purchase-event-mutations");
    const originalSpending = await readSpending();
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { cost: 1300n },
      eq(expense.id, originalSpending[0]!.id),
      ctx.actor,
    );
    const spending = await readSpending();
    const [beforeRemoval] = await getDb(ctx.db)
      .select()
      .from(sourceOrderObservation);
    if (!beforeRemoval) throw new Error("Synthetic accepted capture missing");
    const [predecessor] = await getDb(ctx.db)
      .select({ id: purchase.id })
      .from(purchase)
      .where(eq(purchase.shortcode, deleted));
    if (!predecessor) throw new Error("Synthetic predecessor missing");
    const { householdWrite, reconcileNow } =
      await import("~/server/kernel/api");
    const { orderEventKey } =
      await import("~/server/domains/purchase-import/policy/payment-keys");
    const { removePurchases } =
      await import("~/server/domains/purchase/repo/purchase");
    // Persisted predecessor deletions ran the policy without recording rejection.
    await householdWrite(ctx.db, (database) =>
      removePurchases(database, [predecessor.id], ctx.actor),
    );

    await reconcileNow(ctx.db, [
      { kind: "purchaseEvent", key: orderEventKey(beforeRemoval) },
    ]);
    expect(
      await getDb(ctx.db)
        .select({ deletedAt: purchase.deletedAt })
        .from(purchase)
        .where(eq(purchase.id, predecessor.id)),
    ).toEqual([{ deletedAt: expect.any(Date) }]);
    expect(
      await getDb(ctx.db)
        .select({ purchaseId: expense.purchaseId })
        .from(expense),
    ).toEqual(spending.map(() => ({ purchaseId: null })));
    expect(await readSpending()).toEqual(spending);

    const [retained, ...extra] = await getDb(ctx.db)
      .select()
      .from(sourceOrderObservation);
    expect(extra).toEqual([]);
    expect(retained).toEqual(beforeRemoval);
    expect(await readMail(ctx.db, readInput, ctx.actor)).toMatchObject({
      purchaseIds: [deleted],
      purchaseAssociations: [
        { purchaseId: deleted, purchaseDeleted: true, kind: "accepted" },
      ],
      acceptedSourceOrders: [
        {
          sourceOrderId: retained?.id,
          purchaseId: deleted,
          purchaseDeleted: true,
        },
      ],
    });

    // The identical extraction imports again beside the deleted history.
    const replacement = await importOrder("deleted-import-second");
    expect(replacement).not.toBe(deleted);
    const { recordKey } = await import("~/server/db/kernel-schema");
    expect(
      await getDb(ctx.db)
        .select({ rejectedAt: recordKey.rejectedAt })
        .from(recordKey)
        .where(eq(recordKey.entityId, predecessor.id)),
    ).toEqual([{ rejectedAt: expect.any(Date) }]);
    expect(await readSpending()).toEqual(spending);
    expect(await importOrder("deleted-import-replay")).toBe(replacement);
    expect(await readSpending()).toEqual(spending);
    const read = await readMail(ctx.db, readInput, ctx.actor);
    expect([...read.purchaseIds].sort()).toEqual([deleted, replacement].sort());
    expect(read.purchaseAssociations).toEqual(
      expect.arrayContaining([
        { purchaseId: deleted, purchaseDeleted: true, kind: "accepted" },
        { purchaseId: replacement, purchaseDeleted: false, kind: "accepted" },
      ]),
    );
    expect(read.acceptedSourceOrders).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceOrderId: retained?.id,
          purchaseId: deleted,
          purchaseDeleted: true,
        }),
        expect.objectContaining({
          purchaseId: replacement,
          purchaseDeleted: false,
        }),
      ]),
    );
    expect(read.acceptedSourceOrders).toHaveLength(2);
    expect(await getDb(ctx.db).select().from(sourceOrderObservation)).toEqual([
      beforeRemoval,
    ]);
    await deletePurchases(ctx.db, [replacement], ctx.actor);
    const scope = { kind: "purchaseEvent", key: orderEventKey(beforeRemoval) };
    const background = await reconcileNow(ctx.db, [scope]);
    expect(
      background
        .flatMap((row) => row.gaps)
        .some((gap) => gap.kind === "decision"),
    ).toBe(false);
    const again = await importOrder("deleted-import-third");
    expect([deleted, replacement]).not.toContain(again);
    expect(await readSpending()).toEqual(spending);
    expect(
      (await readMail(ctx.db, readInput, ctx.actor)).acceptedSourceOrders,
    ).toHaveLength(3);
    await deletePurchases(ctx.db, [again], ctx.actor);
    const other = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: vendor.id },
      ctx.actor,
    );
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { purchaseId: other.id },
      eq(expense.id, spending[0]!.id),
      ctx.actor,
    );
    const moved = await getDb(ctx.db).select().from(expense);
    expect((await importResult("deleted-import-ambiguous"))?.outcome).toBe(
      "conflict",
    );
    expect(await getDb(ctx.db).select().from(expense)).toEqual(moved);
    const { scopeState } = await import("~/server/db/kernel-schema");
    expect(
      await getDb(ctx.db)
        .select({ stage: scopeState.stage, error: scopeState.error })
        .from(scopeState)
        .where(eq(scopeState.scopeKey, scope.key)),
    ).toEqual([{ stage: "waiting", error: null }]);
  });

  describe("search", () => {
    async function fixture() {
      const party = await member();
      await connect(mailboxId);
      // Pi searches under its Mail import Run; classification spends against it.
      const importRun = await insertWithShortcode(ctx.db, "run", {
        purpose: "mail_import",
        status: "running",
        trigger: "manual",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: party.name,
        actorEmail: "mail@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        actorLedgerPartyName: party.name,
        actorLedgerPartyKind: "member",
      });
      const actor = { ...ctx.actor, runId: importRun.id };
      vi.spyOn(routing, "productionMailTriage").mockReturnValue(
        async (content) =>
          content.includes("Synthetic promotion") ? "unrelated" : "related",
      );
      const list = vi.fn<GmailProvider["listMessages"]>(async ({ pageToken }) =>
        pageToken
          ? { messages: [{ id: "synthetic-second" }] }
          : {
              messages: [
                { id: "synthetic-first" },
                { id: "synthetic-negative" },
                { id: "synthetic-trash" },
              ],
              nextPageToken: "synthetic-google-page",
            },
      );
      const provider = fromPartial<GmailProvider>({
        listMessages: list,
        getMessage: async (id: string) => ({
          id,
          labelIds: id === "synthetic-trash" ? ["TRASH"] : ["INBOX"],
          internalDate: "1790856000000",
          snippet: "Synthetic receipt",
          payload: {
            mimeType: "text/plain",
            headers: [
              { name: "From", value: "orders@shop.example.test" },
              {
                name: "Subject",
                value:
                  id === "synthetic-negative"
                    ? "Synthetic promotion"
                    : "Synthetic order receipt",
              },
            ],
            body: {
              data: Buffer.from(
                "One synthetic copper kettle. Total USD 24.",
              ).toString("base64url"),
            },
          },
        }),
      });
      const providers = vi
        .spyOn(gmail, "gmailProviderForUser")
        .mockResolvedValue(provider);
      const input = { query: "synthetic copper kettle" };
      return { party, actor, list, providers, input };
    }

    const cursors = () => getDb(ctx.db).select().from(mailboxCursor);

    it("records an explicitly named member-session receipt and completes the assigned Email", async () => {
      const f = await fixture();
      await searchMail(ctx.db, f.input, f.actor);
      const [identity] = await getDb(ctx.db)
        .select({ shortcode: entityIdentity.shortcode, id: emailTable.id })
        .from(emailTable)
        .innerJoin(entityIdentity, eq(entityIdentity.id, emailTable.id))
        .where(eq(emailTable.messageId, "synthetic-first"))
        .limit(1);
      if (!identity?.shortcode)
        throw new Error("Synthetic Email was not retained");

      // The session takes over this researchable Email after the Pi search.
      await getDb(ctx.db)
        .update(emailTable)
        .set({ runId: null })
        .where(eq(emailTable.id, identity.id));
      const session = await startMemberSession(
        ctx.db,
        ctx.actor,
        [identity.shortcode],
        async () => true,
      );
      const [assignment] = await getDb(ctx.db)
        .select({
          result: runOperation.result,
          updatedAt: runOperation.updatedAt,
        })
        .from(runOperation)
        .innerJoin(run, eq(run.id, runOperation.runId))
        .where(eq(run.shortcode, session.run));
      expect(assignment?.result).toMatchObject({
        entityKind: "email",
        entityId: identity.id,
      });
      const read = await readMail(
        ctx.db,
        { mailboxId, messageId: "synthetic-first" },
        ctx.actor,
      );
      if (!read.state)
        throw new Error("Synthetic member Email read omitted its state");

      const resolveInput = {
        mailboxId,
        messageId: "synthetic-first",
        checksum: read.checksum,
        expected: read.state,
        disposition: {
          kind: "unrelated" as const,
          reason: "Synthetic newsletter",
        },
        _runExecution: {
          operationId: "synthetic-member-session-mail-resolve",
          run: session.run,
        },
      };
      await expect(
        resolveMail(ctx.db, resolveInput, ctx.actor),
      ).resolves.toMatchObject({
        disposition: "unrelated",
        runId: session.run,
      });
      expect(
        await completeMemberSessionAssignment(
          ctx.db,
          ctx.actor,
          session.run,
          identity.shortcode,
          async () => false,
        ),
      ).toMatchObject({ completed: true, runCompleted: true });
      expect(
        (await readMemberSession(ctx.db, ctx.actor, session.run)).assignments,
      ).toMatchObject([{ record: identity.shortcode, state: "completed" }]);
      await expect(
        resolveMail(ctx.db, resolveInput, ctx.actor),
      ).resolves.toMatchObject({
        disposition: "unrelated",
        runId: session.run,
      });
    });

    it("keeps only a current Purchase-link question actionable across purchaser answers", async () => {
      const party = await member();
      const vendor = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic purchaser-question seller",
        website: "https://shop.example",
        orderEmailSenders: ["orders@shop.example"],
        orderEmailSenderPolicies: { "orders@shop.example": "confirmed" },
      });
      const source = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "purchaser-question-no-link-actions",
        checksum: "c".repeat(64),
        vendorId: vendor.id,
        bodyText:
          "Order SYN-PURCHASER-1 from Synthetic purchaser-question seller.",
      });
      await getDb(ctx.db)
        .update(emailTable)
        .set({
          orderKeys: ["SYN-PURCHASER-1"],
          mailKeysChecksum: source.rawChecksum,
        })
        .where(eq(emailTable.id, source.emailId));
      const target = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
      });
      const [event] = await getDb(ctx.db)
        .insert(orderMailEvent)
        .values({
          orderMailId: source.id,
          event: "confirmation",
          orderId: "SYN-PURCHASER-1",
          sourceKey: "synthetic-purchaser-question-link",
        })
        .returning();
      if (!event) throw new Error("Synthetic order event missing");
      await publishEmailLinkDecision(
        ctx.db,
        {
          eventId: event.id,
          purchaseId: target.id,
          decision: "linked",
          evidenceChecksum: source.rawChecksum,
          decidedByUserId: ctx.actor.userId,
          proposedBy: "agent",
          emailId: source.emailId,
        },
        "automatic",
      );
      const ref = { mailboxId, messageId: source.messageId };
      const [identity] = await getDb(ctx.db)
        .select({ shortcode: entityIdentity.shortcode })
        .from(entityIdentity)
        .where(eq(entityIdentity.id, source.emailId))
        .limit(1);
      if (!identity?.shortcode) throw new Error("Synthetic Email code missing");
      const initial = await readMail(ctx.db, ref, ctx.actor);
      if (!initial.state) throw new Error("Synthetic Email state missing");
      await resolveMail(
        ctx.db,
        {
          ...ref,
          checksum: source.rawChecksum,
          expected: initial.state,
          disposition: {
            kind: "unresolved",
            category: "identity_ambiguity",
            reason: "A same-total Purchase may match this order.",
          },
          _runExecution: { operationId: "purchaser-question-initial-wait" },
        },
        {
          ...ctx.actor,
          oauthClientId: "synthetic-agent",
          agentId: "member-session:synthetic-agent",
        },
      );
      const beforeLinkQuestion = await readMail(ctx.db, ref, ctx.actor);
      if (!beforeLinkQuestion.state)
        throw new Error("Synthetic link-question state missing");
      await decide(ctx.db, ctx.actor, [
        {
          channel: "assignment",
          kind: "set",
          subject: recordSubject("email", source.emailId),
          field: "purchaser",
          value: { partyId: party.id, checksum: source.rawChecksum },
        },
      ]);
      await resolveMail(
        ctx.db,
        {
          ...ref,
          checksum: source.rawChecksum,
          expected: beforeLinkQuestion.state,
          disposition: {
            kind: "unresolved",
            category: "identity_ambiguity",
            question: "purchase_link",
            waitingOn: {
              kind: "order",
              orderId: "SYN-PURCHASER-1",
              vendorId: vendor.shortcode,
            },
            reason: "The member must choose link or distinct.",
          },
          _runExecution: { operationId: "purchaser-question-link-wait" },
        },
        {
          ...ctx.actor,
          oauthClientId: "synthetic-agent",
          agentId: "member-session:synthetic-agent",
        },
      );
      const linkActions = await purchaseLinkQuestionActions(ctx.db, [
        identity.shortcode,
      ]);
      const distinctAction = linkActions
        .get(identity.shortcode)
        ?.find(
          (action) =>
            typeof action.value === "object" &&
            action.value !== null &&
            "decision" in action.value &&
            action.value.decision === "distinct",
        );
      if (
        !distinctAction ||
        typeof distinctAction.value !== "object" ||
        distinctAction.value === null
      )
        throw new Error("Synthetic distinct action missing");
      await decideEmailPurchase(
        ctx.db,
        emailPurchaseDecisionInput.parse({
          id: parseShortcodeFor("email", identity.shortcode),
          ...distinctAction.value,
        }),
        ctx.actor,
      );
      const afterDistinct = await readMail(ctx.db, ref, ctx.actor);
      if (!afterDistinct.state)
        throw new Error("Synthetic purchaser-question state missing");
      await resolveMail(
        ctx.db,
        {
          ...ref,
          checksum: source.rawChecksum,
          expected: afterDistinct.state,
          disposition: {
            kind: "unresolved",
            category: "identity_ambiguity",
            question: "purchaser",
            reason: "The member must identify who placed this order.",
          },
          _runExecution: { operationId: "purchaser-question-after-distinct" },
        },
        {
          ...ctx.actor,
          oauthClientId: "synthetic-agent",
          agentId: "member-session:synthetic-agent",
        },
      );
      await decide(ctx.db, ctx.actor, [
        {
          channel: "assignment",
          kind: "set",
          subject: recordSubject("email", source.emailId),
          field: "purchaser",
          value: { partyId: party.id, checksum: source.rawChecksum },
        },
      ]);
      expect(
        (await purchaseLinkQuestionActions(ctx.db, [identity.shortcode])).get(
          identity.shortcode,
        ),
      ).toBeUndefined();
      const work = await readRecordWorkQueue(ctx.db, {
        id: identity.shortcode,
        memberPartyId: party.id,
        memberOnly: false,
        memberDecision: true,
      });
      const question = work.items.find(
        (row) => row.key === `email:import-gap:${identity.shortcode}`,
      );
      const global = (
        await readMemberWorkRecordsWith(
          ctx.db,
          { sources: emailWorkSources, deferrals: [] },
          party.id,
        )
      ).find((row) => row.id === identity.shortcode);
      expect(global).toBeUndefined();
      expect(question?.reason).toBe("Unresolved mail import");
      const { needsYou, reconcileNow } = await import("~/server/kernel/api");
      const scope = { kind: "emailState", key: source.emailId };
      await reconcileNow(ctx.db, [scope]);
      const agentRows = async (memberPartyId: typeof party.id | null) =>
        (
          await needsYou(ctx.db, {
            actor: "agent",
            memberPartyId,
            entities: ["email"],
          })
        ).items.filter(
          (item) =>
            item.shortcode === identity.shortcode &&
            item.firstGap === "Unresolved mail import",
        );
      expect(await agentRows(party.id)).toHaveLength(1);
      const other = await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic other member",
        kind: "member",
      });
      expect(await agentRows(other.id)).toHaveLength(0);

      const { recordDeletedHistoryEvent } =
        await import("~/server/domains/purchase-import/operations/gmail/discovery");
      const { scopeDirty } = await import("~/server/db/kernel-schema");
      const dirty = () =>
        getDb(ctx.db)
          .select({ key: scopeDirty.scopeKey })
          .from(scopeDirty)
          .where(
            and(
              eq(scopeDirty.scopeKind, scope.kind),
              eq(scopeDirty.scopeKey, scope.key),
            ),
          );
      expect(await dirty()).toHaveLength(0);
      expect(
        await recordDeletedHistoryEvent(ctx.db, {
          runId: "",
          ledgerPartyId: party.id,
          mailboxId,
          messageId: source.messageId,
        }),
      ).toBe(true);
      expect(await agentRows(party.id)).toHaveLength(0);
      expect(await dirty()).toHaveLength(1);
      const [visited] = await reconcileNow(ctx.db, [scope]);
      expect(
        visited?.gaps.some((gap) => gap.cohort === "email:import-gap"),
      ).toBe(false);
    });

    it("requires a member's link or distinct choice until independent order evidence exists", async () => {
      const party = await member();
      const vendor = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic subscription seller",
        website: "https://shop.example",
        orderEmailSenders: ["orders@shop.example"],
        orderEmailSenderPolicies: { "orders@shop.example": "confirmed" },
      });
      const source = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "ambiguous-order-link",
        checksum: "a".repeat(64),
        bodyText: "Order SYN-LINK-41 confirmation.",
      });
      expect(
        await readSenderAttributions(ctx.db, ["orders@shop.example"]),
      ).toMatchObject([{ state: "verified", vendorId: vendor.shortcode }]);
      await getDb(ctx.db)
        .update(emailTable)
        .set({
          orderKeys: ["SYN-LINK-41"],
          mailKeysChecksum: source.rawChecksum,
        })
        .where(eq(emailTable.id, source.emailId));
      const target = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
      });
      const ref = { mailboxId, messageId: source.messageId };
      const agentActor = {
        ...ctx.actor,
        oauthClientId: "synthetic-agent",
        agentId: "member-session:synthetic-agent",
      };
      const initial = await readMail(ctx.db, ref, ctx.actor);
      if (!initial.state) throw new Error("Synthetic Email state missing");
      await resolveMail(
        ctx.db,
        {
          ...ref,
          checksum: source.rawChecksum,
          expected: initial.state,
          disposition: {
            kind: "unresolved",
            category: "identity_ambiguity",
            reason:
              "A same-total statement Purchase may be this order or another subscription.",
          },
          _runExecution: { operationId: "ambiguous-link:initial-wait" },
        },
        agentActor,
      );
      const [identity] = await getDb(ctx.db)
        .select({ shortcode: entityIdentity.shortcode })
        .from(entityIdentity)
        .where(eq(entityIdentity.id, source.emailId))
        .limit(1);
      if (!identity?.shortcode) throw new Error("Synthetic Email code missing");
      const [event] = await getDb(ctx.db)
        .insert(orderMailEvent)
        .values({
          orderMailId: source.id,
          event: "confirmation",
          orderId: "SYN-LINK-41",
          sourceKey: "synthetic-member-link-choice",
        })
        .returning();
      if (!event) throw new Error("Synthetic order event missing");
      const beforeQuestion = await readMail(ctx.db, ref, ctx.actor);
      if (!beforeQuestion.state)
        throw new Error("Synthetic Email state missing before question");
      await resolveMail(
        ctx.db,
        {
          ...ref,
          checksum: source.rawChecksum,
          expected: beforeQuestion.state,
          disposition: {
            kind: "unresolved",
            category: "identity_ambiguity",
            question: "purchase_link",
            waitingOn: {
              kind: "order",
              orderId: "SYN-LINK-41",
              vendorId: vendor.shortcode,
            },
            reason:
              "The existing Purchase has no matching order ID; the member must choose link or distinct.",
          },
          _runExecution: { operationId: "ambiguous-link:member-question" },
        },
        ctx.actor,
      );
      const question = await readMail(ctx.db, ref, ctx.actor);
      if (!question.state) throw new Error("Synthetic Email question missing");
      const memberSession = await startMemberSession(
        ctx.db,
        ctx.actor,
        [identity.shortcode],
        async () => true,
      );
      const sessionRead = await readMail(ctx.db, ref, ctx.actor);
      if (!sessionRead.state)
        throw new Error("Member session Email state missing");
      await resolveMail(
        ctx.db,
        {
          ...ref,
          checksum: source.rawChecksum,
          expected: sessionRead.state,
          disposition: {
            kind: "linked",
            purchaseIds: [target.shortcode],
            event: "confirmation",
          },
          _runExecution: {
            operationId: "ambiguous-link:member-session-link",
            run: memberSession.run,
          },
        },
        {
          ...ctx.actor,
          oauthClientId: "synthetic-agent",
          agentId: "member-session:synthetic-agent",
        },
      );
      expect(
        await completeMemberSessionAssignment(
          ctx.db,
          ctx.actor,
          memberSession.run,
          identity.shortcode,
          async () => false,
        ),
      ).toMatchObject({ completed: true });
      const linked = await readMail(ctx.db, ref, ctx.actor);
      if (!linked.state) throw new Error("Member-session link state missing");
      const historyBeforeReopen = await mailOutcomeHistory(
        ctx.db,
        source.emailId,
      );
      expect(historyBeforeReopen).toHaveLength(3);
      expect(historyBeforeReopen[0]).toMatchObject({
        judgment: { kind: "linked" },
        purpose: "member_session",
      });
      expect(historyBeforeReopen[1]?.judgment).toMatchObject({
        kind: "unresolved",
        question: "purchase_link",
      });
      expect(historyBeforeReopen[2]?.judgment).toMatchObject({
        category: "identity_ambiguity",
      });
      await resolveMail(
        ctx.db,
        {
          ...ref,
          checksum: source.rawChecksum,
          expected: linked.state,
          disposition: {
            kind: "unresolved",
            category: "identity_ambiguity",
            question: "purchase_link",
            waitingOn: {
              kind: "order",
              orderId: "SYN-LINK-41",
              vendorId: vendor.shortcode,
            },
            reason:
              "The member-session link did not establish which order this Email belongs to.",
          },
          _runExecution: { operationId: "ambiguous-link:reopen-after-link" },
        },
        agentActor,
      );
      const reopened = await readMail(ctx.db, ref, ctx.actor);
      const history = (await mailOutcomeHistory(ctx.db, source.emailId)).map(
        (entry) => ({
          judgment: entry.judgment,
          producer: entry.producer?.kind,
          purpose: entry.purpose,
        }),
      );
      expect(history).toHaveLength(4);
      expect(
        history.map((entry) => [
          entry.judgment.kind,
          entry.judgment.kind === "unresolved"
            ? [entry.judgment.category, entry.judgment.question]
            : null,
          entry.judgment.kind === "linked" ? entry.purpose : null,
        ]),
      ).toEqual([
        ["unresolved", ["identity_ambiguity", "purchase_link"], null],
        ["linked", null, "member_session"],
        ["unresolved", ["identity_ambiguity", "purchase_link"], null],
        ["unresolved", ["identity_ambiguity", undefined], null],
      ]);
      expect(history).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            judgment: expect.objectContaining({ question: "purchase_link" }),
          }),
          expect.objectContaining({
            judgment: expect.objectContaining({ kind: "linked" }),
            producer: "agent",
            purpose: "member_session",
          }),
        ]),
      );
      expect(reopened).toMatchObject({
        purchaseIds: [],
        state: { status: "unsettled", outcome: "needs_member" },
      });
      const actions = await purchaseLinkQuestionActions(ctx.db, [
        identity.shortcode,
      ]);
      expect(actions.get(identity.shortcode)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            field: "emailPurchaseLink",
            value: expect.objectContaining({ decision: "distinct" }),
          }),
        ]),
      );
      const recordWork = await readRecordWorkQueue(ctx.db, {
        id: identity.shortcode,
        memberPartyId: party.id,
        memberOnly: false,
        memberDecision: true,
      });
      expect(recordWork.items).toContainEqual(
        expect.objectContaining({
          id: identity.shortcode,
          executor: "human",
          reason: "Which Purchase did this order confirm, or is it distinct?",
          memberDecision: expect.objectContaining({
            input: "Which Purchase did this order confirm, or is it distinct?",
            since: expect.any(String),
            actions: expect.arrayContaining([
              expect.objectContaining({
                field: "emailPurchaseLink",
                value: expect.objectContaining({ decision: "linked" }),
              }),
              expect.objectContaining({
                field: "emailPurchaseLink",
                value: expect.objectContaining({ decision: "distinct" }),
              }),
            ]),
          }),
        }),
      );
      expect(
        recordWork.items.find(
          (row) => row.key === `email:import-gap:${identity.shortcode}`,
        )?.memberDecision?.actions,
      ).toEqual(actions.get(identity.shortcode));
      const composition = { sources: emailWorkSources, deferrals: [] };
      expect(
        (
          await readWorkQueueWith(ctx.db, composition, {
            input: {
              view: "agent",
              entity: ["email"],
              reason: ["email:import-gap"],
            },
            memberPartyId: party.id,
            memberOnly: true,
          })
        ).items,
      ).not.toContainEqual(expect.objectContaining({ id: identity.shortcode }));
      expect(
        await readMemberWorkRecordsWith(ctx.db, composition, party.id),
      ).toContainEqual(
        expect.objectContaining({
          id: parseShortcodeFor("email", identity.shortcode),
          reason: "Which Purchase did this order confirm, or is it distinct?",
        }),
      );
      await expect(
        assertMemberDistinctForImport(ctx.db, {
          emailId: source.emailId,
          checksum: source.rawChecksum,
          targetPurchaseId: target.id,
        }),
      ).rejects.toMatchObject({ reason: "MAIL_MEMBER_DECISION_REQUIRED" });
      await expect(
        resolveMail(
          ctx.db,
          {
            ...ref,
            checksum: source.rawChecksum,
            expected: reopened.state!,
            disposition: {
              kind: "linked",
              purchaseIds: [target.shortcode],
              event: "confirmation",
            },
            _runExecution: { operationId: "ambiguous-link:repeat-assertion" },
          },
          ctx.actor,
        ),
      ).rejects.toMatchObject({ reason: "MAIL_MEMBER_DECISION_REQUIRED" });
      // An editable Purchase field is not independent order evidence.
      await updatePurchaseEventWhere(
        ctx.db,
        "purchase",
        { orderId: "SYN-LINK-41" },
        eq(purchase.id, target.id),
      );
      const withEditedOrderId = await readMail(ctx.db, ref, ctx.actor);
      await expect(
        resolveMail(
          ctx.db,
          {
            ...ref,
            checksum: source.rawChecksum,
            expected: withEditedOrderId.state!,
            disposition: {
              kind: "linked",
              purchaseIds: [target.shortcode],
              event: "confirmation",
            },
            _runExecution: { operationId: "ambiguous-link:edited-id-only" },
          },
          ctx.actor,
        ),
      ).rejects.toMatchObject({ reason: "MAIL_MEMBER_DECISION_REQUIRED" });

      const distinctAction = actions.get(identity.shortcode)?.find((action) => {
        const parsed = action.value;
        return (
          typeof parsed === "object" &&
          parsed !== null &&
          "decision" in parsed &&
          parsed.decision === "distinct"
        );
      });
      if (
        !distinctAction ||
        typeof distinctAction.value !== "object" ||
        distinctAction.value === null
      )
        throw new Error("Synthetic distinct action missing");
      await decideEmailPurchase(
        ctx.db,
        emailPurchaseDecisionInput.parse({
          id: parseShortcodeFor("email", identity.shortcode),
          ...distinctAction.value,
        }),
        ctx.actor,
      );
      const distinct = await readMail(ctx.db, ref, ctx.actor);
      expect(distinct.purchaseIds).toEqual([]);
      const [shipped] = await getDb(ctx.db)
        .insert(orderMailEvent)
        .values({
          orderMailId: source.id,
          event: "shipped",
          orderId: "SYN-LINK-41",
          sourceKey: "synthetic-distinct-sibling",
        })
        .returning();
      if (!shipped) throw new Error("Synthetic sibling event missing");
      await publishEmailLinkDecision(
        ctx.db,
        {
          eventId: shipped.id,
          purchaseId: target.id,
          decision: "linked",
          evidenceChecksum: source.rawChecksum,
          decidedByUserId: ctx.actor.userId,
          proposedBy: "agent",
          emailId: source.emailId,
        },
        "automatic",
      );
      expect((await readMail(ctx.db, ref, ctx.actor)).purchaseIds).toEqual([]);
      await expect(
        resolveMail(
          ctx.db,
          {
            ...ref,
            checksum: source.rawChecksum,
            expected: distinct.state!,
            disposition: {
              kind: "linked",
              purchaseIds: [target.shortcode],
              event: "shipped",
            },
            _runExecution: {
              operationId: "ambiguous-link:agent-relink-distinct",
            },
          },
          {
            ...ctx.actor,
            oauthClientId: "synthetic-agent",
            agentId: "member-session:synthetic-agent",
          },
        ),
      ).rejects.toMatchObject({ reason: "MAIL_MEMBER_DECISION_REQUIRED" });
      await expect(
        resolveMail(
          ctx.db,
          {
            ...ref,
            checksum: source.rawChecksum,
            expected: distinct.state!,
            disposition: {
              kind: "unrelated",
              reason: "Synthetic unrelated assertion after member distinct.",
            },
            _runExecution: {
              operationId: "ambiguous-link:agent-unrelated-distinct",
            },
          },
          {
            ...ctx.actor,
            oauthClientId: "synthetic-agent",
            agentId: "member-session:synthetic-agent",
          },
        ),
      ).rejects.toMatchObject({ reason: "MAIL_MEMBER_DECISION_REQUIRED" });
      await expect(
        assertMemberDistinctForImport(ctx.db, {
          emailId: source.emailId,
          checksum: source.rawChecksum,
          targetPurchaseId: target.id,
        }),
      ).rejects.toMatchObject({ reason: "MAIL_MEMBER_DECISION_REQUIRED" });
      await expect(
        assertMemberDistinctForImport(ctx.db, {
          emailId: source.emailId,
          checksum: source.rawChecksum,
        }),
      ).resolves.toBeUndefined();
      expect(
        await readMemberWorkRecordsWith(ctx.db, composition, party.id),
      ).not.toContainEqual(expect.objectContaining({ id: identity.shortcode }));
      expect(
        (
          await readWorkQueueWith(ctx.db, composition, {
            input: {
              view: "agent",
              entity: ["email"],
              reason: ["email:import-gap"],
            },
            memberPartyId: party.id,
            memberOnly: true,
          })
        ).items,
      ).toContainEqual(expect.objectContaining({ id: identity.shortcode }));
      const changeActions = await purchaseLinkQuestionActions(ctx.db, [
        identity.shortcode,
      ]);
      const relink = changeActions
        .get(identity.shortcode)
        ?.find(
          (action) =>
            typeof action.value === "object" &&
            action.value !== null &&
            "decision" in action.value &&
            action.value.decision === "linked",
        );
      expect(relink).toBeDefined();
      if (!relink || typeof relink.value !== "object" || relink.value === null)
        throw new Error("Synthetic member relink action missing");
      await decideEmailPurchase(
        ctx.db,
        emailPurchaseDecisionInput.parse({
          id: parseShortcodeFor("email", identity.shortcode),
          ...relink!.value,
        }),
        ctx.actor,
      );
      expect((await readMail(ctx.db, ref, ctx.actor)).purchaseIds).toEqual([
        target.shortcode,
      ]);
      await expect(
        decideEmailPurchase(
          ctx.db,
          emailPurchaseDecisionInput.parse({
            id: parseShortcodeFor("email", identity.shortcode),
            ...relink.value,
            decision: "distinct",
          }),
          ctx.actor,
        ),
      ).rejects.toMatchObject({ reason: "MAIL_EVIDENCE_STALE" });
    });

    it("does not reopen an Agent link after a member has explicitly reviewed it", async () => {
      const party = await member();
      const vendor = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic reviewed seller",
        website: "https://shop.example",
      });
      const source = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "reviewed-agent-link",
        checksum: "b".repeat(64),
        vendorId: vendor.id,
        bodyText: "Order SYN-LINK-42 confirmation.",
      });
      const target = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
      });
      const ref = { mailboxId, messageId: source.messageId };
      const initial = await readMail(ctx.db, ref, ctx.actor);
      await resolveMail(
        ctx.db,
        {
          ...ref,
          checksum: source.rawChecksum,
          expected: initial.state!,
          disposition: {
            kind: "unresolved",
            category: "identity_ambiguity",
            reason: "Synthetic unresolved identity.",
          },
          _runExecution: { operationId: "reviewed-link:initial-wait" },
        },
        ctx.actor,
      );
      const [identity] = await getDb(ctx.db)
        .select({ shortcode: entityIdentity.shortcode })
        .from(entityIdentity)
        .where(eq(entityIdentity.id, source.emailId))
        .limit(1);
      if (!identity?.shortcode) throw new Error("Synthetic Email code missing");
      const session = await startMemberSession(
        ctx.db,
        ctx.actor,
        [identity.shortcode],
        async () => true,
      );
      const waiting = await readMail(ctx.db, ref, ctx.actor);
      await resolveMail(
        ctx.db,
        {
          ...ref,
          checksum: source.rawChecksum,
          expected: waiting.state!,
          disposition: {
            kind: "linked",
            purchaseIds: [target.shortcode],
            event: "confirmation",
          },
          _runExecution: {
            operationId: "reviewed-link:agent-assertion",
            run: session.run,
          },
        },
        ctx.actor,
      );
      const [event] = await getDb(ctx.db)
        .select({ id: orderMailEvent.id })
        .from(orderMailEvent)
        .where(eq(orderMailEvent.orderMailId, source.id))
        .limit(1);
      if (!event) throw new Error("Synthetic Email event missing");
      await seedEmailLinkDecision(ctx.db, {
        eventId: event.id,
        purchaseId: target.id,
        decision: "linked",
        evidenceChecksum: source.rawChecksum,
        decidedByUserId: ctx.actor.userId,
        proposedBy: "member",
      });
      const linked = await readMail(ctx.db, ref, ctx.actor);
      await expect(
        resolveMail(
          ctx.db,
          {
            ...ref,
            checksum: source.rawChecksum,
            expected: linked.state!,
            disposition: {
              kind: "unresolved",
              category: "identity_ambiguity",
              question: "purchase_link",
              waitingOn: {
                kind: "order",
                orderId: "SYN-LINK-42",
                vendorId: vendor.shortcode,
              },
              reason: "This member-reviewed link remains authoritative.",
            },
            _runExecution: { operationId: "reviewed-link:correction-refused" },
          },
          {
            ...ctx.actor,
            oauthClientId: "synthetic-member",
            agentId: "member-session:synthetic-member",
          },
        ),
      ).rejects.toMatchObject({ reason: "MAIL_REQUEST_REFUSED" });
      expect((await readMail(ctx.db, ref, ctx.actor)).purchaseIds).toEqual([
        target.shortcode,
      ]);
    });

    it("refuses a mailbox not connected to this member, also with a borrowed page token, before fetching", async () => {
      const f = await fixture();
      await expect(
        searchMail(
          ctx.db,
          { ...f.input, mailboxId: "synthetic-foreign-mailbox" },
          f.actor,
        ),
      ).rejects.toThrow(/not connected/u);
      await expect(
        searchMail(
          ctx.db,
          {
            ...f.input,
            mailboxId: "synthetic-foreign-mailbox",
            pageToken: "synthetic-google-page",
          },
          f.actor,
        ),
      ).rejects.toThrow(/not connected/u);
      expect(f.providers).not.toHaveBeenCalled();
      // Two connected mailboxes and none named: the caller must choose.
      await connect("synthetic-second-mailbox");
      expect(await searchMail(ctx.db, f.input, f.actor)).toMatchObject({
        status: "mailbox_required",
        mailboxes: expect.arrayContaining([
          mailboxId,
          "synthetic-second-mailbox",
        ]),
        messages: [],
      });
      expect(f.providers).not.toHaveBeenCalled();
      // A page token only ever continues against the mailbox the caller names.
      await searchMail(
        ctx.db,
        {
          ...f.input,
          mailboxId: "synthetic-second-mailbox",
          pageToken: "synthetic-google-page",
        },
        f.actor,
      );
      expect(f.providers).toHaveBeenCalledWith(
        ctx.db,
        ctx.actor.userId,
        "synthetic-second-mailbox",
      );
      expect(await cursors()).toEqual([]);
    });

    it("returns reconnect-required for revoked Gmail authorization without retaining mail", async () => {
      const f = await fixture();
      f.providers.mockRejectedValueOnce(
        new GmailAuthorizationError("Synthetic revoked Gmail authorization"),
      );
      expect(await searchMail(ctx.db, f.input, f.actor)).toEqual({
        status: "gmail_reconnect_required",
        mailboxes: [mailboxId],
        messages: [],
        nextPageToken: null,
      });
      f.list.mockRejectedValueOnce(
        new GmailApiError({ status: 401, message: "Synthetic expired token" }),
      );
      expect(await searchMail(ctx.db, f.input, f.actor)).toMatchObject({
        status: "gmail_reconnect_required",
      });
      expect(await getDb(ctx.db).select().from(emailTable)).toEqual([]);
      expect(await getDb(ctx.db).select().from(orderMail)).toEqual([]);
    });

    it("names the Run holding a match and skips only a message that lost a contention race", async () => {
      const f = await fixture();
      const ingest = ingestModule.ingestGmailMessages;
      const contended = vi
        .spyOn(ingestModule, "ingestGmailMessages")
        .mockImplementation(async (db, provider, input) => {
          // The evidence write timed out behind the household gate.
          if (input.messageIds.includes("synthetic-trash"))
            throw new HouseholdWriteBusyError();
          return ingest(db, provider, input);
        });
      const first = await searchMail(ctx.db, f.input, f.actor);
      expect(first).toMatchObject({
        status: "ok",
        retryableMessageIds: ["synthetic-trash"],
        messages: [{ messageId: "synthetic-first", heldBy: null }],
      });
      contended.mockRestore();
      const [holder] = await getDb(ctx.db)
        .select({ shortcode: run.shortcode, status: run.status })
        .from(run)
        .where(eq(run.id, f.actor.runId));
      await getDb(ctx.db)
        .update(emailTable)
        .set({ runId: f.actor.runId })
        .where(eq(emailTable.messageId, "synthetic-first"));
      const held = await searchMail(ctx.db, f.input, f.actor);
      expect(held).toMatchObject({
        retryableMessageIds: [],
        messages: [
          {
            messageId: "synthetic-first",
            heldBy: { run: holder?.shortcode, status: holder?.status },
          },
        ],
      });
      // A Run that ended holds nothing, as mail_resolve already treats it.
      const [pi] = await getDb(ctx.db)
        .select()
        .from(run)
        .where(eq(run.id, f.actor.runId));
      if (!pi) throw new Error("Synthetic Run missing");
      const reviewed = await insertWithShortcode(ctx.db, "run", {
        purpose: "mail_import",
        status: "needs_review",
        trigger: "manual",
        ledgerPartyId: pi.ledgerPartyId,
        actorUserId: pi.actorUserId,
        actorName: pi.actorName,
        actorEmail: pi.actorEmail,
        actorLedgerPartyShortcode: pi.actorLedgerPartyShortcode,
        actorLedgerPartyName: pi.actorLedgerPartyName,
        actorLedgerPartyKind: pi.actorLedgerPartyKind,
      });
      await getDb(ctx.db)
        .update(emailTable)
        .set({ runId: reviewed.id })
        .where(eq(emailTable.messageId, "synthetic-first"));
      expect(await searchMail(ctx.db, f.input, f.actor)).toMatchObject({
        messages: [{ messageId: "synthetic-first", heldBy: null }],
      });
    });

    it("pages scoped history excluding Spam and Trash without advancing mailbox coverage", async () => {
      const f = await fixture();
      const first = await searchMail(ctx.db, f.input, f.actor);
      expect(f.list).toHaveBeenCalledWith({
        query: "(synthetic copper kettle) -in:spam -in:trash",
        maxResults: 25,
      });
      expect(first).toMatchObject({
        status: "ok",
        nextPageToken: "synthetic-google-page",
      });
      // Only retained originals come back; Trash and negatives are not readable.
      expect(first.messages.map((row) => row.messageId)).toEqual([
        "synthetic-first",
      ]);
      const second = await searchMail(
        ctx.db,
        { ...f.input, pageToken: "synthetic-google-page" },
        f.actor,
      );
      expect(f.list).toHaveBeenLastCalledWith({
        query: "(synthetic copper kettle) -in:spam -in:trash",
        maxResults: 25,
        pageToken: "synthetic-google-page",
      });
      expect(second).toMatchObject({
        status: "ok",
        nextPageToken: null,
        messages: [{ messageId: "synthetic-second", status: "pending" }],
      });
      expect(await cursors()).toEqual([]);
      const originals = await getDb(ctx.db)
        .select({ messageId: emailTable.messageId })
        .from(orderMail)
        .innerJoin(emailTable, retainedMailJoin)
        .where(eq(orderMail.ledgerPartyId, f.party.id));
      expect(originals.map((row) => row.messageId).sort()).toEqual([
        "synthetic-first",
        "synthetic-second",
      ]);
      const ledger = await getDb(ctx.db)
        .select({
          messageId: emailTable.messageId,
          classification: emailTable.classification,
          status: emailTable.status,
          orderMailId: emailTable.orderMailId,
        })
        .from(emailTable)
        .where(eq(emailTable.ledgerPartyId, f.party.id));
      expect(ledger).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            messageId: "synthetic-negative",
            classification: "unrelated",
            status: "completed",
            orderMailId: null,
          }),
          expect.objectContaining({
            messageId: "synthetic-trash",
            status: "excluded",
            orderMailId: null,
          }),
        ]),
      );
    });

    it("never moves coverage or retains mail when Gmail or classification fails upstream with 429", async () => {
      const f = await fixture();
      f.list.mockRejectedValueOnce(
        new GmailApiError({ status: 429, message: "Synthetic Gmail quota" }),
      );
      await expect(searchMail(ctx.db, f.input, f.actor)).rejects.toThrow(
        "Synthetic Gmail quota",
      );
      vi.mocked(routing.productionMailTriage).mockReturnValue(async () => {
        throw wrapAiGatewayError(
          new Error("Synthetic quota"),
          {
            model: "synthetic-model",
            provider: "openai",
            route: "openai-responses",
            feature: "mail-classification",
            operation: "classify",
          },
          {
            status: 429,
            statusText: "Too Many Requests",
            body: "Synthetic upstream refusal",
            retryAfter: "45",
          },
        );
      });
      await expect(searchMail(ctx.db, f.input, f.actor)).rejects.toThrow(
        "Synthetic upstream refusal",
      );
      expect(await cursors()).toEqual([]);
      expect(await getDb(ctx.db).select().from(orderMail)).toEqual([]);
    });

    it("atomically queues classification for member searches and preserves member resolutions", async () => {
      const f = await fixture();
      const relevance = vi.spyOn(routing, "productionMailRelevance");
      const found = await searchMail(ctx.db, f.input, ctx.actor);
      // Pending source retention has no relevance verdict; classification runs outside search.
      expect(routing.productionMailTriage).not.toHaveBeenCalled();
      expect(relevance).not.toHaveBeenCalled();
      expect(found.messages.map((row) => row.messageId).sort()).toEqual([
        "synthetic-first",
        "synthetic-negative",
      ]);
      const ledger = await getDb(ctx.db)
        .select({
          messageId: emailTable.messageId,
          classification: emailTable.classification,
          classificationStage: emailTable.classificationStage,
          status: emailTable.status,
          orderMailId: emailTable.orderMailId,
        })
        .from(emailTable)
        .where(eq(emailTable.ledgerPartyId, f.party.id));
      expect(ledger).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            messageId: "synthetic-first",
            classification: null,
            classificationStage: null,
            status: "pending",
            orderMailId: expect.any(String),
          }),
          // Spam and Trash are the free rule's negatives: never retained.
          expect.objectContaining({
            messageId: "synthetic-trash",
            status: "excluded",
            orderMailId: null,
          }),
        ]),
      );
      const classifiers = await getDb(ctx.db)
        .select()
        .from(run)
        .where(eq(run.purpose, "mail_reclassify"));
      expect(classifiers).toHaveLength(2);
      const classifierPasses = await (
        await import("~/server/domains/run/repo/run-execution")
      ).readRunPasses(
        ctx.db,
        classifiers.map((item) => item.id),
      );
      expect([...classifierPasses.keys()].sort()).toEqual(
        classifiers.map((item) => item.id).sort(),
      );
      await searchMail(ctx.db, f.input, ctx.actor);
      expect(
        await getDb(ctx.db)
          .select()
          .from(run)
          .where(eq(run.purpose, "mail_reclassify")),
      ).toHaveLength(2);
      const [first] = await readRetainedMail(ctx.db, {
        ledgerPartyIds: [f.party.id],
        mailboxId,
        messageId: "synthetic-first",
      });
      if (!first) throw new Error("Synthetic candidate was not retained");
      await resolveMail(
        ctx.db,
        {
          mailboxId,
          messageId: first.messageId,
          checksum: first.rawChecksum,
          disposition: { kind: "unrelated", reason: "Not a purchase" },
        },
        ctx.actor,
      );
      expect(
        await getDb(ctx.db)
          .select({
            id: orderMail.id,
            checksum: orderMail.rawChecksum,
            content: orderMail.content,
          })
          .from(orderMail)
          .where(eq(orderMail.id, first.id)),
      ).toMatchObject([
        {
          id: first.id,
          checksum: first.rawChecksum,
          content: { bodyText: null, bodyHtml: null },
        },
      ]);
      expect(
        await getDb(ctx.db)
          .select({
            classification: emailTable.classification,
            orderMailId: emailTable.orderMailId,
          })
          .from(emailTable)
          .where(eq(emailTable.messageId, "synthetic-first")),
      ).toEqual([{ classification: "unrelated", orderMailId: first.id }]);
      expect(await cursors()).toEqual([]);
    });

    // Regression: a member's search re-saved every match as `uncertain`,
    // downgrading an Email whose Relevance was already decided under an older
    // classification version.
    it("keeps an existing Relevance decision, its stage and retained content, leaving new matches pending", async () => {
      const f = await fixture();
      const related = await retainedMailFixture(ctx.db, {
        ledgerPartyId: f.party.id,
        messageId: "synthetic-first",
        checksum: await sha256Hex("synthetic-first-earlier-capture"),
        bodyText: "Synthetic earlier capture",
      });
      await updateEmailStateWhere(
        ctx.db,
        { classificationStage: "decision", status: "completed" },
        eq(emailTable.messageId, "synthetic-first"),
      );
      await insertWithShortcode(ctx.db, "email", {
        ledgerPartyId: f.party.id,
        mailboxId,
        messageId: "synthetic-negative",
        checksum: await sha256Hex("synthetic-negative-earlier-capture"),
        classification: "unrelated",
        classificationStage: "resolution",
        classificationReason: "Member resolution",
        classificationVersion: "synthetic-v1",
        status: "completed",
      });
      // An expired, disposed search match is not a decision: refinding it
      // retains its content again.
      const cleared = await retainedMailFixture(ctx.db, {
        ledgerPartyId: f.party.id,
        messageId: "synthetic-cleared",
        checksum: await sha256Hex("synthetic-cleared-earlier-capture"),
        content: { snippet: null, bodyText: null, bodyHtml: null },
      });
      await updateEmailStateWhere(
        ctx.db,
        {
          classification: "uncertain",
          classificationStage: "rule",
          searchOrigin: "member_search",
          searchExpiresAt: new Date("2026-01-01T00:00:00Z"),
          contentClearedAt: new Date("2026-01-01T00:00:00Z"),
        },
        eq(emailTable.messageId, "synthetic-cleared"),
      );
      const [clearedCapture] = await getDb(ctx.db)
        .select()
        .from(orderMail)
        .where(eq(orderMail.id, cleared.id));
      expect(clearedCapture).toBeDefined();
      f.list.mockResolvedValueOnce({
        messages: [
          { id: "synthetic-first" },
          { id: "synthetic-negative" },
          { id: "synthetic-second" },
          { id: "synthetic-cleared" },
        ],
      });
      await searchMail(ctx.db, f.input, ctx.actor);
      const ledger = await getDb(ctx.db)
        .select({
          messageId: emailTable.messageId,
          classification: emailTable.classification,
          classificationStage: emailTable.classificationStage,
          status: emailTable.status,
          orderMailId: emailTable.orderMailId,
          searchExpiresAt: emailTable.searchExpiresAt,
        })
        .from(emailTable)
        .where(eq(emailTable.ledgerPartyId, f.party.id));
      expect(ledger).toEqual(
        expect.arrayContaining([
          {
            messageId: "synthetic-first",
            classification: "related",
            classificationStage: "decision",
            status: "completed",
            orderMailId: related.id,
            searchExpiresAt: null,
          },
          {
            messageId: "synthetic-negative",
            classification: "unrelated",
            classificationStage: "resolution",
            status: "completed",
            orderMailId: null,
            searchExpiresAt: null,
          },
          expect.objectContaining({
            messageId: "synthetic-second",
            classification: null,
            classificationStage: null,
            searchExpiresAt: null,
          }),
        ]),
      );
      const [kept] = await readRetainedMail(ctx.db, {
        ledgerPartyIds: [f.party.id],
        orderMailIds: [related.id],
      });
      expect(kept).toMatchObject({
        rawChecksum: related.rawChecksum,
        content: { bodyText: "Synthetic earlier capture" },
      });
      const [refound] = await getDb(ctx.db)
        .select({
          classification: emailTable.classification,
          contentClearedAt: emailTable.contentClearedAt,
          searchExpiresAt: emailTable.searchExpiresAt,
          orderMailId: emailTable.orderMailId,
        })
        .from(emailTable)
        .where(eq(emailTable.messageId, "synthetic-cleared"));
      expect(refound).toMatchObject({
        classification: "uncertain",
        contentClearedAt: null,
        orderMailId: expect.any(String),
      });
      expect(refound?.searchExpiresAt).toBeNull();
      if (!refound?.orderMailId)
        throw new Error("Synthetic refreshed original missing");
      expect(refound.orderMailId).not.toBe(cleared.id);
      const [unchangedCapture] = await getDb(ctx.db)
        .select()
        .from(orderMail)
        .where(eq(orderMail.id, cleared.id));
      expect(unchangedCapture).toEqual(clearedCapture);
      const [retained] = await readRetainedMail(ctx.db, {
        ledgerPartyIds: [f.party.id],
        orderMailIds: [refound.orderMailId],
      });
      expect(retained?.content.bodyText).toContain("synthetic copper kettle");
    });
  });

  // Failure: a long retailer Email reaches the agent as raw HTML, so the
  // agent's 50 KB head cap cuts its last item line and grand total.
  it("reads a long retailer Email as compact text that keeps its last line and total", async () => {
    const party = await member();
    const style = `<style>${".c{color:#123456;padding:0 4px;margin:0}".repeat(400)}</style>`;
    const row = (index: number) =>
      `<tr><td style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#333333;padding:8px 12px;border-bottom:1px solid #eeeeee"><table role="presentation" style="width:100%;border-collapse:collapse"><tr><td style="padding:0;mso-line-height-rule:exactly;line-height:18px">Synthetic widget ${index}</td><td style="text-align:right;padding:0;font-weight:bold;line-height:18px">$${index}.25</td></tr></table></td></tr>`;
    const rows = Array.from({ length: 400 }, (_, index) => row(index + 1));
    const bodyHtml = `<html><head>${style}</head><body><img src="https://pixel.example.test/open.gif" width="1" height="1"><table role="presentation">${rows.join("")}<tr><td>Grand total $9876.54</td></tr></table></body></html>`;
    expect(new TextEncoder().encode(bodyHtml).length).toBeGreaterThan(170_000);
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-long-retailer",
      checksum: "f".repeat(64),
      content: { snippet: null, bodyText: null, bodyHtml },
    });

    const read = await readMail(
      ctx.db,
      { mailboxId, messageId: mail.messageId },
      ctx.actor,
    );

    expect(read.content.bodyText).toContain("$400.25");
    expect(read.content.bodyText).toContain("Grand total $9876.54");
    expect(read.content.bodyHtml).toBeNull();
    expect(read.content).toMatchObject({
      compacted: true,
      truncated: false,
      htmlBytes: new TextEncoder().encode(bodyHtml).length,
    });
    expect(new TextEncoder().encode(JSON.stringify(read)).length).toBeLessThan(
      50_000,
    );

    const page = await readMail(
      ctx.db,
      {
        mailboxId,
        messageId: mail.messageId,
        includeHtml: true,
        byteOffset: 10,
        maxBytes: 20,
      },
      ctx.actor,
    );
    expect(page.content.bodyHtml).toBe(bodyHtml.slice(10, 30));
    expect(page.content).toMatchObject({
      bodyText: null,
      nextByteOffset: 30,
      truncated: true,
    });

    const firstPage = await readMail(
      ctx.db,
      { mailboxId, messageId: mail.messageId, includeHtml: true },
      ctx.actor,
    );
    expect(firstPage.content.nextByteOffset).toBeGreaterThan(0);
    expect(
      new TextEncoder().encode(JSON.stringify(firstPage)).length,
    ).toBeLessThan(MAIL_READ_RESPONSE_MAX_BYTES);
  });

  // Failure: links and headers ride on top of a full text page, so the
  // whole read overflows the agent's cap and Pi cuts trailing links and
  // Purchase associations without saying so.
  it("keeps a link-heavy Email read under the response cap and counts dropped links", async () => {
    const party = await member();
    const tracking = (index: number) =>
      `https://click.shop.example/t/${index}/${"q".repeat(3_000)}`;
    const items = Array.from(
      { length: 3_000 },
      (_, index) => `<p>Synthetic gadget line ${index} costs $${index}.99</p>`,
    );
    const links = Array.from(
      { length: 60 },
      (_, index) => `<a href="${tracking(index)}">Track parcel ${index}</a>`,
    );
    const bodyHtml = `<html><body>${items.join("")}${links.join("")}<p>Order total $4321.00</p></body></html>`;
    const mail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: party.id,
      mailboxId,
      messageId: "synthetic-link-heavy",
      checksum: "e".repeat(64),
      content: { snippet: null, bodyText: null, bodyHtml },
    });

    const read = await readMail(
      ctx.db,
      { mailboxId, messageId: mail.messageId },
      ctx.actor,
    );

    expect(new TextEncoder().encode(JSON.stringify(read)).length).toBeLessThan(
      MAIL_READ_RESPONSE_MAX_BYTES,
    );
    // Every link here is a 3 KB tracker: counted, never returned.
    expect(read.content.links).toEqual([]);
    expect(read.content.linksOmitted).toBeGreaterThan(0);
    expect(read.purchaseAssociations).toEqual([]);
  });

  // Failure: a Run's coordinator pages raw HTML into its context.
  it("refuses raw HTML pages to a Run's coordinator", async () => {
    await expect(
      readMail(
        ctx.db,
        { mailboxId, messageId: "synthetic-any", includeHtml: true },
        {
          ...ctx.actor,
          runId: fromAny("00000000-0000-4000-8000-000000000001"),
        },
      ),
    ).rejects.toThrow(/compact text only/u);
  });

  describe("read attachment originals", () => {
    async function fixture(
      bytes: Uint8Array = receiptBytes,
      headers: Partial<
        Pick<
          typeof emailTable.$inferInsert,
          "sender" | "subject" | "receivedAt" | "threadId"
        >
      > = {},
    ) {
      const party = await member();
      const mail = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "synthetic-attachment-message",
        sender: "receipts@example.test",
        subject: "Your original receipt",
        receivedAt: new Date("2026-10-01T12:00:00Z"),
        ...headers,
        checksum: "a".repeat(64),
        content: {
          snippet: null,
          bodyText: "The variant is only in the attached receipt.",
          bodyHtml: null,
        },
      });
      if (!mail) throw new Error("Synthetic mail missing");
      const [attachment] = await getDb(ctx.db)
        .insert(orderMailAttachment)
        .values({
          orderMailId: mail.id,
          providerAttachmentId: "synthetic-receipt-part",
          filename: "receipt.pdf",
          mimeType: "application/pdf",
          checksum: await sha256Hex(bytes),
          pendingObjectKey: "synthetic/private/original-receipt",
        })
        .returning();
      if (!attachment) throw new Error("Synthetic attachment missing");
      const originals = new Map([[attachment.pendingObjectKey!, bytes]]);
      const reads = vi
        .spyOn(s3, "getS3Object")
        .mockImplementation(async (key) => {
          const value = originals.get(key);
          return value
            ? new Response(Buffer.from(value))
            : new Response("missing", { status: 404, statusText: "Not Found" });
        });
      const input = {
        mailboxId,
        messageId: mail.messageId,
        attachmentId: attachment.providerAttachmentId,
      };
      return { party, mail, attachment, originals, reads, input, bytes };
    }

    it("returns an attachment original's bytes", async () => {
      const receivedAt = new Date("2026-10-02T15:00:00Z");
      const f = await fixture(receiptBytes, {
        sender: "canonical@example.test",
        subject: "Canonical Email receipt",
        receivedAt,
        threadId: "canonical-thread",
      });
      const read = await readMail(ctx.db, f.input, ctx.actor);
      expect(read).toMatchObject({
        sender: "canonical@example.test",
        subject: "Canonical Email receipt",
        receivedAt: receivedAt.toISOString(),
        threadId: "canonical-thread",
      });
      expect(read.originalAttachment).toEqual({
        attachmentId: "synthetic-receipt-part",
        filename: "receipt.pdf",
        mimeType: "application/pdf",
        checksum: f.attachment.checksum,
        dataBase64: Buffer.from(f.bytes).toString("base64"),
      });
      expect(JSON.stringify(read)).not.toContain(f.attachment.pendingObjectKey);
      const otherOwner = await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Other retained Email owner",
        kind: "guest",
      });
      await getDb(ctx.db)
        .update(emailTable)
        .set({ ledgerPartyId: otherOwner.id })
        .where(eq(emailTable.orderMailId, f.mail.id));
      await expect(readMail(ctx.db, f.input, ctx.actor)).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: expect.stringMatching(
          /^No retained Email .+ in mailbox .+ belongs to this member\.$/u,
        ),
      });
    });

    it("rejects another retained message's attachment reference before reading bytes", async () => {
      const f = await fixture();
      const other = await retainedMailFixture(ctx.db, {
        ledgerPartyId: f.party.id,
        mailboxId,
        messageId: "synthetic-other-source",
        sender: "other@example.test",
        subject: "Other source",
        receivedAt: new Date(),
        checksum: "b".repeat(64),
        content: { snippet: null, bodyText: "Other source", bodyHtml: null },
      });
      if (!other) throw new Error("Synthetic other mail missing");
      const [foreign] = await getDb(ctx.db)
        .insert(orderMailAttachment)
        .values({
          orderMailId: other.id,
          providerAttachmentId: "synthetic-other-part",
          filename: "other.pdf",
          mimeType: "application/pdf",
          checksum: f.attachment.checksum,
          pendingObjectKey: "synthetic/private/other-original",
        })
        .returning();
      if (!foreign) throw new Error("Synthetic foreign attachment missing");
      await expect(
        readMail(
          ctx.db,
          { ...f.input, attachmentId: foreign.providerAttachmentId },
          ctx.actor,
        ),
      ).rejects.toThrow(/does not belong/u);
      await expect(
        loadMailAttachmentOriginal(ctx.db, {
          orderMailId: f.mail.id,
          attachmentRef: foreign.id,
        }),
      ).rejects.toThrow(/does not belong/u);
      expect(f.reads).not.toHaveBeenCalled();
    });

    it("reads the same original after attachment storage moved to its linked Image", async () => {
      const f = await fixture();
      const linked = await insertWithShortcode(ctx.db, "image", {
        key: "synthetic/private/linked-receipt-original",
        filename: "receipt.pdf",
        size: f.bytes.byteLength,
        contentType: "application/pdf",
        status: "UPLOADED",
        sha256: f.attachment.checksum,
      });
      await getDb(ctx.db)
        .update(orderMailAttachment)
        .set({ pendingObjectKey: null, imageId: linked.id })
        .where(eq(orderMailAttachment.id, f.attachment.id));
      f.originals.clear();
      f.originals.set(linked.key, f.bytes);
      const read = await readMail(ctx.db, f.input, ctx.actor);
      expect(read.originalAttachment?.dataBase64).toBe(
        Buffer.from(f.bytes).toString("base64"),
      );
      expect(f.reads.mock.calls.map(([key]) => key)).toEqual([linked.key]);
    });

    it("rejects bytes that no longer match the retained checksum", async () => {
      const f = await fixture();
      f.originals.set(
        f.attachment.pendingObjectKey!,
        new TextEncoder().encode("Changed synthetic original"),
      );
      await expect(readMail(ctx.db, f.input, ctx.actor)).rejects.toThrow(
        /checksum changed/u,
      );
    });

    it("refuses an oversized original instead of truncating it", async () => {
      const f = await fixture(new Uint8Array(MAIL_ATTACHMENT_MAX_BYTES + 1));
      await expect(readMail(ctx.db, f.input, ctx.actor)).rejects.toThrow(
        /byte|size|limit|exceed/iu,
      );
    });
  });

  describe("resolve unrelated", () => {
    async function fixture() {
      const party = await member();
      const content = "Synthetic message later judged unrelated";
      const source = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "synthetic-message",
        sender: "orders@shop.example.test",
        subject: content,
        receivedAt: new Date("2026-10-07T12:00:00Z"),
        checksum: await sha256Hex(content),
        content: { snippet: content, bodyText: content, bodyHtml: null },
      });
      if (!source) throw new Error("Synthetic source unavailable");
      await getDb(ctx.db)
        .insert(orderMailAttachment)
        .values({
          orderMailId: source.id,
          providerAttachmentId: "synthetic-protected-part",
          filename: "receipt.pdf",
          mimeType: "application/pdf",
          checksum: "c".repeat(64),
          pendingObjectKey: "synthetic/private/protected-original",
        });
      const seller = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic protected seller",
      });
      const positive = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: seller.id,
        orderId: "PROTECTED-ORDER",
      });
      const importRun = await insertWithShortcode(ctx.db, "run", {
        purpose: "mail_import",
        status: "completed",
        trigger: "manual",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: party.name,
        actorEmail: "mail@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        actorLedgerPartyName: party.name,
        actorLedgerPartyKind: "member",
      });
      const deleted: string[] = [];
      const storage = fromPartial<OrderMailAttachmentStorage>({
        delete: async (key: string) => {
          deleted.push(key);
        },
      });
      const resolve = () =>
        resolveMail(
          ctx.db,
          {
            mailboxId,
            messageId: source.messageId,
            checksum: source.rawChecksum,
            disposition: { kind: "unrelated", reason: "Marketing only" },
          },
          ctx.actor,
          storage,
        );
      return {
        party,
        source,
        seller,
        positive,
        importRun,
        deleted,
        storage,
        resolve,
      };
    }

    async function expectOriginalKept(f: Awaited<ReturnType<typeof fixture>>) {
      expect(
        await getDb(ctx.db)
          .select({ id: orderMail.id })
          .from(orderMail)
          .where(eq(orderMail.id, f.source.id)),
      ).toEqual([{ id: f.source.id }]);
      expect(
        await getDb(ctx.db)
          .select({ id: orderMailAttachment.id })
          .from(orderMailAttachment)
          .where(eq(orderMailAttachment.orderMailId, f.source.id)),
      ).toHaveLength(1);
      expect(f.deleted).toEqual([]);
      const [message] = await getDb(ctx.db)
        .select({ orderMailId: emailTable.orderMailId })
        .from(emailTable)
        .where(
          and(
            eq(emailTable.mailboxId, mailboxId),
            eq(emailTable.messageId, f.source.messageId),
          ),
        );
      expect(message).toEqual({ orderMailId: f.source.id });
    }

    it.each(["current", "historical", "alias"] as const)(
      "keeps an original an independently associated positive Purchase uses (source identity: %s)",
      async (identity) => {
        const f = await fixture();
        const canonicalKey = `gmail:${mailboxId}:${f.source.messageId}`;
        const claimValues = (externalKey: string) => ({
          ledgerPartyId: f.party.id,
          kind: "mail_message",
          externalKey,
          checksum: f.source.rawChecksum,
          firstRunId: f.importRun.id,
          lastRunId: f.importRun.id,
        });
        const [root] = await getDb(ctx.db)
          .insert(importSourceClaim)
          .values(claimValues(canonicalKey))
          .returning();
        if (!root) throw new Error("Synthetic canonical source unavailable");
        let claim = root;
        if (identity !== "current") {
          const [mapped] = await getDb(ctx.db)
            .insert(importSourceClaim)
            .values({
              ...claimValues(
                identity === "historical"
                  ? `gmail:${f.source.messageId}:order:PROTECTED-ORDER`
                  : "synthetic:historical-message-original",
              ),
              canonicalClaimId: root.id,
            })
            .returning();
          if (!mapped) throw new Error("Synthetic mapped source unavailable");
          claim = mapped;
        }
        await acceptSource({
          mail: f.source,
          purchaseId: f.positive.id,
          vendorId: f.seller.id,
          runId: f.importRun.id,
          sourceClaimId: claim.id,
          orderKey: `${f.seller.id}/order/PROTECTED-ORDER`,
        });
        await f.resolve();
        await expectOriginalKept(f);
        expect(await getDb(ctx.db).select().from(acceptedOrders)).toHaveLength(
          1,
        );
        expect(
          await getDb(ctx.db)
            .select({ id: importSourceClaim.id })
            .from(importSourceClaim),
        ).toHaveLength(identity === "current" ? 1 : 2);
      },
    );

    it("preserves the previous prediction before a member settlement appends a resolution", async () => {
      const f = await fixture();
      await updateEmailStateWhere(
        ctx.db,
        {
          classification: "related",
          classificationStage: null,
          classificationReason: null,
          classificationVersion: "synthetic-previous-version",
        },
        eq(emailTable.orderMailId, f.source.id),
      );
      const before = await getDb(ctx.db)
        .select()
        .from(emailClassificationObservation);
      await settleMail(ctx.db, {
        mail: f.source,
        importRunId: null,
        status: "completed",
        classification: "unrelated",
        detail: "Synthetic reviewed marketing",
      });
      const rows = await getDb(ctx.db)
        .select()
        .from(emailClassificationObservation);
      expect(rows).toHaveLength(before.length + 1);
      expect(rows).toEqual(expect.arrayContaining(before));
      expect(
        rows.find(
          (row) =>
            row.stage === null &&
            row.classificationVersion === "synthetic-previous-version",
        ),
      ).toMatchObject({
        checksum: f.source.rawChecksum,
        classification: "related",
        reason: null,
        classificationVersion: "synthetic-previous-version",
        model: null,
      });
      expect(rows.find((row) => row.stage === "resolution")).toMatchObject({
        checksum: f.source.rawChecksum,
        classification: "unrelated",
        reason: "Synthetic reviewed marketing",
        model: null,
      });
    });

    it("retries a disposal lost after disposition, preserving original shell and history while clearing bytes", async () => {
      const f = await fixture();
      const outage = fromPartial<OrderMailAttachmentStorage>({
        delete: async () => {
          throw new Error("Synthetic storage outage");
        },
      });
      await expect(
        resolveMail(
          ctx.db,
          {
            mailboxId,
            messageId: f.source.messageId,
            checksum: f.source.rawChecksum,
            disposition: { kind: "unrelated", reason: "Marketing only" },
          },
          ctx.actor,
          outage,
        ),
      ).rejects.toBeInstanceOf(Error);
      const [retired] = await getDb(ctx.db)
        .select()
        .from(orderMailAttachment)
        .where(eq(orderMailAttachment.orderMailId, f.source.id));
      expect(retired).toMatchObject({
        pendingObjectKey: null,
        pendingDeleteKeys: ["synthetic/private/protected-original"],
        checksum: "c".repeat(64),
      });
      const [cleared] = await getDb(ctx.db)
        .select()
        .from(orderMail)
        .where(eq(orderMail.id, f.source.id));
      expect(cleared).toMatchObject({
        rawChecksum: f.source.rawChecksum,
        content: { bodyText: null, bodyHtml: null },
      });
      expect(f.deleted).toEqual([]);

      await disposeUnrelatedOriginals(ctx.db, f.storage);
      expect(f.deleted).toEqual(["synthetic/private/protected-original"]);
      expect(
        await getDb(ctx.db)
          .select({ id: orderMail.id })
          .from(orderMail)
          .where(eq(orderMail.id, f.source.id)),
      ).toEqual([{ id: f.source.id }]);
      const [shell] = await getDb(ctx.db)
        .select()
        .from(orderMail)
        .where(eq(orderMail.id, f.source.id));
      expect(shell).toMatchObject({
        rawChecksum: f.source.rawChecksum,
        content: { bodyText: null, bodyHtml: null },
      });
      const [attachment] = await getDb(ctx.db)
        .select()
        .from(orderMailAttachment)
        .where(eq(orderMailAttachment.orderMailId, f.source.id));
      expect(attachment).toMatchObject({
        checksum: "c".repeat(64),
        pendingObjectKey: null,
        pendingDeleteKeys: [],
      });

      await expect(f.resolve()).resolves.toEqual({
        mailboxId,
        messageId: f.source.messageId,
        status: "completed",
        disposition: "unrelated",
        purchaseIds: [],
        financialAssociations: [],
      });
    });

    it("keeps an original a reviewed Purchase link still uses", async () => {
      const f = await fixture();
      const [event] = await getDb(ctx.db)
        .insert(orderMailEvent)
        .values({
          orderMailId: f.source.id,
          event: "shipped",
          orderId: "PROTECTED-ORDER",
          sourceKey: "synthetic:reviewed-shipment",
        })
        .returning();
      if (!event) throw new Error("Synthetic event unavailable");
      await seedEmailLinkDecision(ctx.db, {
        eventId: event.id,
        purchaseId: f.positive.id,
        decision: "linked",
        evidenceChecksum: f.source.rawChecksum,
        decidedByUserId: ctx.actor.userId,
      });
      await f.resolve();
      await expectOriginalKept(f);
      expect(
        await getDb(ctx.db).select().from(orderMailCandidateDecision),
      ).toHaveLength(1);
    });
  });

  describe("member transient original fallback", () => {
    it.each(["missing", "unrelated", "cleared"])(
      "refetches the exact member Email with %s retained content without writing a new original",
      async (mode) => {
        const party = await member();
        await connect(mailboxId);
        const source =
          mode === "missing"
            ? null
            : await retainedMailFixture(ctx.db, {
                ledgerPartyId: party.id,
                mailboxId,
                messageId: "fallback-message",
                checksum: "b".repeat(64),
              });
        if (source)
          await updateEmailStateWhere(
            ctx.db,
            {
              classification: mode === "unrelated" ? "unrelated" : "related",
              contentClearedAt: mode === "cleared" ? new Date() : null,
            },
            eq(emailTable.orderMailId, source.id),
          );
        else
          await insertWithShortcode(ctx.db, "email", {
            ledgerPartyId: party.id,
            mailboxId,
            messageId: "fallback-message",
            checksum: "b".repeat(64),
            classification: "unrelated",
            status: "completed",
          });
        const originals = await getDb(ctx.db).select().from(orderMail);
        const emails = await getDb(ctx.db).select().from(emailTable);
        const getMessage = vi.fn<GmailProvider["getMessage"]>(async (id) => ({
          id,
          payload: {
            mimeType: "text/plain",
            body: {
              data: Buffer.from("Fresh synthetic transient body").toString(
                "base64url",
              ),
            },
          },
        }));
        const provider = fromPartial<GmailProvider>({ getMessage });
        vi.spyOn(gmail, "gmailProviderForUser").mockResolvedValue(provider);
        const result = await readMail(
          ctx.db,
          { mailboxId, messageId: "fallback-message" },
          ctx.actor,
        );
        expect(result).toMatchObject({
          boundToRun: false,
          content: { bodyText: "Fresh synthetic transient body" },
        });
        expect(getMessage).toHaveBeenCalledExactlyOnceWith("fallback-message");
        expect(await getDb(ctx.db).select().from(orderMail)).toEqual(originals);
        expect(await getDb(ctx.db).select().from(emailTable)).toEqual(emails);
      },
    );
    it("keeps admitted Run reads on frozen retained bytes without asking Gmail even when metadata is cleared", async () => {
      const party = await member();
      await connect(mailboxId);
      const source = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "frozen-message",
        checksum: "d".repeat(64),
      });
      const owner = await insertWithShortcode(ctx.db, "run", {
        purpose: "mail_import",
        status: "running",
        trigger: "manual",
        ledgerPartyId: party.id,
        actorUserId: ctx.actor.userId,
        actorName: party.name,
        actorEmail: "synthetic@example.test",
        actorLedgerPartyShortcode: party.shortcode,
        actorLedgerPartyName: party.name,
        actorLedgerPartyKind: "member",
        input: mailResearchRunInput.parse({
          kind: "mail_research",
          sources: [{ orderMailId: source.id, checksum: source.rawChecksum }],
        }),
      });
      await getDb(ctx.db)
        .update(emailTable)
        .set({
          runId: owner.id,
          status: "researching",
          contentClearedAt: new Date(),
        })
        .where(eq(emailTable.orderMailId, source.id));
      const provider = vi.spyOn(gmail, "gmailProviderForUser");
      const result = await readMail(
        ctx.db,
        { mailboxId, messageId: source.messageId },
        { ...ctx.actor, runId: owner.id },
      );
      expect(result).toMatchObject({
        boundToRun: true,
        checksum: source.rawChecksum,
        content: source.content,
      });
      expect(provider).not.toHaveBeenCalled();
    });
  });

  describe("a delegated Mail import Run", () => {
    it.each([
      ["cancelled", { status: "failed", failureCode: "user_cancelled" }],
      ["retired", { retiredAt: new Date() }],
      ["deleted", { deletedAt: new Date() }],
    ] as const)(
      "refuses read, resolve and search once it is %s",
      async (_, fence) => {
        const party = await member();
        await connect(mailboxId);
        const mail = await retainedMailFixture(ctx.db, {
          ledgerPartyId: party.id,
          messageId: "fenced-message",
          checksum: "f".repeat(64),
          mailboxId,
        });
        const importRun = await insertWithShortcode(ctx.db, "run", {
          purpose: "mail_import",
          status: "running",
          trigger: "manual",
          ledgerPartyId: party.id,
          actorUserId: ctx.actor.userId,
          actorName: party.name,
          actorEmail: "mail@example.test",
          actorLedgerPartyShortcode: party.shortcode,
          actorLedgerPartyName: party.name,
          actorLedgerPartyKind: "member",
        });
        await getDb(ctx.db)
          .update(run)
          .set({
            input: mailResearchRunInput.parse({
              kind: "mail_research",
              sources: [{ orderMailId: mail.id, checksum: mail.rawChecksum }],
            }),
          })
          .where(eq(run.id, importRun.id));
        await getDb(ctx.db)
          .update(emailTable)
          .set({ runId: importRun.id, status: "researching" })
          .where(eq(emailTable.orderMailId, mail.id));
        await getDb(ctx.db)
          .update(run)
          .set(fence)
          .where(eq(run.id, importRun.id));
        const actor = { ...ctx.actor, runId: importRun.id };
        const providers = vi.spyOn(gmail, "gmailProviderForUser");
        const ref = { mailboxId, messageId: mail.messageId };

        await expect(readMail(ctx.db, ref, actor)).rejects.toThrow(
          /no longer running/,
        );
        await expect(
          resolveMail(
            ctx.db,
            {
              ...ref,
              checksum: mail.rawChecksum,
              disposition: { kind: "unrelated", reason: "Marketing only" },
            },
            actor,
          ),
        ).rejects.toThrow(/no longer running/);
        await expect(
          searchMail(ctx.db, { query: "synthetic" }, actor),
        ).rejects.toThrow(/no longer running/);
        expect(providers).not.toHaveBeenCalled();
        const [message] = await getDb(ctx.db)
          .select({
            classification: emailTable.classification,
            status: emailTable.status,
            orderMailId: emailTable.orderMailId,
          })
          .from(emailTable)
          .where(eq(emailTable.messageId, mail.messageId));
        expect(message).toEqual({
          classification: "related",
          status: "researching",
          orderMailId: mail.id,
        });
      },
    );
  });
});
