import { runRepairWrite } from "@cubby/schemas/browser-repair";
import { buildActorContext } from "@cubby/schemas/context";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import type { investigationMailSearchInput } from "@cubby/schemas/purchase-agent-services";
import {
  preparePurchaseImportOut,
  commitPurchaseImportOut,
} from "@cubby/schemas/purchase-import";
import { mailResearchRunInput } from "@cubby/schemas/run-fields";
import { testUserId } from "@cubby/schemas/testing";
import { and, eq, isNull, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { productionOrderMailContentStorage } from "~/domains/mail/server/repo/order-mail-content-storage";
import {
  readMail,
  searchMail,
} from "~/domains/purchase-import/server/operations/mail-tool";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import * as gmail from "~/domains/purchase-import/server/repo/gmail/provider";
import type { GmailMessage } from "~/domains/purchase-import/server/repo/gmail/types";
import { readMailAttemptRecovery } from "~/domains/purchase-import/server/repo/mail-attempts";
import {
  readMailImportSettings,
  setHouseholdReceiptLookup,
} from "~/domains/purchase-import/server/repo/mail-import-settings";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import { previewImportUndo } from "~/domains/purchase-import/server/repo/undo-import";
import { ingestGmailMessages } from "~/domains/purchase-import/server/service/gmail/ingest";
import { reconcilePurchaseOrder } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import { loadPurchaseRepairContext } from "~/domains/retailer-capture/server/operations/browser-repair";
import { itemizePurchase } from "~/domains/retailer-capture/server/operations/itemize-purchase";
import {
  claim,
  DAY,
  ORDER,
  pageText,
  readingOf,
  receiptMailFixture,
} from "~/domains/retailer-capture/server/operations/itemize-purchase.fixtures";
import { storeOlderRepair } from "~/domains/retailer-capture/server/operations/older-repair.fixtures";
import { unattendedEnabled } from "~/domains/retailer-capture/server/repo/itemization-switch";
import { orderMemoryKey } from "~/domains/retailer-capture/server/repo/order-memory";
import { readUndoableWrites } from "~/domains/retailer-capture/server/repo/repair-writes";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { mapShopOrder } from "~/domains/shop/server/policy/order";
import { shopOrderFixture } from "~/domains/shop/server/policy/order.fixtures";
import { GMAIL_READONLY_SCOPE } from "~/lib/google-auth-constants";
import { account } from "~/server/db/auth.schema";
import { browserOrderLocator } from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import {
  email,
  expense,
  financialAccount,
  financialTransactionAllocation,
  orderMail,
  orderMailEvent,
  purchase,
  purchasePaymentEvidence,
  run,
  runOperation,
  shipment,
  shopOrder,
  sourceOrderObservation,
  vendorAccount,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  executionFor,
  investigationCalls,
  investigationFixture,
  plainMailPart,
  receiptCandidate,
  receiptCommit,
  receiptPreparation,
  RECEIPT_TIME,
  syntheticAgent,
  syntheticGmail,
} from "./investigation.fixtures";

const TRACKING = "1Z999AA10123456784";

function storeReceiptMessage(
  id: string,
  subject: string,
  text: string,
  {
    sender = "Synthetic store",
    to,
    authenticated = true,
    mailbox = "orders",
    domain = "mail.store.example",
  }: {
    sender?: string;
    to?: string;
    authenticated?: boolean;
    mailbox?: string;
    domain?: string;
  } = {},
): GmailMessage {
  return {
    id,
    internalDate: String(Date.parse(RECEIPT_TIME)),
    payload: {
      ...plainMailPart(text),
      headers: [
        { name: "From", value: `${sender} <${mailbox}@${domain}>` },
        ...(to === undefined ? [] : [{ name: "To", value: to }]),
        { name: "Subject", value: subject },
        {
          name: "Authentication-Results",
          value: `mx.google.com; dmarc=${authenticated ? "pass" : "fail"} header.from=store.example`,
        },
      ],
    },
  };
}

describe("one-off investigation receipts", () => {
  const ctx = withTestDb();
  const {
    q,
    household,
    runRow,
    bankPurchase,
    stateOf,
    applied,
    undo,
    lines,
    ITEMS,
    repairRun,
    actorRow,
    addMember,
    memberMcp,
    agentHost,
    connectMailbox,
    classifyReceipt,
    livePurchases,
    seedReceiptCharge,
    startInvestigation,
  } = investigationFixture(ctx);

  afterEach(() => vi.restoreAllMocks());

  const shopEvidenceCases = new Map<
    string,
    {
      partial?: boolean;
      cancelled?: boolean;
      refunded?: boolean;
      differentPrice?: boolean;
      malformedItem?: boolean;
      blocked?: boolean;
    }
  >([
    ["Shop cancelled", { cancelled: true, blocked: true }],
    ["Shop refunded", { refunded: true, blocked: true }],
    [
      "partial Shop cancelled",
      { partial: true, cancelled: true, blocked: true },
    ],
    ["partial Shop refunded", { partial: true, refunded: true, blocked: true }],
    [
      "partial Shop priced-item conflict",
      { partial: true, differentPrice: true, blocked: true },
    ],
    [
      "partial Shop priced-item conflict beside a malformed item",
      {
        partial: true,
        differentPrice: true,
        malformedItem: true,
        blocked: true,
      },
    ],
    ["partial Shop priced items agree", { partial: true }],
  ]);
  type LaterShopCase = {
    competing?: boolean;
    independent?: boolean;
    printed?: boolean;
    duplicate?: boolean;
    anchored?: boolean;
  };
  const laterShopCases = new Map<string, LaterShopCase>([
    ["reuse Shop with later charge", {}],
    ["book Shop with later competing charge", { competing: true }],
    [
      "reuse Shop with later independent payment evidence",
      { independent: true },
    ],
    ["reuse Shop with later printed-card match", { printed: true }],
    [
      "reuse Shop with later duplicate printed-card matches",
      { printed: true, duplicate: true },
    ],
    ["reuse Shop with later charge naming the order", { anchored: true }],
  ]);
  const laterChangeCases = new Map([
    ["book Shop with later shipment", "shipment"],
    ["reuse Shop with later shipment", "shipment"],
    ["book Shop with later order link", "order link"],
    ["reuse Shop with later order link", "order link"],
    ["book Shop with later account transfer", "account transfer"],
    ["reuse Shop with later account transfer", "account transfer"],
  ]);
  const printedPaymentScenarios = new Set([
    "book charge",
    "ambiguous charge",
    ...[...laterShopCases]
      .filter(([, test]) => test.printed)
      .map(([name]) => name),
  ]);

  async function seedShop(
    home: Awaited<ReturnType<typeof household>>,
    scenario: string,
    sharedShop: boolean,
  ) {
    const numberless =
      scenario.includes("numberless") ||
      scenario.includes("without a saved number");
    const savedOrder = scenario.includes("conflicting saved number")
      ? "TEST-2002"
      : ORDER;
    const shopEvidence = shopEvidenceCases.get(scenario);
    const fixture = shopOrderFixture(2000);
    const mapped =
      sharedShop || shopEvidence || numberless || savedOrder !== ORDER
        ? await mapShopOrder({
            ...fixture,
            source: "shopify",
            shopify_order_id: shopEvidence?.partial
              ? null
              : fixture.shopify_order_id,
            status: shopEvidence?.cancelled ? "Cancelled" : fixture.status,
            payment_status: shopEvidence?.refunded ? "Refunded" : null,
            label:
              scenario === "shared book Shop" || numberless
                ? "Your Synthetic Order"
                : savedOrder,
            ...(numberless ? {} : { order_number: savedOrder }),
            placed_at: RECEIPT_TIME,
            seller: {
              ...fixture.seller,
              name: home.vendor.name,
              domain: "store.example",
            },
            line_items: [
              shopEvidence?.malformedItem
                ? { item: { title: "Pine mug" } }
                : {
                    item: {
                      id: "gid://shopify/ProductVariant/30301",
                      price: 600,
                      title: "Pine mug",
                    },
                    quantity: { total: 2 },
                  },
              {
                item: {
                  id: "gid://shopify/ProductVariant/30302",
                  price:
                    shopEvidence?.differentPrice ||
                    scenario.startsWith("shared Shop financial conflict")
                      ? 700
                      : 800,
                  title: "Oak tray",
                },
                quantity: { total: 1 },
              },
            ],
          })
        : null;
    const complete = !!mapped && !shopEvidence?.partial;
    const checksum = expect.any(String);
    expect(mapped?.row.financialChecksum ?? null).toEqual(
      complete ? checksum : null,
    );
    const row = await insertWithShortcode(ctx.db, "shopOrder", {
      source: "shopify",
      shopOrderId: "synthetic-shop-order",
      displayName: ORDER,
      ledgerPartyId: home.party.id,
      vendorId: home.vendor.id,
      placedAt: new Date(RECEIPT_TIME),
      rawPayload: { order_number: ORDER },
      total:
        scenario === "Shop total conflict without financial checksum"
          ? 2400n
          : 2000n,
      currency: "USD",
      financialChecksum: null,
      ...mapped?.row,
      // Reversals can survive in either the retained payload or its projection.
      ...(shopEvidence?.cancelled && { status: null }),
      ...(shopEvidence?.refunded && {
        rawPayload: { ...mapped?.row.rawPayload, payment_status: null },
      }),
      ...(scenario.startsWith("shared email-derived Shop") && {
        source: "email",
      }),
    });
    if (scenario.includes("competing Shop"))
      await insertWithShortcode(ctx.db, "shopOrder", {
        source: "email",
        shopOrderId: "synthetic-competing-order",
        displayName: "Other synthetic order",
        ledgerPartyId: home.party.id,
        vendorId: row.vendorId,
        sellerName: row.sellerName,
        sellerDomain: row.sellerDomain,
        placedAt: row.placedAt,
        currency: row.currency,
        total: row.total,
        rawPayload: row.rawPayload,
      });
    return {
      entity: "shopOrder" as const,
      id: parseShortcodeFor("shopOrder", row.shortcode),
    };
  }

  /** An order link that a member approved from an older repair's proposal. */
  async function saveProposedLink(
    { party }: Awaited<ReturnType<typeof household>>,
    record: typeof purchase.$inferSelect,
  ) {
    const { vendorId } = record;
    const url = `https://store.example/${vendorId}/orders/${ORDER}`;
    const owned = await insertWithShortcode(ctx.db, "run", {
      purpose: "purchase_repair",
      status: "completed",
      trigger: "manual",
      actorName: party.name,
      actorEmail: "member@example.test",
      actorLedgerPartyShortcode: party.shortcode,
      actorUserId: ctx.actor.userId,
      ledgerPartyId: party.id,
      coordinatorModel: "synthetic-pi",
      input: {
        kind: "purchase_repair",
        mode: "repair",
        purchaseId: record.id,
        purchaseShortcode: parseShortcodeFor("purchase", record.shortcode),
        initialUrl: url,
        allowedOrigins: ["store.example"],
      },
    });
    const verifiedAt = new Date();
    const orderKey = orderMemoryKey(ORDER)!;
    await q().insert(browserOrderLocator).values({
      ledgerPartyId: party.id,
      vendorId,
      orderKey,
      orderId: ORDER,
      purchaseId: record.id,
      detailUrl: url,
      verifiedAt,
    });
    const purchaseShortcode = parseShortcodeFor("purchase", record.shortcode);
    await storeOlderRepair(ctx.db, owned, { purchaseId: record.id }, [
      {
        kind: "update_purchase_metadata",
        purchaseShortcode,
        orderLocatorUrl: url,
        undo: {
          purchaseShortcode,
          vendorId,
          orderKey,
          before: { orderId: ORDER, locatorExisted: false },
          after: {
            orderId: ORDER,
            locatorDetailUrl: url,
            locatorVerifiedAt: verifiedAt.toISOString(),
            locatorPurchaseId: record.id,
            locatorOrderId: ORDER,
          },
        },
      },
    ]);
  }

  /** The same number, linked by a proposal for another store's order. */
  async function saveOtherStoreLink(
    home: Awaited<ReturnType<typeof household>>,
    name: string,
  ) {
    const store = await insertWithShortcode(ctx.db, "vendor", { name });
    const order = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: store.id,
      date: DAY,
    });
    await saveProposedLink(home, order);
  }

  async function verifyLaterShopCharge(
    home: Awaited<ReturnType<typeof household>>,
    record: typeof purchase.$inferSelect,
    prior: typeof purchase.$inferSelect | null,
    emailId: typeof email.$inferSelect.id,
    laterShop: LaterShopCase,
  ) {
    const repairRunId = expect.any(String);
    expect(record.runId).toEqual(prior ? null : repairRunId);
    expect(
      await q()
        .select({
          purchaseId: sourceOrderObservation.purchaseId,
          runInput: run.input,
        })
        .from(sourceOrderObservation)
        .innerJoin(run, eq(run.id, sourceOrderObservation.runId))
        .where(eq(sourceOrderObservation.emailId, emailId)),
    ).toMatchObject([
      {
        purchaseId: record.id,
        runInput: { receiptRepair: expect.anything() },
      },
    ]);
    const competing = laterShop.competing
      ? await insertWithShortcode(ctx.db, "purchase", {
          vendorId: home.vendor.id,
          vendorAccountId: record.vendorAccountId,
          statedTotal: 2000n,
          orderId: "1234567890",
          date: DAY,
        })
      : null;
    if (competing)
      await insertWithShortcode(ctx.db, "expense", {
        name: "Synthetic ordinary order",
        cost: 2000n,
        date: DAY,
        purchaseId: competing.id,
        lineKind: "principal",
        costType: "materials",
        trade: "other",
      });
    if (laterShop.independent)
      await q()
        .insert(purchasePaymentEvidence)
        .values({
          purchaseId: record.id,
          amountMinor: 2000n,
          chargedAt: new Date(`${DAY}T12:00:00Z`),
          cardLastFour: "4242",
          tender: "card",
          evidenceIndex: 0,
        });
    const seedLaterCharge = () =>
      seedReceiptCharge(
        home,
        DAY,
        laterShop.anchored ? `Order # ${ORDER}` : null,
      );
    const later = await seedLaterCharge();
    if (laterShop.duplicate) await seedLaterCharge();
    const result = await reconcilePurchaseOrder(ctx.db, {
      kind: "transaction",
      transactionId: later.id,
    });
    const proved =
      laterShop.independent || (laterShop.printed && !laterShop.duplicate);
    const candidatePurchaseIds = competing
      ? [record.id, competing.id].toSorted()
      : [];
    const expected = competing
      ? { kind: "ambiguous", candidatePurchaseIds }
      : proved
        ? { kind: "allocated_existing", purchaseId: record.id }
        : {
            kind: "noop",
            reason: laterShop.anchored
              ? "awaiting_shipment_payment_proof"
              : "awaiting_receipt_payment_proof",
          };
    expect
      .soft(
        result.kind === "ambiguous"
          ? {
              ...result,
              candidatePurchaseIds: result.candidatePurchaseIds.toSorted(),
            }
          : result,
      )
      .toMatchObject(expected);
    expect(
      await q()
        .select({ purchaseId: financialTransactionAllocation.purchaseId })
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.transactionId, later.id),
            isNull(financialTransactionAllocation.deletedAt),
          ),
        ),
    ).toEqual(proved ? [{ purchaseId: record.id }] : []);
  }

  async function seedTrackedParcel(
    home: Awaited<ReturnType<typeof household>>,
  ) {
    const messageId = "synthetic-shipping-notice";
    const checksum = "c".repeat(64);
    await retainedMailFixture(ctx.db, {
      ledgerPartyId: home.party.id,
      vendorId: home.vendor.id,
      messageId,
      checksum,
      sender: "orders@mail.store.example",
      subject: "Your shipment",
      bodyText: `Tracking number: ${TRACKING}`,
      receivedAt: new Date(RECEIPT_TIME),
    });
    const [notice] = await q()
      .select({ shortcode: email.shortcode })
      .from(email)
      .where(eq(email.messageId, messageId));
    const {
      shipmentIds: [code],
    } = await recordShipmentEvidence(
      ctx.db,
      {
        source: {
          kind: "email",
          emailId: parseShortcodeFor("email", notice!.shortcode),
          checksum,
        },
        purchaseId: null,
        shipments: [
          {
            shipmentId: null,
            sourceShipmentKey: TRACKING,
            distinctPackageEvidence: null,
            carrierId: null,
            carrierName: "UPS",
            trackingNumber: TRACKING,
            extraTrackingNumbers: [],
            purpose: "incoming",
            observations: [
              {
                sourceEventKey: "synthetic-pickup",
                kind: "carrier_possession",
                timeBasis: "stated_event",
                time: { kind: "instant", value: RECEIPT_TIME },
                rawStatus: "Synthetic pickup",
                location: null,
                carrierId: null,
                carrierName: "UPS",
                trackingNumber: TRACKING,
              },
            ],
          },
        ],
      },
      ctx.actor,
    );
    const [parcel] = await q()
      .update(shipment)
      .set({ resolvedSellerVendorId: home.vendor.id })
      .where(eq(shipment.shortcode, code!))
      .returning();
    return parcel!;
  }

  async function seedInvestigation(
    home: Awaited<ReturnType<typeof household>>,
    scenario: string,
  ) {
    const numberless = scenario.includes("numberless");
    const shared = scenario.startsWith("shared ");
    const sharedShopScenarios = [
      "shared book Shop",
      "shared email-derived Shop",
      "shared Shop financial conflict",
      "shared Shop financial conflict with purchaser decision",
    ];
    const sharedShop =
      sharedShopScenarios.includes(scenario) ||
      scenario.startsWith("shared email-derived Shop");
    const shopEvidence = shopEvidenceCases.get(scenario);
    const laterShop = laterShopCases.get(scenario);
    const shop =
      sharedShop ||
      scenario.startsWith("book Shop receipt pivot") ||
      [
        "book numberless Shop",
        "book numberless Shop with omitted printed order",
        "book numberless Shop with invoice reference",
        "reuse Shop numberless",
        "ambiguous numberless Shop",
        "book Shop",
        "reuse Shop",
        "Shop total conflict without financial checksum",
        ...shopEvidenceCases.keys(),
        "reuse Shop with unsupported receipt",
        ...laterChangeCases.keys(),
        ...laterShopCases.keys(),
      ].includes(scenario);
    const charge =
      scenario.startsWith("book charge") ||
      scenario.startsWith("ambiguous charge");
    const printedPayment = charge || printedPaymentScenarios.has(scenario);
    const member = await actorRow();
    const otherUser = testUserId("synthetic-shared-handoff-mail-owner");
    const other = shared
      ? await addMember(
          otherUser,
          "Other synthetic member",
          "shared-handoff@example.test",
        )
      : null;
    const mailboxOwner = other
      ? { userId: otherUser, ledgerPartyId: other.id }
      : { userId: ctx.actor.userId, ledgerPartyId: home.party.id };
    const parcel = [
      "book numberless tracked shipment",
      "numbered receipt for shipment without a bridge",
    ].includes(scenario)
      ? await seedTrackedParcel(home)
      : await insertWithShortcode(ctx.db, "shipment", {
          name: "Synthetic shipment",
          purpose: "incoming",
          orderId:
            scenario === "numberless shipment without a bridge" ? null : ORDER,
          resolvedSellerVendorId: home.vendor.id,
        });
    const target = await (async () => {
      if (shop) return seedShop(home, scenario, sharedShop);
      if (charge) {
        await q()
          .update(financialAccount)
          .set({ identity: { kind: "credit_card", network: "visa" } })
          .where(eq(financialAccount.id, home.card.id));
        const row = await seedReceiptCharge(home);
        if (scenario.startsWith("ambiguous charge"))
          await seedReceiptCharge(home);
        return {
          entity: "financialTransaction" as const,
          id: parseShortcodeFor("financialTransaction", row.shortcode),
        };
      }
      return {
        entity: "shipment" as const,
        id: parseShortcodeFor("shipment", parcel.shortcode),
      };
    })();
    const prior =
      scenario.startsWith("reuse Shop") ||
      scenario === "ambiguous numberless Shop"
        ? await (async () => {
            const [storeAccount] = await q()
              .select()
              .from(vendorAccount)
              .where(eq(vendorAccount.vendorId, home.vendor.id));
            const existing = await insertWithShortcode(ctx.db, "purchase", {
              vendorId: home.vendor.id,
              vendorAccountId: storeAccount!.id,
              statedTotal: 2000n,
              orderId: numberless ? null : ORDER,
              date: DAY,
            });
            await Promise.all(
              [
                ["Pine mug", 1200n],
                ["Oak tray", 800n],
              ].map(([name, cost]) =>
                insertWithShortcode(ctx.db, "expense", {
                  name: name as string,
                  cost: cost as bigint,
                  date: DAY,
                  purchaseId: existing.id,
                  lineKind: "principal",
                  costType: "materials",
                  trade: "other",
                }),
              ),
            );
            return existing;
          })()
        : null;
    const rival =
      scenario === "ambiguous numberless Shop"
        ? await insertWithShortcode(ctx.db, "purchase", {
            vendorId: home.vendor.id,
            vendorAccountId: prior!.vendorAccountId,
            statedTotal: 2000n,
            date: DAY,
          })
        : null;
    return {
      numberless,
      shared,
      shopEvidence,
      laterShop,
      shop,
      charge,
      printedPayment,
      member,
      otherUser,
      other,
      mailboxOwner,
      parcel,
      target,
      prior,
      rival,
    };
  }

  async function verifyCompetingBookings(
    response: Awaited<ReturnType<ReturnType<typeof syntheticAgent>>>,
    prior: typeof purchase.$inferSelect,
    rival: typeof purchase.$inferSelect,
    bookings: () => Promise<unknown[]>,
  ) {
    expect(response.isError).toBe(true);
    expect(JSON.stringify(response.content)).toContain(prior.shortcode);
    expect(JSON.stringify(response.content)).toContain(rival.shortcode);
    expect(await bookings()).toHaveLength(2);
    expect(
      await q().select({ linked: shopOrder.linkedPurchaseId }).from(shopOrder),
    ).toEqual([{ linked: null }]);
  }

  async function receiptMailbox(
    home: Awaited<ReturnType<typeof household>>,
    scenario: string,
    {
      mailboxOwner,
      member,
      numberless,
      shared,
      printedPayment,
    }: Awaited<ReturnType<typeof seedInvestigation>>,
  ) {
    const mailboxId = "synthetic-receipt-handoff";
    const connectionId = await connectMailbox(mailboxId, mailboxOwner.userId);
    const share = (enabled: boolean) =>
      setHouseholdReceiptLookup(ctx.db, { mailboxId, enabled }, mailboxOwner);
    if (shared) await share(true);
    const mail = (
      id: string,
      subject: string,
      text: string,
      authenticated = true,
      mailbox = "orders",
    ) =>
      storeReceiptMessage(id, subject, text, {
        sender: home.vendor.name,
        authenticated,
        mailbox,
        domain:
          mailbox === "support" && scenario.includes("another domain")
            ? "support.example"
            : undefined,
        to:
          scenario === "mailbox with no buyer proof"
            ? undefined
            : shared
              ? "shared-handoff@example.test"
              : member.email,
      });
    let receiptText = printedPayment
      ? pageText()
      : pageText().split("\nPayment method\n")[0]!;
    if (scenario === "book numberless tracked shipment")
      receiptText += `\nTracking number: ${TRACKING}`;
    if (scenario === "book numberless Shop with invoice reference")
      receiptText += "\nInvoice # INV-2859";
    const original = mail(
      "exact-receipt",
      "Your order receipt",
      numberless && !scenario.includes("omitted printed order")
        ? receiptText.replace(`Order # ${ORDER}\n`, "")
        : receiptText,
    );

    const cancellation = mail(
      "order-reversal",
      "Your order was cancelled",
      `Order # ${ORDER} was cancelled.`,
    );
    const messages = [original];
    if (scenario === "cancelled order") messages.push(cancellation);
    if (scenario.includes("with another refund"))
      messages.push(
        mail(
          "other-refund",
          "Your order was refunded",
          "Order # TEST-2002: Pine mug was refunded.",
        ),
      );
    if (scenario.includes("with unauthenticated cancellation"))
      messages.push(
        mail(
          "matching-reversal",
          "Your order was cancelled",
          "Your order for Pine mug was cancelled.",
          false,
        ),
      );
    if (scenario.includes("with support cancellation"))
      messages.push(
        mail(
          "support-reversal",
          "Your order was cancelled",
          numberless
            ? "Your order for Pine mug was cancelled."
            : `Order # ${ORDER} for Pine mug was cancelled.`,
          false,
          "support",
        ),
      );
    const sibling = mail(
      "same-mailbox-sibling",
      "Unrelated synthetic order",
      "Unrelated order # 123777.",
    );
    const provider = syntheticGmail(
      async () => ({ messages }),
      async (id) =>
        id === sibling.id
          ? sibling
          : messages.find((message) => message.id === id)!,
      member.email,
    );
    return { mailboxId, connectionId, original, sibling, provider, share };
  }

  const prepareRefusals = new Map<string, string>([
    [
      "book charge receipt query with support cancellation at another domain",
      "cancellation or refund",
    ],
    ["cancelled order", "cancellation or refund"],
    [
      "book charge numberless with unauthenticated cancellation",
      "cancellation or refund",
    ],
    [
      "book charge numberless with support cancellation",
      "cancellation or refund",
    ],
    [
      "book charge receipt query with support cancellation",
      "cancellation or refund",
    ],
    ["book Shop receipt pivot with conflicting saved number", "another number"],
    [
      "book Shop receipt pivot without a saved number and competing Shop",
      "Which Shop order",
    ],
    [
      "book numberless Shop with omitted printed order",
      "Use an order number printed on the receipt",
    ],
  ]);

  it.each([
    "book",
    "edited booking",
    "book Shop",
    "book numberless Shop",
    "book Shop receipt pivot without a saved number",
    "book Shop receipt pivot with conflicting saved number",
    "book Shop receipt pivot without a saved number and competing Shop",
    "book numberless Shop with omitted printed order",
    "book numberless Shop with invoice reference",
    "book charge numberless with support cancellation",
    "book charge receipt query with support cancellation",
    "book charge receipt query with support cancellation at another domain",
    "numberless shipment without a bridge",
    "numbered receipt for shipment without a bridge",
    "book numberless tracked shipment",
    "book charge receipt query with another refund",
    "book charge numberless with unauthenticated cancellation",
    "shared email-derived Shop receipt query",
    "shared email-derived Shop numberless receipt query",
    "reuse Shop numberless",
    "ambiguous numberless Shop",
    "Shop total conflict without financial checksum",
    ...shopEvidenceCases.keys(),
    "reuse Shop",
    "reuse Shop with unsupported receipt",
    ...laterChangeCases.keys(),
    ...laterShopCases.keys(),
    "book charge",
    "book charge numberless",
    "ambiguous charge",
    "ambiguous charge numberless",
    "cancelled order",
    "revoked mailbox",
    "mailbox with no buyer proof",
    "shared book",
    "shared book Shop",
    "shared email-derived Shop",
    "shared Shop financial conflict",
    "shared Shop financial conflict with purchaser decision",
    "shared revoked before claim",
    "shared revoked before commit",
    "shared conflicting buyer",
    "shared retained reversal",
    "shared with no buyer proof",
    "shared with stale buyer proof",
    "investigate",
  ] as const)(
    "checks a one-receipt Mail Run from an unlinked record: %s",
    async (scenario) => {
      const home = await household();
      expect(home.card.cardNumbers).toContainEqual(
        expect.objectContaining({ last4: "4242" }),
      );
      if (scenario === "book")
        await q()
          .delete(vendorAccount)
          .where(eq(vendorAccount.vendorId, home.vendor.id));
      const seed = await seedInvestigation(home, scenario);
      const {
        numberless,
        shopEvidence,
        laterShop,
        shop,
        charge,
        printedPayment,
        member,
        otherUser,
        other,
        mailboxOwner,
        parcel,
        target,
        prior,
        rival,
      } = seed;
      const { mailboxId, connectionId, original, sibling, provider, share } =
        await receiptMailbox(home, scenario, seed);
      const gmailAccess = vi
        .spyOn(gmail, "gmailProviderForUser")
        .mockResolvedValue(provider);
      const { runId } = await startInvestigation(
        home.party,
        {
          target,
          intent: "find_purchase",
          mode: scenario === "investigate" ? "investigate" : "repair",
        },
        member,
      );
      const { dispatchEventId: generation } = await runRow(runId);
      await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
      const invoke = investigationCalls(
        () => agentHost(runId),
        runId,
        generation!,
      );
      const call = (statusOnly = false) =>
        invoke("run", "investigation_mail_acquire", {
          candidate,
          importOrder: true,
          ...(statusOnly && { statusOnly: true }),
        });
      const find = (input: z.input<typeof investigationMailSearchInput>) =>
        invoke("run_read", "investigation_mail_search", input);
      const search = await (async () => {
        const anchor = { kind: "order" as const, value: ORDER };
        const pivot = scenario.includes("receipt pivot");
        if (
          numberless ||
          pivot ||
          scenario.includes("receipt query") ||
          scenario.startsWith("numbered receipt for shipment")
        ) {
          const initial = await find({
            anchor: {
              kind: "receipt",
              terms: ["Pine mug"],
              from: DAY,
              to: DAY,
            },
          });
          if (!pivot) return initial;
          const {
            candidates: [lead],
          } = initial.structuredContent as {
            candidates: [{ candidate: string }];
          };
          return find({ anchor, candidate: lead.candidate });
        }
        if (!charge) return find({ anchor });
        const merchantLead = await find({
          anchor: { kind: "merchant", value: home.vendor.name, date: DAY },
        });
        const {
          candidates: [lead],
        } = merchantLead.structuredContent as {
          candidates: [{ candidate: string }];
        };
        return find({ anchor, candidate: lead.candidate });
      })();
      expect(search.isError).not.toBe(true);
      const {
        candidates: [{ candidate }],
      } = search.structuredContent as {
        candidates: [{ candidate: string }];
      };
      const selected = await call();
      const investigateOnly = scenario === "investigate";
      const heldOriginals = await q()
        .select()
        .from(email)
        .where(eq(email.mailboxId, mailboxId));
      expect(heldOriginals).toHaveLength(investigateOnly ? 0 : 1);
      const retainedReceipt = expect.objectContaining({
        status: "classification_pending",
      });
      expect(
        investigateOnly ? selected.isError : selected.structuredContent,
      ).toEqual(investigateOnly ? true : retainedReceipt);
      if (investigateOnly) return;
      const [mailRow] = heldOriginals;
      await classifyReceipt(provider, {
        ledgerPartyId: mailboxOwner.ledgerPartyId,
        mailboxId,
        messageId: original.id,
      });
      if (
        [
          "shared book",
          "shared revoked before claim",
          "shared revoked before commit",
          "shared conflicting buyer",
          "shared retained reversal",
          "shared with stale buyer proof",
          "shared Shop financial conflict with purchaser decision",
        ].includes(scenario)
      )
        await q()
          .insert(decision)
          .values({
            channel: "assignment",
            subject: `email:${mailRow!.id}`,
            slot: "purchaser",
            field: "purchaser",
            kind: "set",
            value: {
              checksum:
                scenario === "shared with stale buyer proof"
                  ? "a".repeat(64)
                  : mailRow!.checksum,
              partyId:
                scenario === "shared conflicting buyer"
                  ? other!.id
                  : home.party.id,
            },
            actorKind: "member",
            actorId: ctx.actor.userId,
          });
      if (scenario === "shared book")
        await ingestGmailMessages(ctx.db, provider, {
          ledgerPartyId: mailboxOwner.ledgerPartyId,
          mailboxId,
          messageIds: [sibling.id],
          triage: async () => "related",
          relevance: async () => ({
            classification: "related",
            reason: "Another synthetic receipt",
          }),
        });
      const pending = await call(true);
      expect(pending.structuredContent).toMatchObject({
        status: "import_pending",
      });
      const [child] = await q()
        .select()
        .from(run)
        .where(eq(run.parentRunId, parseEntityId("run", runId)));
      expect(child).toMatchObject({
        purpose: "mail_import",
        actorUserId: ctx.actor.userId,
        ledgerPartyId: home.party.id,
      });
      expect(mailRow?.ledgerPartyId).toBe(mailboxOwner.ledgerPartyId);
      expect((await call(true)).structuredContent).toEqual(
        pending.structuredContent,
      );
      const host = agentHost(child!.id);
      const importCall = syntheticAgent(() => host);
      const execute = executionFor(child!.id, child!.dispatchEventId!);
      gmailAccess.mockClear();
      const claimNext = () =>
        host.claimNextWork({ operationId: "claim-synthetic-receipt" });
      const verifyRevokedClaim = async () => {
        await share(false);
        await expect(claimNext()).rejects.toThrow(/original is unavailable/u);
      };
      const revokedClaim = scenario === "shared revoked before claim";
      if (revokedClaim) {
        await verifyRevokedClaim();
        await share(true);
      }
      const claimed = await claimNext();
      expect(claimed).toMatchObject({
        kind: "email",
        email: {
          mailboxId,
          messageId: original.id,
          checksum: mailRow!.checksum,
        },
        read: { id: mailRow!.shortcode, boundToRun: true },
      });
      expect(claimed).not.toHaveProperty("known.siblings");
      expect(gmailAccess).not.toHaveBeenCalled();
      if (revokedClaim) {
        await verifyRevokedClaim();
        return;
      }
      const verifySharedAccess = async () => {
        const { evidenceVersion } = z
          .object({ kind: z.literal("email"), evidenceVersion: z.string() })
          .parse(claimed);
        const attempt = {
          action: "admit" as const,
          generation: child!.dispatchEventId!,
          source: {
            mailboxId,
            messageId: original.id,
            checksum: mailRow!.checksum,
            evidenceVersion,
          },
          identity: "synthetic-extraction",
          invocation: "synthetic-tool-call",
          stage: "primary" as const,
          publicationPossible: true,
        };
        const oldHolder = await insertWithShortcode(ctx.db, "run", {
          purpose: "mail_import",
          trigger: "foreground",
          status: "failed",
          channel: "system",
          ledgerPartyId: mailboxOwner.ledgerPartyId,
          actorUserId: mailboxOwner.userId,
          actorEmail: "shared-handoff@example.test",
          actorName: "Other synthetic member",
          actorLedgerPartyShortcode: other!.shortcode,
          coordinatorModel: coordinatorModelFor("mail_import"),
          input: {
            kind: "mail_research",
            sources: mailResearchRunInput.parse(child!.input).sources,
          },
        });
        const proposal = { priorMailboxPlan: "synthetic retained proposal" };
        await q()
          .insert(runOperation)
          .values({
            runId: oldHolder.id,
            kind: "mail_extraction_attempt",
            operationId: "synthetic-old-holder-attempt",
            state: "completed",
            inputFingerprint: "synthetic-old-holder-attempt",
            result: { ...attempt, proposal, pending: true, charged: true },
          });
        expect(
          await readMailAttemptRecovery(ctx.db, {
            ledgerPartyId: mailboxOwner.ledgerPartyId,
            runId: child!.id,
            source: attempt.source,
          }),
        ).toMatchObject({
          tool: "purchase_import.prepare",
          arguments: { action: "prepare", input: { orders: [proposal] } },
        });
        expect(
          await host.claimNextWork({ operationId: "claim-recovery-scope" }),
        ).not.toHaveProperty("recovery");
        await expect(host.mailAttempt(attempt)).resolves.toEqual({
          kind: "admitted",
        });
        await expect(
          host.mailAttempt({
            ...attempt,
            source: { ...attempt.source, messageId: sibling.id },
          }),
        ).rejects.toThrow(/only its selected receipt/u);
        const actor = buildActorContext(ctx.actor.userId, "system", {
          runId: child!.id,
        });
        await expect(
          readMail(ctx.db, { mailboxId, messageId: sibling.id }, actor),
        ).rejects.toThrow(/only its selected receipt/u);
        await expect(
          searchMail(ctx.db, { mailboxId, query: "unrelated" }, actor),
        ).rejects.toThrow(/only its selected receipt/u);
        expect(gmailAccess).not.toHaveBeenCalled();
        return attempt;
      };
      const attempt =
        scenario === "shared book" ? await verifySharedAccess() : null;
      const extracted = receiptCandidate(home.vendor.name, printedPayment);
      if (numberless) {
        extracted.orderId = null;
        extracted.sourceReferences!.orderId = null;
      }
      const prepare = await importCall("purchase_import", {
        action: "prepare",
        input: receiptPreparation(mailboxId, original.id, mailRow!.checksum, {
          stableOrderId: "synthetic-order",
          itemOperationId: "synthetic-receipt",
          vendorId: home.vendor.shortcode,
          candidate: extracted,
        }),
        _runExecution: execute("prepare-synthetic-receipt"),
      });
      const bookings = () => livePurchases(home.vendor.id);
      if (rival)
        return verifyCompetingBookings(prepare, prior!, rival, bookings);
      const commit = () =>
        importCall("purchase_import", {
          action: "commit",
          input: receiptCommit(
            preparePurchaseImportOut.parse(prepare.structuredContent),
            "No exact synthetic Product is registered.",
          ),
          _runExecution: execute("commit-synthetic-receipt"),
        });
      const verifyShopConflict = async () => {
        const booked = prepare.isError ? prepare : await commit();
        expect.soft(booked).toMatchObject({
          isError: true,
          content: expect.arrayContaining([
            expect.objectContaining({
              text: expect.stringContaining(
                "Shop order and Gmail receipt disagree",
              ),
            }),
          ]),
        });
        expect.soft(await bookings()).toHaveLength(0);
        expect(
          await q()
            .select({ linkedPurchaseId: shopOrder.linkedPurchaseId })
            .from(shopOrder)
            .where(eq(shopOrder.ledgerPartyId, home.party.id)),
        ).toEqual([{ linkedPurchaseId: null }]);
      };
      if (
        scenario === "Shop total conflict without financial checksum" ||
        shopEvidence?.blocked
      )
        return verifyShopConflict();
      const refusal = prepareRefusals.get(scenario);
      expect(prepare.isError === true).toBe(!!refusal);
      const matchedRefusal =
        refusal === undefined
          ? undefined
          : JSON.stringify(prepare.content).includes(refusal)
            ? refusal
            : JSON.stringify(prepare.content);
      expect(matchedRefusal).toBe(refusal);
      expect(await bookings()).toHaveLength(prior ? 1 : 0);
      if (refusal) return;
      if (scenario === "revoked mailbox")
        await q()
          .update(account)
          .set({ scope: null })
          .where(eq(account.id, connectionId));
      if (scenario === "shared revoked before commit") await share(false);
      if (scenario === "shared retained reversal")
        await q().insert(orderMailEvent).values({
          orderMailId: mailRow!.orderMailId!,
          sourceKey: "synthetic-exact-reversal",
          event: "cancelled",
          orderId: ORDER,
        });
      // An older link on the same number must not hide a later one of this order.
      if (laterChangeCases.get(scenario) === "order link")
        await saveOtherStoreLink(home, "Synthetic earlier store");
      const booked = await commit();
      const blocked = [
        "numberless shipment without a bridge",
        "numbered receipt for shipment without a bridge",
        "shared email-derived Shop receipt query",
        "shared email-derived Shop numberless receipt query",
        "ambiguous charge",
        "ambiguous charge numberless",
        "revoked mailbox",
        "mailbox with no buyer proof",
        "shared revoked before commit",
        "shared conflicting buyer",
        "shared retained reversal",
        "shared with no buyer proof",
        "shared with stale buyer proof",
        "shared Shop financial conflict",
        "shared Shop financial conflict with purchaser decision",
        "shared email-derived Shop",
      ].includes(scenario);
      expect(booked.isError === true).toBe(blocked);
      expect(await bookings()).toHaveLength(blocked ? 0 : 1);
      if (blocked) return;
      const saved = commitPurchaseImportOut.parse(booked.structuredContent);
      const code = saved.items[0]?.purchaseId;
      expect(saved.items[0]?.outcome).toBe(prior ? "updated" : "created");
      const [record] = await bookings();
      expect(record).toMatchObject({
        shortcode: code,
        orderId: numberless ? null : ORDER,
        statedTotal: 2000n,
        vendorAccountId: expect.any(String),
      });
      expect(
        await q()
          .select()
          .from(expense)
          .where(eq(expense.purchaseId, record!.id)),
      ).toHaveLength(2);
      expect(
        await q()
          .select()
          .from(sourceOrderObservation)
          .where(eq(sourceOrderObservation.emailId, mailRow!.id)),
      ).toMatchObject([{ ledgerPartyId: home.party.id }]);
      expect(
        await q()
          .select()
          .from(orderMail)
          .where(eq(orderMail.id, mailRow!.orderMailId!)),
      ).toMatchObject([{ ledgerPartyId: mailboxOwner.ledgerPartyId }]);
      const verifyPrivateReadback = async (
        reserved: NonNullable<typeof attempt>,
      ) => {
        await expect(
          host.mailAttempt({ ...reserved, action: "complete" }),
        ).resolves.toEqual({ kind: "admitted" });
        expect(gmailAccess).not.toHaveBeenCalled();
        await share(false);
        expect((await call(true)).structuredContent).toMatchObject({
          status: "unavailable",
        });
        await share(true);
      };
      if (attempt) await verifyPrivateReadback(attempt);
      expect((await call(true)).structuredContent).toMatchObject({
        status: "import_verified",
        purchaseId: code,
      });
      expect((await commit()).structuredContent).toEqual(
        booked.structuredContent,
      );
      expect(await bookings()).toHaveLength(1);
      expect(record!.id === prior?.id).toBe(Boolean(prior));
      const allocations = () =>
        q()
          .select()
          .from(financialTransactionAllocation)
          .where(
            and(
              eq(financialTransactionAllocation.purchaseId, record!.id),
              isNull(financialTransactionAllocation.deletedAt),
            ),
          );
      expect(await allocations()).toHaveLength(charge ? 1 : 0);
      if (laterShop)
        return verifyLaterShopCharge(
          home,
          record!,
          prior,
          mailRow!.id,
          laterShop,
        );
      const preview = await previewImportUndo(
        ctx.db,
        ctx.actor,
        home.party.id,
        code!,
      );
      expect(preview).toMatchObject({
        removesPurchase: !prior,
        lineCount: prior ? 0 : 2,
        totalMinor: prior ? "0" : "2000",
      });
      // The investigation the member started names the one receipt of it all.
      const asMember = memberMcp();
      const listed = async () =>
        z.object({ repairWrites: z.array(runRepairWrite) }).parse(
          (
            await asMember("run_read", {
              action: "work_snapshot",
              input: { runId: (await runRow(runId)).shortcode },
            })
          ).structuredContent,
        ).repairWrites;
      const [offered, ...others] = await listed();
      expect(others).toEqual([]);
      expect(offered).toMatchObject({
        kind: "itemize_purchase",
        purchaseShortcode: code,
        itemCount: prior ? 0 : 2,
        undone: false,
      });
      expect(await readUndoableWrites(ctx.db, home.party.id, code!)).toEqual(
        [],
      );
      const undoAs = (invoke: ReturnType<typeof memberMcp>) =>
        invoke("run", {
          action: "undo_repair_write",
          input: {
            purchaseShortcode: code!,
            receiptRef: offered!.receiptRef,
          },
        });
      const shopLinks = () =>
        q()
          .select({ linkedPurchaseId: shopOrder.linkedPurchaseId })
          .from(shopOrder)
          .where(eq(shopOrder.ledgerPartyId, home.party.id));
      // A refused undo takes nothing back, not even a link.
      const verifyRefused = async (
        reason: string,
        invoke: ReturnType<typeof memberMcp> = asMember,
        receipts = [offered],
      ) => {
        expect(await undoAs(invoke)).toMatchObject({
          isError: true,
          content: [
            expect.objectContaining({ text: expect.stringContaining(reason) }),
          ],
        });
        expect(await bookings()).toHaveLength(1);
        expect(await shopLinks()).toEqual(
          shop ? [{ linkedPurchaseId: record!.id }] : [],
        );
        expect(await listed()).toEqual(receipts);
      };
      const stale = "This import has changed";
      if (other)
        await verifyRefused(
          "Only the member who started",
          memberMcp(otherUser),
        );
      if (scenario === "reuse Shop with unsupported receipt") {
        await q()
          .update(runOperation)
          .set({
            result: sql`${runOperation.result} #- '{repairUndo,reused}'`,
          })
          .where(
            and(
              eq(runOperation.runId, child!.id),
              eq(runOperation.kind, "commit_purchase_import"),
            ),
          );
        return verifyRefused("no longer be undone as a whole", asMember, []);
      }
      const linkParcel = (purchaseId: typeof purchase.$inferSelect.id | null) =>
        q()
          .update(shipment)
          .set({ purchaseId })
          .where(eq(shipment.id, parcel.id));
      const transferAccount = (ledgerPartyId: typeof home.party.id) =>
        q()
          .update(vendorAccount)
          .set({ ledgerPartyId })
          .where(eq(vendorAccount.id, record!.vendorAccountId!));
      /** Undo waits until the later change is taken back. Returns what happens
       * after the undo, before its member repeats it. */
      const verifyLaterChange = async () => {
        const nothing = async () => {};
        switch (laterChangeCases.get(scenario)) {
          case "shipment":
            await linkParcel(record!.id);
            await verifyRefused(stale);
            await linkParcel(null);
            return nothing;
          case "order link":
            await saveProposedLink(home, record!);
            await verifyRefused(stale);
            await q()
              .delete(browserOrderLocator)
              .where(eq(browserOrderLocator.vendorId, home.vendor.id));
            // Another store's order may gain a link without holding this one.
            await saveOtherStoreLink(home, "Synthetic later store");
            return nothing;
          case "account transfer": {
            const buyer = await addMember(
              testUserId("synthetic-account-buyer"),
              "Synthetic account buyer",
              "account-buyer@example.test",
            );
            await transferAccount(buyer.id);
            await verifyRefused(stale);
            await transferAccount(home.party.id);
            return async () => {
              await transferAccount(buyer.id);
            };
          }
          default:
            return nothing;
        }
      };
      const changeAfterUndo = await verifyLaterChange();
      if (scenario === "edited booking") {
        await q()
          .update(expense)
          .set({ notes: "Synthetic later edit" })
          .where(eq(expense.purchaseId, record!.id));
        return verifyRefused(stale);
      }
      expect((await undoAs(asMember)).structuredContent).toMatchObject({
        replayed: false,
      });
      await changeAfterUndo();
      // Its own member may repeat the call whoever has the account by now.
      expect((await undoAs(asMember)).structuredContent).toMatchObject({
        replayed: true,
      });
      expect(await listed()).toEqual([{ ...offered, undone: true }]);
      expect(await bookings()).toHaveLength(prior ? 1 : 0);
      expect(
        await q()
          .select()
          .from(vendorAccount)
          .where(
            and(
              eq(vendorAccount.vendorId, home.vendor.id),
              isNull(vendorAccount.deletedAt),
            ),
          ),
      ).toHaveLength(scenario === "book" ? 0 : 1);
      expect(await shopLinks()).toEqual(
        shop ? [{ linkedPurchaseId: null }] : [],
      );
      expect(await allocations()).toEqual([]);
      expect(
        await q().select().from(shipment).where(eq(shipment.id, parcel.id)),
      ).toMatchObject([{ orderId: parcel.orderId, purchaseId: null }]);
      expect(
        await q().select().from(email).where(eq(email.id, mailRow!.id)),
      ).toMatchObject([{ status: "unsettled", checksum: mailRow!.checksum }]);
      expect((await call(true)).structuredContent).toMatchObject({
        status: "import_unresolved",
      });
    },
  );

  it.each([
    { scenario: "own Gmail", mailbox: "own" },
    { scenario: "shared Gmail", mailbox: "shared" },
    {
      scenario: "shared Gmail with a cancellation",
      mailbox: "shared",
      cancellation: true,
    },
    {
      scenario: "a purchase owned through linked mail",
      mailbox: "own",
      unpinned: true,
    },
  ])(
    "checks the acquisition, itemization and undo for $scenario",
    async ({ mailbox, cancellation, unpinned }) => {
      const home = await household();
      const target = await bankPurchase(home, { orderId: ORDER });
      expect(target.vendorAccountId).toBeNull();
      const linked = unpinned
        ? await receiptMailFixture(ctx).receive(home, target, {
            subject: "Your order shipped",
            text: `Shipping update for ${ORDER}`,
          })
        : null;
      if (linked) {
        await q()
          .update(purchase)
          .set({ purchaserOverrideId: null })
          .where(eq(purchase.id, target.id));
      }
      const member = { userId: ctx.actor.userId, ledgerPartyId: home.party.id };
      const otherUser = testUserId("synthetic-other-mail-owner");
      const otherParty = await addMember(
        otherUser,
        "Other synthetic member",
        "other-mail-owner@example.test",
      );
      const owner =
        mailbox === "own"
          ? member
          : {
              userId: otherUser,
              ledgerPartyId: otherParty.id,
            };
      const mailboxId = "synthetic-investigation-mailbox";
      const connectionId = await connectMailbox(mailboxId, owner.userId);
      const share = (enabled: boolean) =>
        setHouseholdReceiptLookup(ctx.db, { mailboxId, enabled }, owner);
      if (mailbox === "shared") await share(true);
      const setAccess = (enabled: boolean) =>
        mailbox === "shared"
          ? share(enabled)
          : q()
              .update(account)
              .set({ scope: enabled ? GMAIL_READONLY_SCOPE : null })
              .where(eq(account.id, connectionId));
      expect((await readMailImportSettings(ctx.db)).enabledMailboxes).toEqual(
        [],
      );
      expect(await unattendedEnabled(ctx.db, member.ledgerPartyId)).toBe(false);

      const message = storeReceiptMessage(
        "synthetic-selected",
        "Your order receipt",
        pageText(),
      );
      const unselected = cancellation
        ? storeReceiptMessage(
            "synthetic-unselected",
            "Your order was cancelled",
            `Order #${ORDER} was cancelled.`,
          )
        : { ...message, id: "synthetic-unselected" };
      const provider = syntheticGmail(
        async () => ({ messages: [message, unselected] }),
        async (id) => (id === message.id ? message : unselected),
      );
      vi.spyOn(gmail, "gmailProviderForUser").mockResolvedValue(provider);
      const purchaseShortcode = parseShortcodeFor("purchase", target.shortcode);
      const { runId } = await startInvestigation(home.party, {
        target: { entity: "purchase", id: purchaseShortcode },
        intent: "find_receipt",
        mode: "repair",
      });
      const { dispatchEventId } = await runRow(runId);
      const generation = dispatchEventId!;
      await authorizePurchaseAgent(ctx.db, member.userId);
      const host = agentHost(runId);
      const call = investigationCalls(() => host, runId, generation);
      const search = await call("run_read", "investigation_mail_search", {
        anchor: { kind: "order", value: ORDER },
      });
      expect(search.isError).not.toBe(true);
      expect(search.structuredContent).toMatchObject({
        candidates: [
          { candidate: expect.any(String) },
          { candidate: expect.any(String) },
        ],
      });
      const { candidates } = search.structuredContent as {
        candidates: { candidate: string }[];
      };
      const refs = candidates.map(({ candidate }) => candidate);
      const acquired = await call("run", "investigation_mail_acquire", {
        candidate: refs[0]!,
      });
      expect(acquired.isError).not.toBe(true);
      expect(acquired.structuredContent).toMatchObject({
        status: "classification_pending",
      });
      const investigationMail = () =>
        q().select().from(email).where(eq(email.mailboxId, mailboxId));
      const [retained] = await investigationMail();
      expect(retained).toMatchObject({
        messageId: message.id,
        ledgerPartyId: owner.ledgerPartyId,
        executionPolicy: "classification_only",
      });
      const classify = (record: typeof email.$inferSelect) =>
        classifyReceipt(provider, {
          ledgerPartyId: owner.ledgerPartyId,
          mailboxId,
          messageId: record.messageId,
          emailId: record.id,
        });
      await classify(retained!);
      const emailShortcode = parseShortcodeFor("email", retained!.shortcode);
      expect(
        await call("run", "investigation_mail_acquire", {
          candidate: refs[0]!,
          statusOnly: true,
        }),
      ).toHaveProperty("structuredContent", {
        emailId: emailShortcode,
        status: "ready",
      });
      expect(await investigationMail()).toMatchObject([
        { status: "pending", classification: "related" },
      ]);
      const read = (selected = emailShortcode) =>
        call("run_read", "repair_receipt", {
          purchaseShortcode,
          emailShortcode: selected,
        });
      expect(await read()).toHaveProperty(
        "structuredContent",
        expect.objectContaining({
          checksum: retained!.checksum,
          text: expect.stringContaining(ORDER),
        }),
      );
      expect(await call("run_read", "repair_context", {})).toHaveProperty(
        "structuredContent.purchase.emails",
        expect.arrayContaining([
          {
            shortcode: emailShortcode,
            subject: "Your order receipt",
            receiptAvailable: true,
            unlinked: true,
          },
        ]),
      );
      const itemize = (beforeSecondRead?: () => Promise<void>) =>
        itemizePurchase(
          ctx.db,
          { ...ctx.actor, writeSource: "pi_repair" },
          (db, work) =>
            withTransactionDatabase(db, (tx) =>
              work(tx, { runId: parseEntityId("run", runId), generation }),
            ),
          {
            requestKey: crypto.randomUUID(),
            purchaseShortcode,
            emailShortcode,
            order: claim,
          },
          {
            read: async () => {
              await beforeSecondRead?.();
              return readingOf();
            },
          },
        );
      const before = await stateOf(target.id);
      // The other matching preview may already have been retained by its owner.
      // Status polling still does not authorize the investigation to use it.
      await ingestGmailMessages(ctx.db, provider, {
        ledgerPartyId: owner.ledgerPartyId,
        mailboxId,
        messageIds: [unselected.id],
        searchActor: buildActorContext(owner.userId, "system"),
      });
      const [another] = await q()
        .select()
        .from(email)
        .where(eq(email.messageId, unselected.id));
      await classify(another!);
      if (unpinned)
        await q()
          .update(email)
          .set({ status: "completed" })
          .where(eq(email.id, another!.id));
      const anotherShortcode = parseShortcodeFor("email", another!.shortcode);
      expect(
        await call("run", "investigation_mail_acquire", {
          candidate: refs[1]!,
          statusOnly: true,
        }),
      ).toHaveProperty("structuredContent", {
        emailId: anotherShortcode,
        status: "ready",
      });
      expect((await read(anotherShortcode)).isError).toBe(true);

      const unrelated = await repairRun(home, target);
      expect(
        (
          await loadPurchaseRepairContext(ctx.db, unrelated.run.id)
        ).purchase?.emails.map(({ shortcode }) => shortcode),
      ).toEqual(linked ? [linked.cite.emailShortcode] : []);
      expect(
        await unrelated.itemize({ pageRef: undefined, emailShortcode }),
      ).toMatchObject({ status: "refused" });

      const [original] = await q()
        .select()
        .from(orderMail)
        .where(eq(orderMail.id, retained!.orderMailId!));
      const pointAt = (key: string | null) =>
        q()
          .update(orderMail)
          .set({ contentObjectKey: key })
          .where(eq(orderMail.id, original!.id));
      await pointAt("synthetic-replacement-key");
      expect((await read()).isError).toBe(true);
      await pointAt(original!.contentObjectKey);
      const setPurchaseAccess = (enabled: boolean) =>
        linked
          ? q()
              .update(email)
              .set({ deletedAt: enabled ? null : new Date() })
              .where(eq(email.id, linked.emailId))
          : q()
              .update(purchase)
              .set({
                purchaserOverrideId: enabled
                  ? member.ledgerPartyId
                  : otherParty.id,
              })
              .where(eq(purchase.id, target.id));
      await setPurchaseAccess(false);
      expect((await read()).isError).toBe(true);
      await expect(itemize()).rejects.toThrow("no longer active");
      await setPurchaseAccess(true);
      const revoke = async () => {
        await setAccess(false);
      };
      expect(await itemize(revoke)).toMatchObject({ status: "refused" });
      expect(await stateOf(target.id)).toEqual(before);
      expect(await q().$count(sourceOrderObservation)).toBe(0);
      expect((await read()).isError).toBe(true);
      await setAccess(true);
      if (cancellation) {
        await q().insert(orderMailEvent).values({
          orderMailId: another!.orderMailId!,
          event: "cancelled",
          orderId: null,
          sourceKey: "synthetic-cancellation",
        });
      }
      expect(
        await call("run", "investigation_mail_acquire", {
          candidate: refs[1]!,
          ...(!cancellation && { statusOnly: true }),
        }),
      ).toHaveProperty("structuredContent", {
        emailId: anotherShortcode,
        status: "ready",
      });
      expect(await read()).toHaveProperty(
        "structuredContent.checksum",
        retained!.checksum,
      );
      const getContent = vi.spyOn(productionOrderMailContentStorage, "get");
      const result = await itemize();
      expect(result).toMatchObject(
        cancellation
          ? { status: "refused", reason: "unclear_evidence" }
          : { status: "applied" },
      );
      expect(getContent.mock.calls).toEqual([[original!.contentObjectKey]]);
      getContent.mockRestore();
      expect(await q().$count(sourceOrderObservation)).toBe(
        cancellation ? 0 : 1,
      );
      if (cancellation) {
        await q()
          .update(orderMailEvent)
          .set({ supersededAt: new Date() })
          .where(eq(orderMailEvent.orderMailId, another!.orderMailId!));
      }
      const receipt = applied(cancellation ? await itemize() : result);
      expect(await lines(target.id)).toMatchObject(ITEMS);
      expect(await q().select().from(sourceOrderObservation)).toMatchObject([
        {
          emailId: retained!.id,
          checksum: retained!.checksum,
          ledgerPartyId: member.ledgerPartyId,
        },
      ]);
      await undo(target.id, receipt.receiptRef);
      expect(await stateOf(target.id)).toEqual(before);
      expect(
        await q().select().from(email).where(eq(email.id, retained!.id)),
      ).toMatchObject([
        {
          id: retained!.id,
          ledgerPartyId: owner.ledgerPartyId,
          status: "pending",
          checksum: retained!.checksum,
        },
      ]);
    },
  );
});
