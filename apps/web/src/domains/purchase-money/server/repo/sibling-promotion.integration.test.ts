import { randomUUID } from "node:crypto";

import { emailLinkEvidenceKind } from "@cubby/schemas/email-fields";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import type { ExtractedOrderCandidate } from "@cubby/schemas/purchase-import";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { createPurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { learnAcceptedSender } from "~/domains/purchase-import/server/repo/sender-attribution";
import { orderObservationFactKeys } from "~/domains/purchase-money/server/policy/payment-keys";
import { readKeyedOrderTargets } from "~/domains/purchase-money/server/repo/order-purchase-review";
import {
  reconcilePurchaseOrder,
  undoOrderSettlementSetFold,
} from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import {
  mailProofVendor,
  senderProofVendor,
} from "~/domains/purchase-money/server/repo/sender-vendors";
import { updatePurchases } from "~/domains/purchase/server/repo/purchase";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  email,
  emailPurchaseLink,
  expense,
  externalSource,
  financialTransactionAllocation,
  purchase,
  sourceOrderObservation,
  vendor,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

// Every member, Vendor, account, order number, email, item and amount here is synthetic.
describe("Whole Foods Market sibling seller attribution and post-match promotion", () => {
  const ctx = withTestDb();
  const orderDate = "2026-04-10";

  async function setupVendors(options?: { groceryAccounts?: number }) {
    const db = getDb(ctx.db);
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      userId: ctx.actor.userId,
      name: "Synthetic primary member",
    });
    const otherMember = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic secondary member",
    });
    const amazon = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Amazon",
      aliases: ["Amazon", "Amazon.com", "Amazon Tips"],
      website: "https://amazon.com",
    });
    const grocery = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Whole Foods Market",
      website: "https://www.wholefoodsmarket.com/",
    });
    const amazonAccount = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: amazon.id,
      ledgerPartyId: member.id,
    });
    const groceryAccountCount = options?.groceryAccounts ?? 1;
    const groceryAccounts = [];
    for (let i = 0; i < groceryAccountCount; i++) {
      groceryAccounts.push(
        await insertFieldsFixture(ctx.db, "vendorAccount", {
          vendorId: grocery.id,
          ledgerPartyId: member.id,
        }),
      );
    }
    const card = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic Card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.id,
      cardNumbers: [
        {
          last4: "4242",
          kind: "primary" as const,
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],
    });
    return {
      db,
      member,
      otherMember,
      amazon,
      grocery,
      amazonAccount,
      groceryAccount: groceryAccounts[0] ?? null,
      groceryAccounts,
      card,
    };
  }

  async function insertObservation(
    h: Awaited<ReturnType<typeof setupVendors>>,
    input: {
      vendorId: typeof purchase.$inferSelect.vendorId;
      orderId: string;
      candidate: Omit<ExtractedOrderCandidate, "payments"> & {
        payments?: ExtractedOrderCandidate["payments"];
      };
      emailId?: typeof email.$inferSelect.id | null;
      ledgerPartyId?: typeof purchase.$inferSelect.purchaserOverrideId;
      sourceKind?: "mail_message" | "browser_order";
    },
  ) {
    const obsId = randomUUID();
    const checksum = randomUUID().replace(/-/g, "").repeat(2);
    const candidate: ExtractedOrderCandidate = {
      ...input.candidate,
      payments: input.candidate.payments ?? [],
    };
    const obsBase = {
      id: obsId,
      vendorId: input.vendorId,
      orderKey: `order:${input.vendorId}:${input.orderId}`,
      purchaseId: null,
      emailId: input.emailId ?? null,
      sourceKind: input.sourceKind ?? ("mail_message" as const),
      sourceExternalKey: `synthetic:${obsId}`,
      sourceClaimId: null,
      ledgerPartyId: input.ledgerPartyId ?? h.member.id,
      extraction: {
        status: "ready" as const,
        candidate,
      },
    };
    await h.db.insert(sourceOrderObservation).values({
      ...obsBase,
      checksum,
      contentFingerprint: checksum,
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${obsId}`,
        ...orderObservationFactKeys(obsBase),
      ],
    });
    return obsId;
  }

  async function seedBankPlaceholder(
    h: Awaited<ReturnType<typeof setupVendors>>,
    input: {
      amountMinor: bigint;
      date: string;
      merchant: string;
      vendorId?: typeof purchase.$inferSelect.vendorId;
      vendorAccountId?: typeof purchase.$inferSelect.vendorAccountId;
    },
  ) {
    const tx = await seedBankTransaction(ctx.db, {
      accountId: h.card.id,
      kind: "purchase",
      status: "posted",
      amount: input.amountMinor,
      transactionDate: input.date,
      postedDate: input.date,
      merchant: input.merchant,
    });
    await h.db
      .insert(externalSource)
      .values({ slug: "monarch", label: "Monarch" })
      .onConflictDoNothing();
    const batch = await insertWithShortcode(ctx.db, "transactionImport", {
      source: "monarch",
      label: "Synthetic sibling import",
      fingerprint: `batch-${randomUUID()}`,
    });
    const strId = parseEntityId("sourceTransactionRecord", randomUUID());
    const providerId = `prov-${randomUUID()}`;
    await insertWithShortcode(ctx.db, "sourceTransactionRecord", {
      id: strId,
      eventId: strId,
      source: "monarch",
      batchId: batch.id,
      identityScope: `monarch:${h.card.id}`,
      identityKind: "provider",
      providerIdentity: `${providerId}:${strId}`,
      providerTransactionId: providerId,
      accountId: h.card.id,
      accountDescriptor: "Synthetic Card",
      statementDate: input.date,
      amount: input.amountMinor,
      providerAmount: input.amountMinor,
      rawDescription: input.merchant,
      providerStatus: "posted",
      factFingerprint: `${providerId}:${strId}`,
      acceptedTransactionId: tx.id,
    });
    const [placeholder] = await createPurchaseEventRecords(ctx.db, "purchase", [
      {
        vendorId: input.vendorId ?? h.amazon.id,
        vendorAccountId:
          input.vendorAccountId === undefined
            ? h.amazonAccount.id
            : input.vendorAccountId,
        orderId: null,
        date: input.date,
        statedTotal: input.amountMinor,
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: placeholder!.id,
        name: input.merchant,
        cost: input.amountMinor,
        date: input.date,
        costType: "materials",
        trade: "other",
        lineBasis: "allocation",
        lineKind: "principal",
        economicRole: "vendor",
        bookingTransactionCode: tx.shortcode,
      },
    ]);
    await h.db.insert(financialTransactionAllocation).values({
      transactionId: tx.id,
      purchaseId: placeholder!.id,
      amountMinor: input.amountMinor,
    });
    return { tx, placeholder: placeholder! };
  }

  it("proves Whole Foods Market vs Amazon from authenticated shared sibling mail and refuses ambiguous/forwarded/excluded mail", async () => {
    const h = await setupVendors();
    // Seed accepted observations from order-update@amazon.com on BOTH Amazon and
    // Whole Foods Market so sender attribution enters `shared` state.
    const [amzPurchase, wfmPurchase] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: h.amazon.id,
          vendorAccountId: h.amazonAccount.id,
          orderId: "111-0000001-0000001",
          date: "2026-03-01",
        },
        {
          vendorId: h.grocery.id,
          vendorAccountId: h.groceryAccount!.id,
          orderId: "111-0000001-0000002",
          date: "2026-03-02",
        },
      ],
    );
    const seedAcceptedSender = async (
      vendorId: typeof h.amazon.id,
      purchaseId: typeof purchase.$inferSelect.id,
      orderId: string,
      subject: string,
    ) => {
      const checksum = randomUUID().replace(/-/g, "").repeat(2);
      const mailRow = await insertFieldsFixture(ctx.db, "email", {
        ledgerPartyId: h.member.id,
        mailboxId: "synthetic-mailbox",
        messageId: randomUUID(),
        checksum,
        status: "completed",
        sender: '"Amazon.com" <order-update@amazon.com>',
        subject,
        receivedAt: new Date("2026-03-02T12:00:00Z"),
      });
      const obsId = randomUUID();
      await h.db.insert(sourceOrderObservation).values({
        id: obsId,
        vendorId,
        purchaseId,
        emailId: mailRow.id,
        ledgerPartyId: h.member.id,
        orderKey: `order:${vendorId}:${orderId}`,
        sourceKind: "mail_message",
        sourceExternalKey: `synthetic:${obsId}`,
        checksum,
        contentFingerprint: checksum,
        productBindings: [],
        extraction: {
          status: "ready",
          candidate: {
            orderId,
            merchant:
              vendorId === h.grocery.id ? "Whole Foods Market" : "Amazon",
            orderedAt: "2026-03-02",
            currency: "USD",
            printedGrandTotal: 15,
            sourceEvent: "confirmation",
            payments: [],
            lines: [
              { title: "Synthetic item", amount: 15, lineKind: "principal" },
            ],
          },
        },
        factKeys: [`row:SourceOrderObservation:${obsId}`],
      });
    };
    await seedAcceptedSender(
      h.amazon.id,
      amzPurchase!.id,
      "111-0000001-0000001",
      "Your Amazon.com order has shipped",
    );
    await seedAcceptedSender(
      h.grocery.id,
      wfmPurchase!.id,
      "111-0000001-0000002",
      "Your Whole Foods Market order has been received",
    );

    const authHeaders = {
      "authentication-results":
        "mx.google.com; dmarc=pass (p=QUARANTINE sp=QUARANTINE dis=NONE) header.from=amazon.com",
    };
    const makeMail = (input: {
      sender: string;
      subject: string;
      bodyText: string;
      headers?: Record<string, string>;
    }) => ({
      sender: input.sender,
      subject: input.subject,
      content: {
        snippet: null,
        bodyText: input.bodyText,
        bodyHtml: null,
        headers: {
          from: input.sender,
          to: "member@example.test",
          ...(input.headers ?? authHeaders),
        },
      },
      contentObjectKey: "synthetic/mail-key",
    });

    const wfmMail = makeMail({
      sender: '"Amazon.com" <order-update@amazon.com>',
      subject: "Your Whole Foods Market order has been received",
      bodyText:
        "Order Details: 111-0000001-0000010\nTake care, Whole Foods Market",
    });
    const wfmProof = await mailProofVendor(ctx.db, wfmMail);
    expect(wfmProof?.vendor.id).toBe(h.amazon.id);
    expect(wfmProof?.promotedSiblingVendor?.id).toBe(h.grocery.id);

    const freshMail = makeMail({
      sender: '"Amazon.com" <order-update@amazon.com>',
      subject: "Your Amazon Fresh order has been received",
      bodyText: "Order Details: 111-0000001-0000011\nTake care, Amazon Fresh",
    });
    const freshProof = await mailProofVendor(ctx.db, freshMail);
    expect(freshProof?.vendor.id).toBe(h.amazon.id);
    expect(freshProof?.promotedSiblingVendor).toBeUndefined();

    const ordinary365Mail = makeMail({
      sender: '"Amazon.com" <order-update@amazon.com>',
      subject: 'Ordered: "365 by Whole Foods Market, Synthetic Cereal"',
      bodyText: "Thanks for your Amazon.com order #111-0000001-0000012.",
    });
    const ordinary365Proof = await mailProofVendor(ctx.db, ordinary365Mail);
    expect(ordinary365Proof?.vendor.id).toBe(h.amazon.id);
    expect(ordinary365Proof?.promotedSiblingVendor).toBeUndefined();

    // Ambiguous shared mail with no affirmative Amazon or WFM seller signal -> null.
    const ambiguousMail = makeMail({
      sender: '"Amazon.com" <order-update@amazon.com>',
      subject: "Your delivery has arrived",
      bodyText: "Order #111-0000001-0000013 was left at your door.",
    });
    expect(await mailProofVendor(ctx.db, ambiguousMail)).toBeNull();

    // Forwarded or failed-auth shared mail -> null.
    const forwardedWfm = makeMail({
      sender: '"Amazon.com" <order-update@amazon.com>',
      subject: "Fwd: Your Whole Foods Market order has been received",
      bodyText:
        "---------- Forwarded message ---------\nTake care, Whole Foods Market",
    });
    expect(await mailProofVendor(ctx.db, forwardedWfm)).toBeNull();

    const failedAuthWfm = makeMail({
      sender: '"Amazon.com" <order-update@amazon.com>',
      subject: "Your Whole Foods Market order has been received",
      bodyText: "Take care, Whole Foods Market",
      headers: {
        "authentication-results":
          "mx.google.com; dmarc=fail header.from=amazon.com",
      },
    });
    expect(await mailProofVendor(ctx.db, failedAuthWfm)).toBeNull();

    // Unmapped/verified Amazon sender (`auto-confirm@amazon.com`) resolves WFM
    // seller mail to Amazon settlement + WFM promotion, and ordinary mail to Amazon.
    const autoConfirmWfm = makeMail({
      sender: '"Amazon.com" <auto-confirm@amazon.com>',
      subject: "Your Whole Foods Market order has been received",
      bodyText: "Take care, Whole Foods Market",
    });
    const autoConfirmWfmProof = await mailProofVendor(ctx.db, autoConfirmWfm);
    expect(autoConfirmWfmProof?.vendor.id).toBe(h.amazon.id);
    expect(autoConfirmWfmProof?.promotedSiblingVendor?.id).toBe(h.grocery.id);
    const autoConfirmOrdinary = makeMail({
      sender: '"Amazon.com" <auto-confirm@amazon.com>',
      subject: "Your Amazon.com order of Synthetic Kettle",
      bodyText: "Order #111-0000001-0000014",
    });
    expect(
      (await mailProofVendor(ctx.db, autoConfirmOrdinary))?.vendor.id,
    ).toBe(h.amazon.id);

    // Even if an Amazon address was learned onto Whole Foods Market, ordinary
    // Amazon Fresh / Amazon mail must NOT misclassify as WFM, ambiguous mail
    // must return null, and learnAcceptedSender refuses to learn `@amazon.com`
    // onto Whole Foods Market.
    await h.db
      .update(vendor)
      .set({
        orderEmailSenders: ["shipping-notify@amazon.com"],
        orderEmailSenderPolicies: { "shipping-notify@amazon.com": "learned" },
      })
      .where(eq(vendor.id, h.grocery.id));
    const learnedFresh = makeMail({
      sender: '"Amazon.com" <shipping-notify@amazon.com>',
      subject: "Your Amazon Fresh order has been received",
      bodyText: "Take care, Amazon Fresh",
    });
    const learnedFreshProof = await mailProofVendor(ctx.db, learnedFresh);
    expect(learnedFreshProof?.vendor.id).toBe(h.amazon.id);
    expect(learnedFreshProof?.promotedSiblingVendor).toBeUndefined();
    const learnedAmbiguous = makeMail({
      sender: '"Amazon.com" <shipping-notify@amazon.com>',
      subject: "Your delivery has arrived",
      bodyText: "Left at your door.",
    });
    expect(await mailProofVendor(ctx.db, learnedAmbiguous)).toBeNull();
    expect(
      await learnAcceptedSender(
        ctx.db,
        '"Amazon.com" <order-update@amazon.com>',
        h.grocery.id,
        ctx.actor,
      ),
    ).toBe(false);
    // Address-only `senderProofVendor` (used by named-vendor imports) must also
    // refuse to blindly attribute a WFM-assigned `@amazon.com` address to WFM.
    await h.db
      .update(vendor)
      .set({
        orderEmailSenders: ["shipping-notify@amazon.com"],
        orderEmailSenderPolicies: { "shipping-notify@amazon.com": "confirmed" },
      })
      .where(eq(vendor.id, h.grocery.id));
    expect(
      await senderProofVendor(
        ctx.db,
        '"Amazon.com" <shipping-notify@amazon.com>',
      ),
    ).toBeNull();
    const confirmedLearnedFresh = await mailProofVendor(ctx.db, learnedFresh);
    expect(confirmedLearnedFresh?.vendor.id).toBe(h.amazon.id);
    expect(confirmedLearnedFresh?.promotedSiblingVendor).toBeUndefined();

    // Explicit exclusion on Whole Foods Market blocks WFM resolution AND never
    // silently misfiles a WFM email under Amazon.
    await h.db
      .update(vendor)
      .set({
        orderEmailSenderPolicies: { "auto-confirm@amazon.com": "excluded" },
      })
      .where(eq(vendor.id, h.grocery.id));
    expect(await mailProofVendor(ctx.db, autoConfirmWfm)).toBeNull();
  });

  it("finds exact-order-ID same-member sibling targets within the reuse window and excludes other members or stale dates", async () => {
    const h = await setupVendors();
    const otherAmazonAccount = await insertFieldsFixture(
      ctx.db,
      "vendorAccount",
      {
        vendorId: h.amazon.id,
        ledgerPartyId: h.otherMember.id,
      },
    );
    const [ownRecent] = await createPurchaseEventRecords(ctx.db, "purchase", [
      {
        vendorId: h.amazon.id,
        vendorAccountId: h.amazonAccount.id,
        orderId: "111-0000002-0000001",
        date: "2026-04-08",
      },
      {
        vendorId: h.amazon.id,
        vendorAccountId: h.amazonAccount.id,
        orderId: "111-0000002-0000002",
        date: "2024-01-01",
      },
      {
        vendorId: h.amazon.id,
        vendorAccountId: otherAmazonAccount.id,
        orderId: "111-0000002-0000003",
        date: "2026-04-08",
      },
    ]);

    const targets = await readKeyedOrderTargets(ctx.db, {
      ledgerPartyId: h.member.id,
      vendorId: h.grocery.id,
      orderKeys: [
        "111-0000002-0000001",
        "111-0000002-0000002",
        "111-0000002-0000003",
      ],
      includeSiblings: true,
      receivedAt: new Date("2026-04-10T12:00:00Z"),
    });
    expect(targets.map((row) => row.purchaseId)).toEqual([
      ownRecent!.shortcode,
    ]);
  });

  it("promotes bank-first Amazon placeholder from linked/same-order WFM mail, preserves allocations, and stays on WFM across Amazon replay", async () => {
    const h = await setupVendors();
    const orderId = "111-0000003-0000001";
    const { tx, placeholder } = await seedBankPlaceholder(h, {
      amountMinor: moneyToMinor(32),
      date: orderDate,
      merchant: "Amazon.com*SYNTH001",
    });

    // Retain an authenticated order email with WFM seller proof and matching orderKey.
    const retainedWfm = await retainedMailFixture(ctx.db, {
      ledgerPartyId: h.member.id,
      vendorId: h.amazon.id,
      messageId: `msg-${orderId}`,
      checksum: randomUUID().replace(/-/g, "").repeat(2),
      sender: '"Amazon.com" <order-update@amazon.com>',
      subject: "Your Whole Foods Market order has been received",
      receivedAt: new Date(`${orderDate}T14:00:00Z`),
      orderKeys: [orderId],
      content: {
        snippet: null,
        bodyText: `Order Details: ${orderId}\nTake care, Whole Foods Market`,
        bodyHtml: null,
        headers: {
          from: '"Amazon.com" <order-update@amazon.com>',
          to: "member@example.test",
          "authentication-results":
            "mx.google.com; dmarc=pass header.from=amazon.com",
        },
      },
    });
    const mailProof = await mailProofVendor(ctx.db, retainedWfm);
    expect(mailProof?.vendor.id).toBe(h.amazon.id);
    expect(mailProof?.promotedSiblingVendor?.id).toBe(h.grocery.id);

    const obsId = await insertObservation(h, {
      vendorId: mailProof!.vendor.id,
      orderId,
      emailId: retainedWfm.emailId,
      sourceKind: "mail_message",
      candidate: {
        orderId,
        merchant: "Synthetic Amazon",
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 32,
        sourceEvent: "confirmation",
        lines: [
          { title: "Synthetic Greens", amount: 18, lineKind: "principal" },
          { title: "Synthetic Yogurt", amount: 14, lineKind: "principal" },
        ],
        payments: [
          {
            amount: 32,
            tender: "card",
            cardLastFour: "4242",
            chargedAt: `${orderDate}T12:00:00.000Z`,
          },
        ],
      },
    });

    const outcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obsId },
      { actor: ctx.actor },
    );
    expect(outcome).toEqual(
      expect.objectContaining({
        kind: "enriched_bank_purchase",
        purchaseId: placeholder.id,
      }),
    );

    const [after] = await h.db
      .select()
      .from(purchase)
      .where(eq(purchase.id, placeholder.id));
    expect(after).toMatchObject({
      vendorId: h.grocery.id,
      vendorAccountId: h.groceryAccount!.id,
      orderId,
    });
    const allocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(eq(financialTransactionAllocation.purchaseId, placeholder.id));
    expect(allocs).toHaveLength(1);
    expect(allocs[0]!.transactionId).toBe(tx.id);
    expect(allocs[0]!.amountMinor).toBe(moneyToMinor(32));

    // Re-importing the exact same order from Amazon MUST stay on Whole Foods
    // Market and create zero duplicate Purchases.
    const replayObsId = await insertObservation(h, {
      vendorId: h.amazon.id,
      orderId,
      sourceKind: "browser_order",
      emailId: retainedWfm.emailId,
      candidate: {
        orderId,
        merchant: "Synthetic Amazon",
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 32,
        sourceEvent: "confirmation",
        lines: [
          { title: "Synthetic Greens", amount: 18, lineKind: "principal" },
          { title: "Synthetic Yogurt", amount: 14, lineKind: "principal" },
        ],
        payments: [
          {
            amount: 32,
            tender: "card",
            cardLastFour: "4242",
            chargedAt: `${orderDate}T12:00:00.000Z`,
          },
        ],
      },
    });
    const replay = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: replayObsId },
      { actor: ctx.actor },
    );
    expect(replay.kind).toBe("noop");
    const livePurchases = await h.db
      .select({ id: purchase.id, vendorId: purchase.vendorId })
      .from(purchase)
      .where(and(eq(purchase.orderId, orderId), notDeleted(purchase)));
    expect(livePurchases).toEqual([
      { id: placeholder.id, vendorId: h.grocery.id },
    ]);
  });

  it("folds split Amazon grocery + Amazon Tips charges on Amazon and promotes the surviving Purchase atomically to Whole Foods Market", async () => {
    const h = await setupVendors();
    const orderId = "111-0000004-0000001";
    const seedVerifiedAmazonCharge = async (
      amountMinor: bigint,
      merchant: string,
    ) => {
      const tx = await seedBankTransaction(ctx.db, {
        accountId: h.card.id,
        kind: "purchase",
        status: "posted",
        amount: amountMinor,
        transactionDate: orderDate,
        postedDate: orderDate,
        merchant,
      });
      await h.db
        .insert(externalSource)
        .values({ slug: "monarch", label: "Monarch" })
        .onConflictDoNothing();
      const batch = await insertWithShortcode(ctx.db, "transactionImport", {
        source: "monarch",
        label: "Synthetic split-tip import",
        fingerprint: `batch-${randomUUID()}`,
      });
      const strId = parseEntityId("sourceTransactionRecord", randomUUID());
      const providerId = `prov-${randomUUID()}`;
      await insertWithShortcode(ctx.db, "sourceTransactionRecord", {
        id: strId,
        eventId: strId,
        source: "monarch",
        batchId: batch.id,
        identityScope: `monarch:${h.card.id}`,
        identityKind: "provider",
        providerIdentity: `${providerId}:${strId}`,
        providerTransactionId: providerId,
        accountId: h.card.id,
        accountDescriptor: "Synthetic Card",
        statementDate: orderDate,
        amount: amountMinor,
        providerAmount: amountMinor,
        rawDescription: merchant,
        providerStatus: "posted",
        factFingerprint: `${providerId}:${strId}`,
        acceptedTransactionId: tx.id,
      });
      const booked = await reconcilePurchaseOrder(
        ctx.db,
        { kind: "transaction", transactionId: tx.id },
        { actor: ctx.actor },
      );
      expect(booked.kind).toBe("created_from_transaction");
      return { tx };
    };
    const main = await seedVerifiedAmazonCharge(moneyToMinor(50), "Amazon.com");
    const tip = await seedVerifiedAmazonCharge(moneyToMinor(5), "Amazon Tips");
    // Drop the "Amazon Tips" alias before promotion so it is a non-alias
    // descriptor: convergeSiblingOrderVendor must still downgrade its
    // confirmsMerchant flag rather than letting the moved allocation self-vote.
    await h.db
      .update(vendor)
      .set({ aliases: ["Amazon", "Amazon.com"] })
      .where(eq(vendor.id, h.amazon.id));

    const obsId = await insertObservation(h, {
      vendorId: h.amazon.id,
      orderId,
      sourceKind: "browser_order",
      candidate: {
        orderId,
        merchant: "Whole Foods Market",
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 55,
        sourceEvent: "confirmation",
        lines: [
          { title: "Synthetic Produce Box", amount: 50, lineKind: "principal" },
          { title: "Driver tip", amount: 5, lineKind: "tip" },
        ],
        payments: [
          {
            amount: 50,
            tender: "card",
            cardLastFour: "4242",
            chargedAt: `${orderDate}T12:00:00.000Z`,
          },
          {
            amount: 5,
            tender: "card",
            cardLastFour: "4242",
            chargedAt: `${orderDate}T12:05:00.000Z`,
          },
        ],
      },
    });

    const outcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obsId },
      { actor: ctx.actor },
    );
    expect(outcome).toEqual(
      expect.objectContaining({ kind: "merged_duplicate" }),
    );

    const live = await h.db
      .select()
      .from(purchase)
      .where(and(eq(purchase.orderId, orderId), notDeleted(purchase)));
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({
      vendorId: h.grocery.id,
      vendorAccountId: h.groceryAccount!.id,
      orderId,
    });
    const allocs = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(eq(financialTransactionAllocation.purchaseId, live[0]!.id));
    expect(allocs.map((a) => a.transactionId).sort()).toEqual(
      [main.tx.id, tip.tx.id].sort(),
    );
    // Amazon.com / Amazon Tips descriptors match Amazon, not the promoted
    // Whole Foods Market Vendor, so confirmsMerchant must be downgraded to false.
    expect(allocs.every((a) => !a.confirmsMerchant)).toBe(true);

    // Undo of the promoted split-payment fold MUST verify the post-promotion
    // digest cleanly and restore both retired Amazon bank lumps.
    const [foldDecision] = await h.db
      .select({ value: decision.value })
      .from(decision)
      .where(
        and(
          eq(decision.subject, `settlementSetFold:${live[0]!.id}`),
          eq(decision.slot, "settlementSetFold"),
        ),
      )
      .limit(1);
    const foldId = (foldDecision!.value as { foldId: string }).foldId;
    const undone = await undoOrderSettlementSetFold(
      ctx.db,
      {
        purchaseId: live[0]!.id,
        foldId,
      },
      ctx.actor,
    );
    expect(undone.replayed).toBe(false);
    expect(undone.restoredLumpPurchaseIds).toHaveLength(2);
    const liveAfterUndo = await h.db
      .select({ id: purchase.id, vendorId: purchase.vendorId })
      .from(purchase)
      .where(notDeleted(purchase));
    expect(liveAfterUndo).toHaveLength(2);
    expect(liveAfterUndo.every((row) => row.vendorId === h.amazon.id)).toBe(
      true,
    );
    const allocsAfterUndo = await h.db
      .select()
      .from(financialTransactionAllocation)
      .where(notDeleted(financialTransactionAllocation));
    expect(allocsAfterUndo).toHaveLength(2);
    expect(allocsAfterUndo.every((a) => a.confirmsMerchant)).toBe(true);
  });

  it("settles a subsequent Amazon bank charge onto an order-first promoted WFM Purchase without duplicating, while ignoring unrelated in-store WFM Purchases", async () => {
    const h = await setupVendors();
    const orderId = "111-0000003-0000099";
    const retainedWfm = await retainedMailFixture(ctx.db, {
      ledgerPartyId: h.member.id,
      vendorId: h.amazon.id,
      messageId: `msg-order-first-${orderId}`,
      checksum: randomUUID().replace(/-/g, "").repeat(2),
      sender: '"Amazon.com" <order-update@amazon.com>',
      subject: "Your Whole Foods Market order has been received",
      receivedAt: new Date(`${orderDate}T10:00:00Z`),
      orderKeys: [orderId],
      content: {
        snippet: null,
        bodyText: `Order Details: ${orderId}\nTake care, Whole Foods Market`,
        bodyHtml: null,
        headers: {
          from: '"Amazon.com" <order-update@amazon.com>',
          to: "member@example.test",
          "authentication-results":
            "mx.google.com; dmarc=pass header.from=amazon.com",
        },
      },
    });
    const obsId = await insertObservation(h, {
      vendorId: h.amazon.id,
      orderId,
      emailId: retainedWfm.emailId,
      sourceKind: "mail_message",
      candidate: {
        orderId,
        merchant: "Whole Foods Market",
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 41,
        sourceEvent: "confirmation",
        lines: [
          { title: "Synthetic Groceries", amount: 41, lineKind: "principal" },
        ],
      },
    });
    const created = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obsId },
      { actor: ctx.actor },
    );
    expect(created.kind).toBe("created_from_order");
    if (created.kind !== "created_from_order") return;
    const promotedPurchaseId = parseEntityId("purchase", created.purchaseId);

    // Seed an unrelated in-store WFM Purchase on the same day for $29 (NO Amazon observation).
    const [inStoreWfm] = await createPurchaseEventRecords(ctx.db, "purchase", [
      {
        vendorId: h.grocery.id,
        vendorAccountId: h.groceryAccount!.id,
        orderId: "INSTORE-001",
        date: orderDate,
        statedTotal: moneyToMinor(29),
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: inStoreWfm!.id,
        name: "Synthetic In-Store Item",
        cost: moneyToMinor(29),
        date: orderDate,
        costType: "materials",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
    ]);

    // Subsequent Amazon bank charge for $41 settles onto the promoted WFM Purchase (no duplicate!).
    const amazonCharge = await seedBankTransaction(ctx.db, {
      accountId: h.card.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(41),
      transactionDate: orderDate,
      postedDate: orderDate,
      merchant: "Amazon.com",
    });
    const settled = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: amazonCharge.id },
      { actor: ctx.actor },
    );
    expect(settled).toMatchObject({
      kind: "allocated_existing",
      purchaseId: promotedPurchaseId,
    });

    // An Amazon bank charge for $29 MUST NOT match the unrelated in-store WFM Purchase.
    const unrelatedCharge = await seedBankTransaction(ctx.db, {
      accountId: h.card.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(29),
      transactionDate: orderDate,
      postedDate: orderDate,
      merchant: "Amazon.com",
    });
    const standalone = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: unrelatedCharge.id },
      { actor: ctx.actor },
    );
    expect(standalone.kind).toBe("created_from_transaction");
    expect("purchaseId" in standalone ? standalone.purchaseId : null).not.toBe(
      inStoreWfm!.id,
    );

    // An anchored Amazon bank charge (carrying the printed order number in
    // rawDescription) MUST also settle onto an order-first promoted WFM Purchase
    // instead of returning awaiting_shipment_payment_proof.
    const anchoredOrderId = "111-0000003-0000098";
    const anchoredMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: h.member.id,
      vendorId: h.amazon.id,
      messageId: `msg-anchored-${anchoredOrderId}`,
      checksum: randomUUID().replace(/-/g, "").repeat(2),
      sender: '"Amazon.com" <order-update@amazon.com>',
      subject: "Your Whole Foods Market order has been received",
      receivedAt: new Date(`${orderDate}T11:00:00Z`),
      orderKeys: [anchoredOrderId],
      content: {
        snippet: null,
        bodyText: `Order Details: ${anchoredOrderId}\nTake care, Whole Foods Market`,
        bodyHtml: null,
        headers: {
          from: '"Amazon.com" <order-update@amazon.com>',
          to: "member@example.test",
          "authentication-results":
            "mx.google.com; dmarc=pass header.from=amazon.com",
        },
      },
    });
    const anchoredObsId = await insertObservation(h, {
      vendorId: h.amazon.id,
      orderId: anchoredOrderId,
      emailId: anchoredMail.emailId,
      sourceKind: "mail_message",
      candidate: {
        orderId: anchoredOrderId,
        merchant: "Whole Foods Market",
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 33,
        sourceEvent: "confirmation",
        lines: [
          { title: "Synthetic Groceries", amount: 33, lineKind: "principal" },
        ],
      },
    });
    const anchoredCreated = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: anchoredObsId },
      { actor: ctx.actor },
    );
    expect(anchoredCreated.kind).toBe("created_from_order");
    if (anchoredCreated.kind !== "created_from_order") return;
    const anchoredPurchaseId = parseEntityId(
      "purchase",
      anchoredCreated.purchaseId,
    );
    const anchoredCharge = await seedBankTransaction(ctx.db, {
      accountId: h.card.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(33),
      transactionDate: orderDate,
      postedDate: orderDate,
      merchant: "Amazon.com",
      rawDescription: `Amazon.com Order #${anchoredOrderId}`,
    });
    const anchoredSettled = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "transaction", transactionId: anchoredCharge.id },
      { actor: ctx.actor },
    );
    expect(anchoredSettled).toMatchObject({
      kind: "allocated_existing",
      purchaseId: anchoredPurchaseId,
    });
  });

  it("pins purchaserOverrideId when promoting with 0 Whole Foods Market accounts", async () => {
    const h = await setupVendors({ groceryAccounts: 0 });
    const orderId = "111-0000005-0000000";
    const obsId = await insertObservation(h, {
      vendorId: h.amazon.id,
      orderId,
      sourceKind: "browser_order",
      candidate: {
        orderId,
        merchant: "Whole Foods Market",
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 22,
        sourceEvent: "confirmation",
        lines: [
          { title: "Synthetic Bread", amount: 22, lineKind: "principal" },
        ],
      },
    });
    const outcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obsId },
      { actor: ctx.actor },
    );
    expect(outcome.kind).toBe("created_from_order");
    if (outcome.kind !== "created_from_order") return;
    const [created] = await h.db
      .select()
      .from(purchase)
      .where(eq(purchase.id, parseEntityId("purchase", outcome.purchaseId)));
    expect(created).toMatchObject({
      vendorId: h.grocery.id,
      vendorAccountId: null,
      purchaserOverrideId: h.member.id,
    });
  });

  it("refuses cross-member promotion without overwriting another member's Amazon Purchase", async () => {
    const h = await setupVendors();
    const otherAmazonAccount = await insertFieldsFixture(
      ctx.db,
      "vendorAccount",
      {
        vendorId: h.amazon.id,
        ledgerPartyId: h.otherMember.id,
      },
    );
    const orderId = "111-0000005-0000002";
    const [otherPurchase] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: h.amazon.id,
          vendorAccountId: otherAmazonAccount.id,
          orderId,
          date: orderDate,
          statedTotal: moneyToMinor(22),
        },
      ],
    );
    const obsId = randomUUID();
    const checksum = randomUUID().replace(/-/g, "").repeat(2);
    const crossMemberCandidate: ExtractedOrderCandidate = {
      orderId,
      merchant: "Whole Foods Market",
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 22,
      sourceEvent: "confirmation",
      payments: [],
      lines: [{ title: "Synthetic Bread", amount: 22, lineKind: "principal" }],
    };
    const crossObsBase = {
      id: obsId,
      vendorId: h.amazon.id,
      orderKey: `order:${h.amazon.id}:${orderId}`,
      purchaseId: otherPurchase!.id,
      emailId: null,
      sourceKind: "browser_order" as const,
      sourceExternalKey: `synthetic:${obsId}`,
      sourceClaimId: null,
      ledgerPartyId: h.member.id,
      extraction: { status: "ready" as const, candidate: crossMemberCandidate },
    };
    await h.db.insert(sourceOrderObservation).values({
      ...crossObsBase,
      checksum,
      contentFingerprint: checksum,
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${obsId}`,
        ...orderObservationFactKeys(crossObsBase),
      ],
    });
    const outcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obsId },
      { actor: ctx.actor },
    );
    expect(outcome.kind).not.toBe("enriched_bank_purchase");
    const [untouched] = await h.db
      .select()
      .from(purchase)
      .where(eq(purchase.id, otherPurchase!.id));
    expect(untouched).toMatchObject({
      vendorId: h.amazon.id,
      vendorAccountId: otherAmazonAccount.id,
    });
  });

  it("refuses ownerless promotion when neither target account nor proven member owner exists", async () => {
    const h = await setupVendors({ groceryAccounts: 0 });
    const orderId = "111-0000005-0000009";
    const [unowned] = await createPurchaseEventRecords(ctx.db, "purchase", [
      {
        vendorId: h.amazon.id,
        vendorAccountId: null,
        purchaserOverrideId: null,
        orderId,
        date: orderDate,
        statedTotal: moneyToMinor(18),
      },
    ]);
    const obsId = randomUUID();
    const checksum = randomUUID().replace(/-/g, "").repeat(2);
    const candidate: ExtractedOrderCandidate = {
      orderId,
      merchant: "Whole Foods Market",
      orderedAt: orderDate,
      currency: "USD",
      printedGrandTotal: 18,
      sourceEvent: "confirmation",
      payments: [],
      lines: [{ title: "Synthetic Fruit", amount: 18, lineKind: "principal" }],
    };
    const obsBase = {
      id: obsId,
      vendorId: h.amazon.id,
      orderKey: `order:${h.amazon.id}:${orderId}`,
      purchaseId: unowned!.id,
      emailId: null,
      sourceKind: "mail_message" as const,
      sourceExternalKey: `synthetic:${obsId}`,
      sourceClaimId: null,
      ledgerPartyId: null,
      extraction: { status: "ready" as const, candidate },
    };
    await h.db.insert(sourceOrderObservation).values({
      ...obsBase,
      checksum,
      contentFingerprint: checksum,
      productBindings: [],
      factKeys: [
        `row:SourceOrderObservation:${obsId}`,
        ...orderObservationFactKeys(obsBase),
      ],
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: obsId },
      { actor: ctx.actor },
    );
    const [after] = await h.db
      .select()
      .from(purchase)
      .where(eq(purchase.id, unowned!.id));
    expect(after).toMatchObject({
      vendorId: h.amazon.id,
      vendorAccountId: null,
      purchaserOverrideId: null,
    });
  });

  it("keeps Amazon Fresh, 365-brand ordinary orders, and conflicting WFM+Fresh evidence under Amazon, and promotes cancelled WFM orders", async () => {
    const h = await setupVendors();

    // 1. Amazon Fresh stays on Amazon even if a WFM-like email exists? No, Fresh alone stays Amazon.
    const freshOrderId = "111-0000006-0000001";
    const freshObs = await insertObservation(h, {
      vendorId: h.amazon.id,
      orderId: freshOrderId,
      candidate: {
        orderId: freshOrderId,
        merchant: "Amazon Fresh",
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 28,
        sourceEvent: "confirmation",
        lines: [{ title: "Synthetic Milk", amount: 28, lineKind: "principal" }],
      },
    });
    const freshOutcome = await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: freshObs },
      { actor: ctx.actor },
    );
    expect(freshOutcome.kind).toBe("created_from_order");

    // 2. Ordinary Amazon order containing 365-brand item stays on Amazon.
    const brand365OrderId = "111-0000006-0000002";
    const brand365Obs = await insertObservation(h, {
      vendorId: h.amazon.id,
      orderId: brand365OrderId,
      candidate: {
        orderId: brand365OrderId,
        merchant: "Amazon",
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 12,
        sourceEvent: "confirmation",
        lines: [
          {
            title: "365 by Whole Foods Market Synthetic Beans",
            amount: 12,
            lineKind: "principal",
          },
        ],
      },
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: brand365Obs },
      { actor: ctx.actor },
    );

    // 3. Conflicting retained WFM + Amazon Fresh emails on same order stays on Amazon.
    const conflictOrderId = "111-0000006-0000003";
    await retainedMailFixture(ctx.db, {
      ledgerPartyId: h.member.id,
      vendorId: h.amazon.id,
      messageId: `msg-wfm-${conflictOrderId}`,
      checksum: randomUUID().replace(/-/g, "").repeat(2),
      sender: '"Amazon.com" <order-update@amazon.com>',
      subject: "Your Whole Foods Market order has been received",
      receivedAt: new Date(`${orderDate}T12:00:00Z`),
      orderKeys: [conflictOrderId],
      content: {
        snippet: null,
        bodyText: `Order Details: ${conflictOrderId}\nTake care, Whole Foods Market`,
        bodyHtml: null,
        headers: {
          from: '"Amazon.com" <order-update@amazon.com>',
          to: "member@example.test",
          "authentication-results":
            "mx.google.com; dmarc=pass header.from=amazon.com",
        },
      },
    });
    await retainedMailFixture(ctx.db, {
      ledgerPartyId: h.member.id,
      vendorId: h.amazon.id,
      messageId: `msg-fresh-${conflictOrderId}`,
      checksum: randomUUID().replace(/-/g, "").repeat(2),
      sender: '"Amazon.com" <order-update@amazon.com>',
      subject: "Your Amazon Fresh order has been received",
      receivedAt: new Date(`${orderDate}T12:05:00Z`),
      orderKeys: [conflictOrderId],
      content: {
        snippet: null,
        bodyText: `Order Details: ${conflictOrderId}\nTake care, Amazon Fresh`,
        bodyHtml: null,
        headers: {
          from: '"Amazon.com" <order-update@amazon.com>',
          to: "member@example.test",
          "authentication-results":
            "mx.google.com; dmarc=pass header.from=amazon.com",
        },
      },
    });

    // 3b. Unauthenticated / forwarded retained WFM mail must NOT promote.
    const unauthOrderId = "111-0000006-0000005";
    const unauthMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: h.member.id,
      vendorId: h.amazon.id,
      messageId: `msg-unauth-${unauthOrderId}`,
      checksum: randomUUID().replace(/-/g, "").repeat(2),
      sender: '"Amazon.com" <order-update@amazon.com>',
      subject: "Your Whole Foods Market order has been received",
      receivedAt: new Date(`${orderDate}T12:10:00Z`),
      orderKeys: [unauthOrderId],
      content: {
        snippet: null,
        bodyText: `Order Details: ${unauthOrderId}\nTake care, Whole Foods Market`,
        bodyHtml: null,
        headers: {
          from: '"Amazon.com" <order-update@amazon.com>',
          to: "member@example.test",
          "authentication-results":
            "mx.google.com; dmarc=fail header.from=amazon.com",
        },
      },
    });
    const unauthObs = await insertObservation(h, {
      vendorId: h.amazon.id,
      orderId: unauthOrderId,
      emailId: unauthMail.emailId,
      candidate: {
        orderId: unauthOrderId,
        merchant: "Amazon",
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 19,
        sourceEvent: "confirmation",
        lines: [{ title: "Synthetic item", amount: 19, lineKind: "principal" }],
      },
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: unauthObs },
      { actor: ctx.actor },
    );
    const conflictObs = await insertObservation(h, {
      vendorId: h.amazon.id,
      orderId: conflictOrderId,
      candidate: {
        orderId: conflictOrderId,
        merchant: "Amazon",
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 20,
        sourceEvent: "confirmation",
        lines: [{ title: "Synthetic item", amount: 20, lineKind: "principal" }],
      },
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: conflictObs },
      { actor: ctx.actor },
    );

    // 3c. Mail observation whose extracted merchant says Whole Foods Market
    // WITHOUT an authenticated retained mail must NOT bypass authentication.
    const unretainedMailOrderId = "111-0000006-0000006";
    const unretainedMailObs = await insertObservation(h, {
      vendorId: h.amazon.id,
      orderId: unretainedMailOrderId,
      sourceKind: "mail_message",
      candidate: {
        orderId: unretainedMailOrderId,
        merchant: "Whole Foods Market",
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 17,
        sourceEvent: "confirmation",
        lines: [{ title: "Synthetic item", amount: 17, lineKind: "principal" }],
      },
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: unretainedMailObs },
      { actor: ctx.actor },
    );

    // 3d. Authenticated conflicting email (WFM subject + Amazon Fresh footer)
    // must poison promotion even when another clean WFM email exists for the same order.
    const poisonedOrderId = "111-0000006-0000007";
    const cleanWfmMail = await retainedMailFixture(ctx.db, {
      ledgerPartyId: h.member.id,
      vendorId: h.amazon.id,
      messageId: `msg-clean-wfm-${poisonedOrderId}`,
      checksum: randomUUID().replace(/-/g, "").repeat(2),
      sender: '"Amazon.com" <order-update@amazon.com>',
      subject: "Your Whole Foods Market order has been received",
      receivedAt: new Date(`${orderDate}T12:20:00Z`),
      orderKeys: [poisonedOrderId],
      content: {
        snippet: null,
        bodyText: `Order Details: ${poisonedOrderId}\nTake care, Whole Foods Market`,
        bodyHtml: null,
        headers: {
          from: '"Amazon.com" <order-update@amazon.com>',
          to: "member@example.test",
          "authentication-results":
            "mx.google.com; dmarc=pass header.from=amazon.com",
        },
      },
    });
    await retainedMailFixture(ctx.db, {
      ledgerPartyId: h.member.id,
      vendorId: h.amazon.id,
      messageId: `msg-mixed-conflict-${poisonedOrderId}`,
      checksum: randomUUID().replace(/-/g, "").repeat(2),
      sender: '"Amazon.com" <order-update@amazon.com>',
      subject: "Your Whole Foods Market order has been received",
      receivedAt: new Date(`${orderDate}T12:25:00Z`),
      orderKeys: [poisonedOrderId],
      content: {
        snippet: null,
        bodyText: `Order Details: ${poisonedOrderId}\nTake care, Amazon Fresh`,
        bodyHtml: null,
        headers: {
          from: '"Amazon.com" <order-update@amazon.com>',
          to: "member@example.test",
          "authentication-results":
            "mx.google.com; dmarc=pass header.from=amazon.com",
        },
      },
    });
    const poisonedObs = await insertObservation(h, {
      vendorId: h.amazon.id,
      orderId: poisonedOrderId,
      emailId: cleanWfmMail.emailId,
      sourceKind: "mail_message",
      candidate: {
        orderId: poisonedOrderId,
        merchant: "Whole Foods Market",
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 21,
        sourceEvent: "confirmation",
        lines: [{ title: "Synthetic item", amount: 21, lineKind: "principal" }],
      },
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: poisonedObs },
      { actor: ctx.actor },
    );

    // 3e. Cross-source Fresh conflict: a browser WFM merchant MUST NOT promote
    // when an authenticated Amazon Fresh email exists for the same order.
    const crossConflictOrderId = "111-0000006-0000008";
    await retainedMailFixture(ctx.db, {
      ledgerPartyId: h.member.id,
      vendorId: h.amazon.id,
      messageId: `msg-cross-fresh-${crossConflictOrderId}`,
      checksum: randomUUID().replace(/-/g, "").repeat(2),
      sender: '"Amazon.com" <order-update@amazon.com>',
      subject: "Your Amazon Fresh order has been received",
      receivedAt: new Date(`${orderDate}T12:30:00Z`),
      orderKeys: [crossConflictOrderId],
      content: {
        snippet: null,
        bodyText: `Order Details: ${crossConflictOrderId}\nTake care, Amazon Fresh`,
        bodyHtml: null,
        headers: {
          from: '"Amazon.com" <order-update@amazon.com>',
          to: "member@example.test",
          "authentication-results":
            "mx.google.com; dmarc=pass header.from=amazon.com",
        },
      },
    });
    const crossBrowserObs = await insertObservation(h, {
      vendorId: h.amazon.id,
      orderId: crossConflictOrderId,
      sourceKind: "browser_order",
      candidate: {
        orderId: crossConflictOrderId,
        merchant: "Whole Foods Market",
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 23,
        sourceEvent: "confirmation",
        lines: [{ title: "Synthetic item", amount: 23, lineKind: "principal" }],
      },
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: crossBrowserObs },
      { actor: ctx.actor },
    );

    // 4. Cancelled WFM order promotes existing Amazon Purchase to Whole Foods Market.
    const cancelOrderId = "111-0000006-0000004";
    const [existingToCancel] = await createPurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          vendorId: h.amazon.id,
          vendorAccountId: h.amazonAccount.id,
          orderId: cancelOrderId,
          date: orderDate,
          statedTotal: moneyToMinor(25),
        },
      ],
    );
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: existingToCancel!.id,
        name: "Synthetic canceled bag",
        cost: moneyToMinor(25),
        date: orderDate,
        costType: "materials",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
    ]);
    const cancelObs = await insertObservation(h, {
      vendorId: h.amazon.id,
      orderId: cancelOrderId,
      sourceKind: "browser_order",
      candidate: {
        orderId: cancelOrderId,
        merchant: "Whole Foods Market",
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 25,
        sourceEvent: "cancelled",
        lines: [
          {
            title: "Synthetic canceled bag",
            amount: 25,
            lineKind: "principal",
          },
        ],
      },
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: cancelObs },
      { actor: ctx.actor },
    );

    const rows = await h.db
      .select({ orderId: purchase.orderId, vendorId: purchase.vendorId })
      .from(purchase)
      .where(notDeleted(purchase));
    const byOrder = new Map(rows.map((r) => [r.orderId, r.vendorId]));
    expect(byOrder.get(freshOrderId)).toBe(h.amazon.id);
    expect(byOrder.get(brand365OrderId)).toBe(h.amazon.id);
    expect(byOrder.get(conflictOrderId)).toBe(h.amazon.id);
    expect(byOrder.get(unauthOrderId)).toBe(h.amazon.id);
    expect(byOrder.get(unretainedMailOrderId)).toBe(h.amazon.id);
    expect(byOrder.get(poisonedOrderId)).toBe(h.amazon.id);
    expect(byOrder.get(crossConflictOrderId)).toBe(h.amazon.id);
    expect(byOrder.get(cancelOrderId)).toBe(h.grocery.id);
  });

  it("supports reversible backfill via updatePurchases without losing expenses, allocations, mail links, or purchaser, and Amazon re-import keeps it on WFM", async () => {
    const h = await setupVendors();
    const orderId = "111-0000007-0000001";
    const tx = await seedBankTransaction(ctx.db, {
      accountId: h.card.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(45),
      transactionDate: orderDate,
      postedDate: orderDate,
      merchant: "Amazon.com*SYNTHBACKFILL",
    });
    const [existing] = await createPurchaseEventRecords(ctx.db, "purchase", [
      {
        vendorId: h.amazon.id,
        vendorAccountId: h.amazonAccount.id,
        orderId,
        date: orderDate,
        statedTotal: moneyToMinor(45),
      },
    ]);
    await createPurchaseEventRecords(ctx.db, "expense", [
      {
        purchaseId: existing!.id,
        name: "Synthetic Produce",
        cost: moneyToMinor(25),
        date: orderDate,
        costType: "materials",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
      {
        purchaseId: existing!.id,
        name: "Synthetic Cheese",
        cost: moneyToMinor(20),
        date: orderDate,
        costType: "materials",
        trade: "other",
        lineBasis: "item_line",
        lineKind: "principal",
        economicRole: "vendor",
      },
    ]);
    await h.db.insert(financialTransactionAllocation).values({
      transactionId: tx.id,
      purchaseId: existing!.id,
      amountMinor: moneyToMinor(45),
    });
    const linkedEmail = await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: h.member.id,
      mailboxId: "synthetic-mailbox",
      messageId: randomUUID(),
      checksum: randomUUID().replace(/-/g, "").repeat(2),
      status: "completed",
      sender: '"Amazon.com" <order-update@amazon.com>',
      subject: "Your Whole Foods Market order has been delivered",
      receivedAt: new Date(`${orderDate}T16:00:00Z`),
      orderKeys: ["111-0000007-0000001"],
    });
    await h.db.insert(emailPurchaseLink).values({
      emailId: linkedEmail.id,
      purchaseId: existing!.id,
      kind: emailLinkEvidenceKind.enum.linked,
      source: null,
      acceptedAt: new Date(`${orderDate}T16:05:00Z`),
    });

    const purchaseCode = parseShortcodeFor("purchase", existing!.shortcode);
    const groceryCode = parseShortcodeFor("vendor", h.grocery.shortcode);
    const groceryAcctCode = parseShortcodeFor(
      "vendorAccount",
      h.groceryAccount!.shortcode,
    );
    const amazonCode = parseShortcodeFor("vendor", h.amazon.shortcode);
    const amazonAcctCode = parseShortcodeFor(
      "vendorAccount",
      h.amazonAccount.shortcode,
    );

    // Move Amazon -> Whole Foods Market
    await updatePurchases(
      ctx.db,
      [
        {
          id: purchaseCode,
          data: { vendorId: groceryCode, vendorAccountId: groceryAcctCode },
        },
      ],
      ctx.actor,
    );

    const checkDependents = async (
      expectedVendorId: typeof h.amazon.id,
      expectedAccountId: typeof h.amazonAccount.id,
    ) => {
      const [row] = await h.db
        .select()
        .from(purchase)
        .where(eq(purchase.id, existing!.id));
      expect(row).toMatchObject({
        vendorId: expectedVendorId,
        vendorAccountId: expectedAccountId,
        orderId,
      });
      const lines = await h.db
        .select()
        .from(expense)
        .where(and(eq(expense.purchaseId, existing!.id), notDeleted(expense)));
      expect(lines).toHaveLength(2);
      const allocs = await h.db
        .select()
        .from(financialTransactionAllocation)
        .where(eq(financialTransactionAllocation.purchaseId, existing!.id));
      expect(allocs).toHaveLength(1);
      const links = await h.db
        .select()
        .from(emailPurchaseLink)
        .where(eq(emailPurchaseLink.purchaseId, existing!.id));
      expect(links.some((l) => l.emailId === linkedEmail.id)).toBe(true);
    };

    await checkDependents(h.grocery.id, h.groceryAccount!.id);

    // Reverse move (tested undo): Whole Foods Market -> Amazon
    await updatePurchases(
      ctx.db,
      [
        {
          id: purchaseCode,
          data: { vendorId: amazonCode, vendorAccountId: amazonAcctCode },
        },
      ],
      ctx.actor,
    );
    await checkDependents(h.amazon.id, h.amazonAccount.id);

    // Move back to Whole Foods Market, then re-import from Amazon -> stays on WFM.
    await updatePurchases(
      ctx.db,
      [
        {
          id: purchaseCode,
          data: { vendorId: groceryCode, vendorAccountId: groceryAcctCode },
        },
      ],
      ctx.actor,
    );
    const reimportObs = await insertObservation(h, {
      vendorId: h.amazon.id,
      orderId,
      candidate: {
        orderId,
        merchant: "Synthetic Amazon",
        orderedAt: orderDate,
        currency: "USD",
        printedGrandTotal: 45,
        sourceEvent: "confirmation",
        lines: [
          { title: "Synthetic Produce", amount: 25, lineKind: "principal" },
          { title: "Synthetic Cheese", amount: 20, lineKind: "principal" },
        ],
      },
    });
    await reconcilePurchaseOrder(
      ctx.db,
      { kind: "order", observationId: reimportObs },
      { actor: ctx.actor },
    );
    await checkDependents(h.grocery.id, h.groceryAccount!.id);
    const liveCount = await h.db
      .select({ id: purchase.id })
      .from(purchase)
      .where(and(eq(purchase.orderId, orderId), notDeleted(purchase)));
    expect(liveCount).toHaveLength(1);
  });
});
