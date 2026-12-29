import type { ActorContext } from "@cubby/schemas/context";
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
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
  type VendorId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { mailResolveInput } from "@cubby/schemas/mailbox-research";
import { importWriterInput } from "@cubby/schemas/purchase-import";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import { shipmentEvidence } from "@cubby/schemas/shipment-evidence";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { fromAny, fromPartial } from "@total-typescript/shoehorn";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { appendDecisionFixtures } from "tooling/test/decision-fixtures";
import { seedEmailLinkDecision } from "tooling/test/shared-suggestion-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { emailLinkDecisionHistoryReadForEmail } from "~/domains/email/server/repo/email-decision-sql";
import { readEmailFinancialAssociations } from "~/domains/email/server/repo/email-financial-associations";
import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import {
  readEmailAcceptedSourceOrders,
  readEmailPurchaseAssociations,
} from "~/domains/email/server/repo/email-purchase-associations";
import {
  answeredPurchaseLink,
  assertMemberDistinctForImport,
  assertPurchaseLinkQuestion,
  decideEmailPurchase,
  pendingPurchaseLinkQuestion,
  readPurchaseLinkResolutionHistory,
} from "~/domains/email/server/repo/email-purchase-decision";
import {
  emailPurchaseChoiceBasis,
  readEmailPurchaseLinks,
} from "~/domains/email/server/repo/email-purchase-links";
import { loadEmailImportOutcomes } from "~/domains/email/server/repo/import-outcome";
import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import {
  createPurchaseEventRecord,
  insertPurchaseEventRows,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  readRetainedMail,
  type RetainedMail,
} from "~/domains/mail/server/repo/retained-mail";
import { acceptedOrders } from "~/domains/purchase-money/server/repo/accepted-order-read";
import {
  appendOrderEvidence,
  orderEventKey,
} from "~/domains/purchase-money/server/repo/order-evidence";
import { readSenderAttributions } from "~/domains/purchase-money/server/repo/sender-attribution-read";
import { settleOrderEvidence } from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { deletePurchases } from "~/domains/purchase/server/repo/purchase";
import {
  completeMemberSessionAssignment,
  startMemberSession,
} from "~/domains/run/server/repo/member-session";
import {
  convergeShipmentDeliveriesPage,
  convergeShipmentsPage,
  recordShipmentEvidence,
} from "~/domains/shipment/server/repo/evidence";
import { updateShipmentWhere } from "~/domains/shipment/server/repo/shipment-mutations";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import * as s3 from "~/server/clients/s3";
import { account } from "~/server/db/auth.schema";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import {
  getDb,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  importSourceClaim,
  sourceOrderObservation,
  mailboxCursor,
  email as emailTable,
  emailTrackingRef,
  orderMail,
  purchase,
  orderMailAttachment,
  orderMailEvent,
  run,
  entityIdentity,
  financialAccount,
  financialTransaction,
  financialTransactionAllocation,
  shipment,
  shipmentObservation,
  shipmentObservationCapture,
  expense,
  inventoryEntry,
  runOperation,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { activeEmailPurchaseDecision as orderMailCandidateDecision } from "~/server/testing/email-link.fixtures";

import { loadMailAttachmentOriginal } from "../repo/gmail/attachment-original";
import type { OrderMailAttachmentStorage } from "../repo/gmail/attachment-storage";
import * as gmail from "../repo/gmail/provider";
import type { GmailProvider } from "../repo/gmail/types";
import * as routing from "../service/gmail/triage-model";
import {
  loadMailAssociationsBatch,
  readMail,
  resolveMail,
  searchMail,
} from "./mail-tool";
import {
  importOrderHistory,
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
    await appendDecisionFixtures(
      ctx.db,
      ctx.actor,
      observations.map((observation) => ({
        channel: "assignment",
        kind: "set",
        subject: orderEventKey(observation),
        field: "purchaseId",
        value: input.purchaseId,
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
    const retired = packages.find(
      ({ trackingNumber }) => trackingNumber === "SYN-PARCEL-B",
    );
    expect(retired).toBeDefined();
    await getDb(ctx.db)
      .update(shipment)
      .set({ deletedAt: new Date() })
      .where(eq(shipment.id, retired!.id));
    await expect(resolveMail(ctx.db, input, ctx.actor)).rejects.toThrow(
      /source package was retired/,
    );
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
    const resolveRefund = async (
      retained: Awaited<ReturnType<typeof source>>,
      purchaseIds: string[],
      withSettlement: boolean,
      actor: ActorContext = ctx.actor,
    ) =>
      resolveMail(
        ctx.db,
        mailResolveInput.parse({
          mailboxId,
          messageId: retained.messageId,
          checksum: retained.rawChecksum,
          ...(actor.channel === "mcp"
            ? {
                _runExecution: { operationId: "synthetic-review-refund" },
                expected: (
                  await readMail(
                    ctx.db,
                    {
                      mailboxId,
                      messageId: retained.messageId,
                    },
                    actor,
                  )
                ).state,
              }
            : {}),
          disposition: {
            kind: "linked",
            event: "refunded",
            purchaseIds,
            ...(withSettlement ? { settlement } : {}),
          },
        }),
        actor,
      );
    const [first, second] = purchases.map((row) => row.shortcode);
    if (!first || !second) throw new Error("Synthetic Purchases missing");

    const reviewedFirst = await source("reviewed-then-extended");
    const session = {
      ...ctx.actor,
      channel: "mcp" as const,
      agentId: "member-session:synthetic-refund",
      oauthClientId: "synthetic-refund",
    };
    // System and delegated Pi actors remain refused for refund account mappings.
    await expect(
      resolveRefund(reviewedFirst, [first], true, {
        ...session,
        agentId: "pi:synthetic-refund",
      }),
    ).rejects.toMatchObject({
      reason: "MAIL_REQUEST_REFUSED",
      message: expect.stringContaining("member's review"),
    });
    // Mismatched allocations remain refused even for an authenticated member MCP session.
    await expect(
      resolveRefund(reviewedFirst, [second], true, session),
    ).rejects.toThrow("explain exactly the reviewed Purchases");
    const refundHistory = () =>
      getDb(ctx.db)
        .select()
        .from(decision)
        .where(
          and(
            eq(decision.subject, `email:${reviewedFirst.emailId}`),
            eq(
              decision.field,
              `financial:${reviewedFirst.rawChecksum}:${refund.id}`,
            ),
          ),
        );
    expect(await refundHistory()).toEqual([]);
    // Authenticated member MCP session succeeds on provenance-only refund mapping when posted legs & allocations match.
    await expect(
      resolveRefund(reviewedFirst, [first], true, session),
    ).resolves.toMatchObject({
      status: "completed",
      purchaseIds: [first],
    });
    expect(await refundHistory()).toEqual([
      expect.objectContaining({
        actorKind: "agent",
        value: expect.objectContaining({
          sourceAccountLabel: "Account ending 11111",
        }),
      }),
    ]);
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
      await import("~/domains/financial-transaction/server/repo/purchase-event-mutations");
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
    const { removePurchases } =
      await import("~/domains/purchase/server/repo/purchase");
    // Detach live spend before deleting the Purchase (Purchase delete blocks while live expenses remain).
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { purchaseId: null },
      eq(expense.purchaseId, predecessor.id),
      ctx.actor,
    );
    // Persisted predecessor deletions ran the policy without recording rejection.
    await withMoneyLock(ctx.db, (database) =>
      removePurchases(database, [predecessor.id], ctx.actor),
    );

    await settleOrderEvidence(ctx.db, [beforeRemoval], { actor: ctx.actor });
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
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { purchaseId: null },
      eq(expense.id, spending[0]!.id),
      ctx.actor,
    );
    await deletePurchases(ctx.db, [replacement], ctx.actor);
    await settleOrderEvidence(ctx.db, [beforeRemoval], { actor: ctx.actor });
    const again = await importOrder("deleted-import-third");
    expect([deleted, replacement]).not.toContain(again);
    expect(await readSpending()).toEqual(spending);
    expect(
      (await readMail(ctx.db, readInput, ctx.actor)).acceptedSourceOrders,
    ).toHaveLength(3);
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { purchaseId: null },
      eq(expense.id, spending[0]!.id),
      ctx.actor,
    );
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
  });

  describe("search", () => {
    async function fixture() {
      const party = await member();
      await connect(mailboxId);
      // Pi searches under its Mail import Run; classification spends against it.
      const importRun = await insertWithShortcode(ctx.db, "run", {
        purpose: "mail_import",
        coordinatorModel: coordinatorModelFor("mail_import"),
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

    it.each([
      "signed page",
      "accepted receipt",
      "member's order number",
      "another total",
      "a sister store's same number",
      "unconfirmed order number",
      "reused order number",
    ])(
      "checks %s against an exact order wait without a prior agent link",
      async (proof) => {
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
          bodyText:
            "Order SYN-LINK-41 confirmation.\nRefund $3.00\nOrder total: $12.00",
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
        const account = await insertWithShortcode(ctx.db, "vendorAccount", {
          vendorId: vendor.id,
          ledgerPartyId: party.id,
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
              category: "member_decision",
              question: "purchase_link",
              waitingOn: {
                kind: "order",
                orderId: "SYN-LINK-41",
                vendorId: vendor.shortcode,
              },
              reason: "Only nearby statement entries are available.",
            },
            _runExecution: { operationId: "held:question" },
          },
          agentActor,
        );
        const target =
          proof === "accepted receipt" || proof === "reused order number"
            ? (
                await importOrderHistory(ctx.db, ctx.actor, {
                  ledgerPartyId: party.id,
                  vendorAccountId: account.id,
                  orderId: "SYN-LINK-41",
                  orderedAt:
                    proof === "reused order number"
                      ? "2025-09-01"
                      : "2026-09-01",
                  revision: "b",
                  lines: [{ title: "Synthetic pen", amount: 12 }],
                })
              )?.purchaseId
            : (
                await createPurchaseEventRecord(ctx.db, "purchase", {
                  vendorId: vendor.id,
                  date: "2026-09-01",
                  vendorAccountId: account.id,
                  orderId: "SYN-LINK-41",
                })
              ).shortcode;
        if (!target) throw new Error("Missing synthetic order");
        const [row] = await getDb(ctx.db)
          .update(purchase)
          .set({ statedTotal: proof === "another total" ? 1300n : 1200n })
          .where(eq(purchase.shortcode, target))
          .returning({ id: purchase.id });
        if (
          proof === "member's order number" ||
          proof === "another total" ||
          proof === "a sister store's same number"
        )
          await appendDecisionFixtures(ctx.db, ctx.actor, [
            {
              channel: "assignment",
              kind: "set",
              subject: `purchase:${row!.id}`,
              field: "orderId",
              value: "SYN-LINK-41",
            },
          ]);
        if (proof === "a sister store's same number") {
          const sister = await insertWithShortcode(ctx.db, "vendor", {
            name: "Synthetic subscription seller books",
            website: "https://shop.example",
          });
          await createPurchaseEventRecord(ctx.db, "purchase", {
            vendorId: sister.id,
            orderId: "SYN-LINK-41",
          });
        }
        const refused = ![
          "signed page",
          "accepted receipt",
          "member's order number",
        ].includes(proof);
        expect(
          await answeredPurchaseLink(ctx.db, source, vendor.id, [
            "SYN-LINK-41",
          ]),
        ).toBe(refused || proof === "signed page" ? null : row!.id);
        const held = await readMail(ctx.db, ref, ctx.actor);
        const link = (quote?: string) =>
          resolveMail(
            ctx.db,
            {
              ...ref,
              checksum: source.rawChecksum,
              expected: held.state!,
              disposition: {
                kind: "linked",
                event: "confirmation",
                purchaseIds: [target],
                purchaser: !quote
                  ? undefined
                  : {
                      kind: "authenticated_account",
                      url: "https://shop.example/orders",
                      quote,
                    },
              },
              _runExecution: { operationId: "held:link" },
            },
            agentActor,
          );
        await expect(link("Order #SYN-LINK-410")).rejects.toThrow(
          /same-original/,
        );
        const result = await link(
          proof === "signed page" ? "Order #SYN-LINK-41" : undefined,
        ).then(
          () => "linked",
          (error: unknown) =>
            error instanceof Error ? error.message : String(error),
        );
        expect(result).toMatch(refused ? /same-original/ : /^linked$/);
        expect((await readMail(ctx.db, ref, ctx.actor)).purchaseIds).toEqual(
          refused ? [] : [target],
        );
        if (proof !== "member's order number") return;
        // The member undoes it like any other link.
        const [email] = await getDb(ctx.db)
          .select({ id: emailTable.id, shortcode: emailTable.shortcode })
          .from(emailTable)
          .where(eq(emailTable.id, source.emailId));
        const [choice] = (
          await readEmailPurchaseLinks(ctx.db, [email!.id], null)
        ).get(email!.id)!;
        await decideEmailPurchase(
          ctx.db,
          emailPurchaseDecisionInput.parse({
            id: email!.shortcode,
            purchaseId: target,
            choiceBasis: choice!.choiceBasis,
            expectedChecksum: source.rawChecksum,
            decision: "dismissed",
          }),
          ctx.actor,
        );
        expect((await readMail(ctx.db, ref, ctx.actor)).purchaseIds).toEqual(
          [],
        );
      },
    );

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
            waitingOn: {
              kind: "order",
              orderId: "SYN-LINK-41",
              vendorId: null,
            },
            reason:
              "A same-total statement Purchase may be this order or another subscription.",
          },
          _runExecution: { operationId: "ambiguous-link:initial-wait" },
        },
        agentActor,
      );
      // The order's own arrival can reopen it.
      expect(
        (await loadEmailImportOutcomes(ctx.db, [{ id: source.emailId }])).get(
          source.emailId,
        ),
      ).toMatchObject({
        category: "identity_ambiguity",
        waitingOn: { kind: "order", orderId: "SYN-LINK-41" },
      });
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
      const pending = (checksum = source.rawChecksum) =>
        pendingPurchaseLinkQuestion(ctx.db, source.emailId, checksum);
      expect(await pending()).toBe(true);
      expect(await pending("different-checksum")).toBe(false);
      const memberSession = await startMemberSession(ctx.db, ctx.actor, [
        identity.shortcode,
      ]);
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
      expect(await pending()).toBe(false);
      const readLinkHistory = () =>
        readPurchaseLinkResolutionHistory(ctx.db, source, {
          kind: "unresolved",
          category: "identity_ambiguity",
          question: "purchase_link",
          reason: "Review the synthetic Purchase link.",
        });
      const historyBeforeReopen = await readLinkHistory();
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
      const [linkedOutcome, questionOutcome, ...earlier] = historyBeforeReopen;
      if (!linkedOutcome || !questionOutcome)
        throw new Error("Synthetic link and question receipts are missing");
      await expect(
        assertPurchaseLinkQuestion(ctx.db, {
          mail: source,
          purchaseIds: [target.id],
          memberSessionReceipt: true,
          history: [
            linkedOutcome,
            {
              ...questionOutcome,
              timestampMicros: linkedOutcome.timestampMicros,
            },
            ...earlier,
          ],
        }),
      ).rejects.toMatchObject({ reason: "MAIL_MEMBER_DECISION_REQUIRED" });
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
      const history = (await readLinkHistory()).map((entry) => ({
        judgment: entry.judgment,
        producer: entry.producer?.kind,
        purpose: entry.purpose,
      }));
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
      /** The member's choice about the newest link of this Email to it. */
      const choose = async (choice: "linked" | "distinct") => {
        const links = emailLinkDecisionHistoryReadForEmail(
          sql`${source.emailId}::uuid`,
        );
        const [link] = await getDb(ctx.db)
          .select()
          .from(links)
          .where(eq(links.purchaseId, target.id))
          .orderBy(desc(links.createdAt), desc(links.id));
        return emailPurchaseDecisionInput.parse({
          id: parseShortcodeFor("email", identity.shortcode!),
          purchaseId: target.shortcode,
          expectedChecksum: source.rawChecksum,
          choiceBasis: emailPurchaseChoiceBasis({
            emailId: source.emailId,
            purchaseId: target.id,
            eventId: link!.eventId,
            decisionId: link!.id,
          }),
          decision: choice,
        });
      };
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

      await decideEmailPurchase(ctx.db, await choose("distinct"), ctx.actor);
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
      const relink = await choose("linked");
      await decideEmailPurchase(ctx.db, relink, ctx.actor);
      expect((await readMail(ctx.db, ref, ctx.actor)).purchaseIds).toEqual([
        target.shortcode,
      ]);
      await expect(
        decideEmailPurchase(
          ctx.db,
          { ...relink, decision: "distinct" },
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
      const session = await startMemberSession(ctx.db, ctx.actor, [
        identity.shortcode,
      ]);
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

    it("names the Run holding a match", async () => {
      const f = await fixture();
      const first = await searchMail(ctx.db, f.input, f.actor);
      expect(first).toMatchObject({
        status: "ok",
        retryableMessageIds: [],
        messages: [{ messageId: "synthetic-first", heldBy: null }],
      });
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
        coordinatorModel: coordinatorModelFor("mail_import"),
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
            contentObjectKey: orderMail.contentObjectKey,
            hasRetainedText: orderMail.hasRetainedText,
            hasRetainedBody: orderMail.hasRetainedBody,
          })
          .from(orderMail)
          .where(eq(orderMail.id, first.id)),
      ).toMatchObject([
        {
          id: first.id,
          checksum: first.rawChecksum,
          contentObjectKey: null,
          hasRetainedText: false,
          hasRetainedBody: false,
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

    it("explains why retained attachments prevent standalone shipment settlement", async () => {
      const { mail } = await fixture();
      const session = {
        ...ctx.actor,
        oauthClientId: "synthetic-session",
        agentId: "member-session:synthetic-session",
      };
      const shipment = await insertWithShortcode(ctx.db, "shipment", {
        name: "Synthetic package",
      });
      const ref = { mailboxId, messageId: mail.messageId };
      const { state } = await readMail(ctx.db, ref, session);
      await expect(
        resolveMail(
          ctx.db,
          {
            ...ref,
            checksum: mail.rawChecksum,
            expected: state,
            _runExecution: { operationId: "session:attachment" },
            disposition: { kind: "shipment", shipmentId: shipment.shortcode },
          },
          session,
        ),
      ).rejects.toThrow(/retained attachments/);
      expect((await readMail(ctx.db, ref, session)).state).toEqual(state);
    });

    it("reads retained Email while another transaction holds a share lock", async () => {
      const { mail } = await fixture();

      await withTransaction(ctx.db, async (holder) => {
        const held = await holder
          .select({ id: emailTable.id })
          .from(emailTable)
          .where(eq(emailTable.id, mail.emailId))
          .for("share");
        expect(held).toEqual([{ id: mail.emailId }]);

        await withTransactionDatabase(ctx.db, async (reader) => {
          await getDb(reader).execute(sql`SET LOCAL lock_timeout = '1s'`);
          await expect(
            readMail(
              reader,
              { mailboxId, messageId: mail.messageId },
              ctx.actor,
            ),
          ).resolves.toMatchObject({
            messageId: mail.messageId,
            checksum: mail.rawChecksum,
          });
        });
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
        coordinatorModel: coordinatorModelFor("mail_import"),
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

    it("requires the current Email state for a new resolution after disposal", async () => {
      const f = await fixture();
      await getDb(ctx.db)
        .update(emailTable)
        .set({
          status: "completed",
          classification: "unrelated",
          orderMailId: null,
          contentClearedAt: new Date(),
        })
        .where(eq(emailTable.id, f.source.emailId));
      await expect(
        resolveMail(
          ctx.db,
          {
            mailboxId,
            messageId: f.source.messageId,
            checksum: f.source.rawChecksum,
            expected: {
              status: "pending",
              outcome: null,
              runId: null,
              revision: null,
            },
            _runExecution: { operationId: "synthetic-stale-disposed" },
            disposition: {
              kind: "unrelated",
              reason: "Synthetic stale judgment",
            },
          },
          ctx.actor,
          f.storage,
        ),
      ).rejects.toMatchObject({ reason: "MAIL_EVIDENCE_STALE" });
      expect(f.deleted).toEqual([]);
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

  describe("a delegated Mail import Run", () => {
    it.each([
      ["cancelled", { status: "cancelled", failureCode: "user_cancelled" }],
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
          coordinatorModel: coordinatorModelFor("mail_import"),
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

  describe("order-independent Shipment convergence", () => {
    const lifecyclePacket = (number: string) =>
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
            kind: "in_transit",
            timeBasis: "stated_event",
            time: { kind: "date", value: "2026-10-20" },
            rawStatus: "In transit",
            location: null,
            carrierId: null,
            carrierName: "Synthetic Lifecycle Carrier",
            trackingNumber: number,
          },
        ],
      });
    const shortcodeOf = async (mail: RetainedMail) =>
      (
        await getDb(ctx.db)
          .select({ shortcode: emailTable.shortcode })
          .from(emailTable)
          .where(eq(emailTable.orderMailId, mail.id))
      )[0]!.shortcode;

    // The merchant's delivered notice resolves before any box exists; the
    // shipping notice that later creates the Purchase's only box records it.
    it("records a delivered Email resolved before its Shipment, once, without recursion", async () => {
      const party = await member();
      const vendor = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Late Box Shop",
      });
      const target = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
        orderId: "SYN-LATE-201",
      });
      const delivered = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "late-box-delivered",
        checksum: "a".repeat(64),
        subject: "Your order SYN-LATE-201 was delivered",
        bodyText: "Order SYN-LATE-201 was delivered.",
      });
      await resolveMail(
        ctx.db,
        mailResolveInput.parse({
          mailboxId,
          messageId: delivered.messageId,
          checksum: delivered.rawChecksum,
          disposition: {
            kind: "linked",
            event: "delivered",
            purchaseIds: [target.shortcode],
          },
        }),
        ctx.actor,
      );
      expect(await getDb(ctx.db).select().from(shipment)).toEqual([]);

      const shipped = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "late-box-shipped",
        checksum: "b".repeat(64),
        bodyText: "Order SYN-LATE-201 shipped: SYN-LATE-BOX.",
      });
      const shippedInput = mailResolveInput.parse({
        mailboxId,
        messageId: shipped.messageId,
        checksum: shipped.rawChecksum,
        disposition: {
          kind: "linked",
          event: "shipped",
          purchaseIds: [target.shortcode],
          shipments: [
            {
              purchaseId: target.shortcode,
              shipments: [lifecyclePacket("SYN-LATE-BOX")],
            },
          ],
        },
      });
      await resolveMail(ctx.db, shippedInput, ctx.actor);

      const deliveredKey = `${await shortcodeOf(delivered)}:delivered`;
      const observed = async () =>
        (await getDb(ctx.db).select().from(shipmentObservation)).map((row) => ({
          kind: row.event.kind,
          sourceEventKey: row.sourceEventKey,
        }));
      expect(
        (await observed()).sort((a, b) => a.kind.localeCompare(b.kind)),
      ).toEqual([
        { kind: "delivered", sourceEventKey: deliveredKey },
        { kind: "in_transit", sourceEventKey: null },
      ]);

      // Replaying either side and the catch-up sweep records nothing new.
      await resolveMail(ctx.db, shippedInput, ctx.actor);
      expect((await convergeShipmentsPage(ctx.db, null)).after).toBeNull();
      expect(await convergeShipmentDeliveriesPage(ctx.db, null)).toBeNull();
      expect(await observed()).toHaveLength(2);
      const [box] = await getDb(ctx.db).select().from(shipment);
      expect(box?.purchaseId).toBe(target.id);
    });

    // Linking pages only unlinked, unreviewed Shipments, then delivery
    // convergence pages live linked Shipments until its cursor ends: settled
    // linked boxes never stop the walk from recording a lost delivery again.
    it("walks shipment linking and delivery convergence to completion and records a lost delivered Email", async () => {
      const party = await member();
      const vendor = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Narrow Walk Shop",
      });
      const target = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
        orderId: "SYN-WALK-401",
      });
      const delivered = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "walk-delivered",
        checksum: "a".repeat(64),
        subject: "Your order SYN-WALK-401 was delivered",
        bodyText: "Order SYN-WALK-401 was delivered.",
      });
      await resolveMail(
        ctx.db,
        mailResolveInput.parse({
          mailboxId,
          messageId: delivered.messageId,
          checksum: delivered.rawChecksum,
          disposition: {
            kind: "linked",
            event: "delivered",
            purchaseIds: [target.shortcode],
          },
        }),
        ctx.actor,
      );
      const shipped = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "walk-shipped",
        checksum: "b".repeat(64),
        bodyText: "Order SYN-WALK-401 shipped: SYN-WALK-BOX.",
      });
      await resolveMail(
        ctx.db,
        mailResolveInput.parse({
          mailboxId,
          messageId: shipped.messageId,
          checksum: shipped.rawChecksum,
          disposition: {
            kind: "linked",
            event: "shipped",
            purchaseIds: [target.shortcode],
            shipments: [
              {
                purchaseId: target.shortcode,
                shipments: [lifecyclePacket("SYN-WALK-BOX")],
              },
            ],
          },
        }),
        ctx.actor,
      );
      const deliveredKey = `${await shortcodeOf(delivered)}:delivered`;
      const recorded = async () =>
        (
          await getDb(ctx.db)
            .select({ id: shipmentObservation.id })
            .from(shipmentObservation)
            .where(eq(shipmentObservation.sourceEventKey, deliveredKey))
        ).length;
      expect(await recorded()).toBe(1);
      // Losing the recorded delivery leaves the Email pending again.
      const lost = getDb(ctx.db)
        .select({ id: shipmentObservation.id })
        .from(shipmentObservation)
        .where(eq(shipmentObservation.sourceEventKey, deliveredKey));
      await getDb(ctx.db)
        .delete(shipmentObservationCapture)
        .where(inArray(shipmentObservationCapture.observationId, lost));
      await getDb(ctx.db)
        .delete(shipmentObservation)
        .where(eq(shipmentObservation.sourceEventKey, deliveredKey));
      expect(await recorded()).toBe(0);
      // Fifty settled linked boxes of another Purchase and one loose box.
      const settled = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
        orderId: "SYN-WALK-402",
      });
      for (let index = 0; index < 50; index++)
        await insertWithShortcode(ctx.db, "shipment", {
          name: `Synthetic settled box ${index + 1}`,
          purchaseId: settled.id,
        });
      await insertWithShortcode(ctx.db, "shipment", {
        name: "Synthetic loose box",
      });
      // Linking sees only the single loose box (1 short page) and records no
      // deliveries; delivery convergence then walks every linked box to null
      // and restores the lost delivery despite the 50 settled linked boxes.
      const { after: linkAfter } = await convergeShipmentsPage(ctx.db, null);
      expect(linkAfter).toBeNull();
      expect(await recorded()).toBe(0);

      let deliveryAfter = await convergeShipmentDeliveriesPage(ctx.db, null);
      let deliveryPages = 1;
      while (deliveryAfter !== null) {
        deliveryAfter = await convergeShipmentDeliveriesPage(
          ctx.db,
          deliveryAfter,
        );
        deliveryPages += 1;
        expect(deliveryPages).toBeLessThanOrEqual(5);
      }
      expect(deliveryAfter).toBeNull();
      expect(deliveryPages).toBe(2);
      expect(await recorded()).toBe(1);
    });

    // A carrier notice's box names the carrier's `W…` reference while the
    // Purchase holds the merchant's `B…` order: the merchant Email printing
    // the same tracking number bridges them.
    it("links a carrier box to the Purchase a tracking-linked Email names across order prefixes", async () => {
      const party = await member();
      const vendor = await insertWithShortcode(ctx.db, "vendor", {
        name: "Synthetic Prefix Shop",
      });
      const target = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
        orderId: "B-SYN-301",
      });
      const carrier = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "prefix-carrier-notice",
        checksum: "c".repeat(64),
        sender: "Synthetic Carrier <notify@carrier.example>",
        bodyText: "Package SYN-PREFIX-BOX is in transit.",
        receivedAt: new Date(),
      });
      const recorded = await recordShipmentEvidence(
        ctx.db,
        {
          source: {
            kind: "email",
            emailId: parseShortcodeFor("email", await shortcodeOf(carrier)),
            checksum: carrier.rawChecksum,
          },
          purchaseId: null,
          shipments: [lifecyclePacket("SYN-PREFIX-BOX")],
        },
        ctx.actor,
      );
      const code = recorded.shipmentIds[0]!;
      await updateShipmentWhere(
        ctx.db,
        { orderId: "W-SYN-301" },
        eq(shipment.shortcode, code),
      );
      const merchant = await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        mailboxId,
        messageId: "prefix-merchant-notice",
        checksum: "e".repeat(64),
        bodyText: "Order B-SYN-301 shipped with tracking SYN-PREFIX-BOX.",
        receivedAt: new Date(),
      });
      await resolveMail(
        ctx.db,
        mailResolveInput.parse({
          mailboxId,
          messageId: merchant.messageId,
          checksum: merchant.rawChecksum,
          disposition: {
            kind: "linked",
            event: "shipped",
            purchaseIds: [target.shortcode],
          },
        }),
        ctx.actor,
      );
      // Synthetic numbers carry no carrier format, so state the printed key
      // and its normalized EmailTrackingRef row (as mail-rule-evidence writes).
      const updatedEmails = await getDb(ctx.db)
        .update(emailTable)
        .set({ trackingKeys: [{ carrier: null, number: "SYN-PREFIX-BOX" }] })
        .where(eq(emailTable.orderMailId, merchant.id))
        .returning({ id: emailTable.id });
      await getDb(ctx.db)
        .insert(emailTrackingRef)
        .values(
          updatedEmails.map((row) => ({
            emailId: row.id,
            normalizedNumber: "SYN-PREFIX-BOX"
              .replace(/[^A-Za-z0-9]/g, "")
              .toUpperCase(),
            carrier: null,
          })),
        )
        .onConflictDoNothing();
      const read = async () =>
        (
          await getDb(ctx.db)
            .select({
              purchaseId: shipment.purchaseId,
              orderId: shipment.orderId,
            })
            .from(shipment)
            .where(eq(shipment.shortcode, code))
        )[0];
      expect(await read()).toEqual({ purchaseId: null, orderId: "W-SYN-301" });
      await convergeShipmentsPage(ctx.db, null);
      expect(await read()).toEqual({
        purchaseId: target.id,
        orderId: "W-SYN-301",
      });
    });
  });

  describe("batched mail associations and read query budget", () => {
    it("loads state, holder, purchase links, accepted orders and financial links in one SQL query with exact parity", async () => {
      const world = await memberImportWorld(ctx.db, ctx.actor);
      const mailboxId = "synthetic-batch-mailbox";
      const first = await retainedMailFixture(ctx.db, {
        ledgerPartyId: world.party.id,
        mailboxId,
        messageId: "synthetic-batch-1",
        checksum: "1".repeat(64),
        bodyText: "Synthetic order SYN-BATCH-1 for 19.99.",
        receivedAt: new Date("2026-09-05T12:00:00Z"),
      });
      const second = await retainedMailFixture(ctx.db, {
        ledgerPartyId: world.party.id,
        mailboxId,
        messageId: "synthetic-batch-2",
        checksum: "2".repeat(64),
        bodyText: "Synthetic shipping update for SYN-BATCH-1.",
        receivedAt: new Date("2026-09-06T12:00:00Z"),
      });
      const { committed } = await memberImport(ctx.db, ctx.actor, {
        key: "synthetic-batch-import",
        orders: [
          {
            stableOrderId: "synthetic-batch-import",
            vendorId: world.vendor.shortcode,
            source: mailSource(first),
            extraction: {
              status: "ready",
              candidate: {
                orderId: "SYN-BATCH-1",
                orderedAt: "2026-09-05T12:00:00Z",
                merchant: world.vendor.name,
                currency: "USD",
                printedGrandTotal: 19.99,
                lines: [
                  {
                    title: "Synthetic widget",
                    amount: 19.99,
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
      const linkedPurchaseId = committed.items[0]!.purchaseId!;
      await resolveMail(
        ctx.db,
        mailResolveInput.parse({
          mailboxId,
          messageId: second.messageId,
          checksum: second.rawChecksum,
          disposition: {
            kind: "linked",
            event: "shipped",
            purchaseIds: [linkedPurchaseId],
          },
        }),
        ctx.actor,
      );

      const firstId = parseEntityId("email", first.emailId);
      const secondId = parseEntityId("email", second.emailId);

      const singleBatch = await withDatabaseOperationMetrics(
        async (metrics) => ({
          map: await loadMailAssociationsBatch(ctx.db, [firstId]),
          queryCount: metrics.queryCount,
        }),
      );
      expect(singleBatch.queryCount).toBe(1);

      const multiBatch = await withDatabaseOperationMetrics(
        async (metrics) => ({
          map: await loadMailAssociationsBatch(ctx.db, [firstId, secondId]),
          queryCount: metrics.queryCount,
        }),
      );
      expect(multiBatch.queryCount).toBe(1);
      expect(multiBatch.map.size).toBe(2);

      // Exact output parity against the legacy per-table helpers.
      for (const emailId of [firstId, secondId]) {
        const [purchases, acceptedOrders, financial, outcomes] =
          await Promise.all([
            readEmailPurchaseAssociations(ctx.db, emailId),
            readEmailAcceptedSourceOrders(ctx.db, emailId),
            readEmailFinancialAssociations(ctx.db, emailId),
            loadEmailImportOutcomes(ctx.db, [{ id: emailId }]),
          ]);
        const summary = multiBatch.map.get(emailId);
        expect(summary).toBeDefined();
        expect(summary?.purchaseIds).toEqual(
          purchases.map((row) => row.shortcode),
        );
        expect(summary?.purchaseAssociations).toEqual(
          purchases.map((row) => ({
            purchaseId: row.shortcode,
            purchaseDeleted: row.purchaseDeleted,
            kind: row.kind,
          })),
        );
        expect(summary?.acceptedSourceOrders).toEqual(acceptedOrders);
        expect(summary?.financialAssociations).toEqual(financial);
        expect(summary?.state.outcome).toBe(
          outcomes.get(emailId)?.outcome ?? null,
        );
      }

      // Full readMail stays well under the legacy 15-statement (13 SELECT + tx) storm.
      const measuredRead = await withDatabaseOperationMetrics(
        async (metrics) => ({
          read: await readMail(
            ctx.db,
            { mailboxId, messageId: first.messageId },
            ctx.actor,
          ),
          queryCount: metrics.queryCount,
        }),
      );
      expect(measuredRead.read.purchaseIds).toEqual([linkedPurchaseId]);
      expect(measuredRead.read.acceptedSourceOrders).toHaveLength(1);
      expect(measuredRead.queryCount).toBeLessThanOrEqual(7);
    });
  });
});
