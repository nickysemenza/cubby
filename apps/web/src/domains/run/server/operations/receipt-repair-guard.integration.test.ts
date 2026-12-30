import { buildActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor, userId } from "@cubby/schemas/identifiers";
import {
  preparePurchaseImportInput,
  preparePurchaseImportOut,
  type ExtractedOrderCandidate,
} from "@cubby/schemas/purchase-import";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, isNull, sql } from "drizzle-orm";
import { seedEmailLinkDecision } from "tooling/test/shared-suggestion-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import {
  preparePurchaseImport,
  commitPurchaseImport,
} from "~/domains/purchase-import/server/operations/import-orders";
import * as thumbnails from "~/domains/purchase-import/server/operations/line-thumbnails";
import { startMailImport } from "~/domains/purchase-import/server/repo/mail-import-run";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import {
  previewImportUndo,
  undoImport,
} from "~/domains/purchase-import/server/repo/undo-import";
import { syntheticRetainedMail } from "~/domains/purchase-import/server/service/gmail/retained-mail.fixtures";
import { reconcilePurchaseOrder } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";
import {
  DAY,
  ORDER,
  pageText,
} from "~/domains/retailer-capture/server/operations/itemize-purchase.fixtures";
import { readInvestigationTarget } from "~/domains/retailer-capture/server/repo/investigation-target";
import { findActivePurchaseAgentGrant } from "~/domains/run/server/repo/agent-auth";
import {
  INVESTIGATION_GMAIL_CANDIDATE,
  insertOperation,
} from "~/domains/run/server/repo/run-operation";
import { account, user } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import {
  auditLog,
  email,
  entityExternalId,
  expense,
  externalSource,
  financialAccount,
  financialTransactionAllocation,
  importPreparedOrder,
  orderMailEvent,
  product,
  runOperation,
  vendorAccount,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  executionFor,
  investigationFixture,
  receiptCandidate,
  receiptCommit,
  receiptPreparation,
  RECEIPT_TIME,
  RECEIPT_VISA,
  syntheticAgent,
} from "./investigation.fixtures";

describe("verified receipt repair limits", () => {
  const ctx = withTestDb();
  const {
    household,
    q,
    runRow,
    inEnv,
    actorRow,
    agentHost,
    connectMailbox,
    livePurchases,
    seedReceiptCharge,
    startInvestigation,
  } = investigationFixture(ctx);
  afterEach(() => vi.restoreAllMocks());

  async function admitted({
    body = pageText(),
    standing = false,
  }: { body?: string; standing?: boolean } = {}) {
    const { party, vendor, card } = await household();
    const member = { userId: ctx.actor.userId, ledgerPartyId: party.id };
    const buyer = await actorRow();
    if (standing)
      await q()
        .update(vendorAccount)
        .set({ standingMailPurchaser: true })
        .where(eq(vendorAccount.vendorId, vendor.id));
    const parcel = await insertWithShortcode(ctx.db, "shipment", {
      name: "Synthetic parcel",
      purpose: "incoming",
      orderId: ORDER,
      resolvedSellerVendorId: vendor.id,
    });
    const target = {
      entity: "shipment" as const,
      id: parseShortcodeFor("shipment", parcel.shortcode),
    };
    const { runId: parentId } = await startInvestigation(
      party,
      { target, mode: "repair", intent: "find_purchase" },
      buyer,
    );
    const parent = await runRow(parentId);
    await authorizePurchaseAgent(ctx.db, member.userId);
    const grant = await findActivePurchaseAgentGrant(ctx.db, member.userId);
    const mailboxId = "synthetic-repair-guards";
    const connectionId = await connectMailbox(mailboxId, member.userId);
    const sender = "Synthetic store <orders@mail.store.example>";
    const subject = `Your order ${ORDER} is confirmed`;
    const original = await syntheticRetainedMail(ctx.db, {
      ledgerPartyId: party.id,
      vendorId: vendor.id,
      mailboxId,
      messageId: "synthetic-confirmation",
      sender,
      subject,
      rawChecksum: "a".repeat(64),
      receivedAt: new Date(RECEIPT_TIME),
      content: {
        bodyText: body,
        bodyHtml: null,
        snippet: null,
        headers: {
          from: sender,
          to: buyer.email,
          subject,
          "authentication-results":
            "mx.google.com; dmarc=pass header.from=store.example",
        },
      },
    });
    const [message] = await q()
      .update(email)
      .set({
        classification: "related",
        orderKeys: [ORDER],
        mailKeysChecksum: original.rawChecksum,
      })
      .where(eq(email.id, original.emailId))
      .returning();
    const scope = await readInvestigationTarget(ctx.db, member, target);
    const anchor = { kind: "order", value: ORDER };
    const candidate = "mail_" + "4".repeat(32);
    const proof = {
      anchor,
      root: anchor,
      mailboxId,
      messageId: original.messageId,
      connectionId,
      checksum: original.rawChecksum,
      generation: parent.dispatchEventId!,
      acquired: {
        emailId: original.emailId,
        shortcode: message!.shortcode,
        orderMailId: original.id,
        contentObjectKey: original.contentObjectKey,
        ledgerPartyId: party.id,
        actorUserId: member.userId,
        purchaseShortcode: null,
        senderDomain: scope.senderDomain,
        targetRevision: await sha256Hex(JSON.stringify(scope)),
      },
    };
    await insertOperation(getDb(ctx.db), {
      runId: parent.id,
      operationId: candidate,
      kind: INVESTIGATION_GMAIL_CANDIDATE,
      state: "completed",
      result: proof,
      inputFingerprint: await sha256Hex(JSON.stringify(proof)),
    });
    const [mailRun] = await inEnv(() =>
      startMailImport(ctx.db, {
        parentRunId: parent.id,
        userId: member.userId,
        ledgerPartyId: party.id,
        messageIds: [original.id],
        expectedChecksums: [
          { orderMailId: original.id, checksum: original.rawChecksum },
        ],
        memberRequested: true,
        receiptRepair: {
          candidate,
          generation: parent.dispatchEventId!,
          grantId: grant!.id,
        },
      }),
    );
    const child = await runRow(mailRun!.runId);
    const execution = executionFor(child.id, child.dispatchEventId!);
    const host = agentHost(child.id);
    const invoke = syntheticAgent(() => host);
    const asPi = buildActorContext(member.userId, "mcp", {
      runId: child.id,
      agentId: `pi:${child.id}`,
    });
    const order = receiptCandidate(vendor.name, body.includes(RECEIPT_VISA));
    const prepareInput = (candidate: ExtractedOrderCandidate) =>
      receiptPreparation(mailboxId, original.messageId, original.rawChecksum, {
        stableOrderId: "guard-order",
        itemOperationId: "guard-original",
        vendorId: vendor.shortcode,
        extractionRevision: "synthetic-guard-v1",
        candidate,
      });
    const prepare = (candidateOrder = order) =>
      preparePurchaseImport(
        ctx.db,
        preparePurchaseImportInput.parse({
          ...prepareInput(candidateOrder),
          _runExecution: execution("prepare-guard"),
        }),
        asPi,
      );
    const commitInput = (
      prepared: Awaited<ReturnType<typeof prepare>>,
      productId?: string,
    ) =>
      receiptCommit(prepared, "Synthetic product unavailable.", (lineId) =>
        lineId === "mug" && productId
          ? {
              kind: "existing",
              productId: parseShortcodeFor("product", productId),
            }
          : undefined,
      );
    const commit = (
      prepared: Awaited<ReturnType<typeof prepare>>,
      productId?: string,
    ) =>
      commitPurchaseImport(
        ctx.db,
        {
          ...commitInput(prepared, productId),
          _runExecution: execution("commit-guard"),
        },
        asPi,
      );
    const book = async (candidateOrder = order, productId?: string) =>
      commit(await prepare(candidateOrder), productId);
    const claim = () => host.claimNextWork({ operationId: "claim-guard" });
    const bookViaMcp = async () => {
      expect(await claim()).toMatchObject({ kind: "email" });
      const prepared = await invoke("purchase_import", {
        action: "prepare",
        input: prepareInput(order),
        _runExecution: execution("prepare-guard"),
      });
      if (prepared.isError) return prepared;
      return invoke("purchase_import", {
        action: "commit",
        input: z
          .json()
          .parse(
            commitInput(
              preparePurchaseImportOut.parse(prepared.structuredContent),
            ),
          ),
        _runExecution: execution("commit-guard"),
      });
    };
    const resolve = () =>
      invoke("purchase_import", {
        action: "mail_resolve",
        input: {
          mailboxId,
          messageId: original.messageId,
          checksum: original.rawChecksum,
          disposition: {
            kind: "unresolved",
            category: "missing_evidence",
            reason: "The confirmation has no items or price.",
            waitingOn: {
              kind: "order",
              orderId: ORDER,
              vendorId: vendor.shortcode,
            },
          },
        },
        _runExecution: execution("resolve-guard"),
      });
    const bookings = () => livePurchases(vendor.id);
    return {
      party,
      vendor,
      card,
      order,
      prepare,
      commit,
      book,
      bookViaMcp,
      bookings,
      resolve,
      message: message!,
      orderMailId: original.id,
      connectionId,
      claim,
    };
  }

  it.each([false, true])(
    "keeps a startable unpriced order unresolved (revoked lookup %s)",
    async (revoked) => {
      const w = await admitted({ body: `Order # ${ORDER}. Thanks!` });
      expect(await w.claim()).toMatchObject({ kind: "email" });
      if (revoked)
        await q()
          .update(account)
          .set({ scope: null })
          .where(eq(account.id, w.connectionId));
      const reply = await w.resolve();
      expect(reply.isError === true).toBe(revoked);
      expect(await w.bookings()).toEqual([]);
      const [message] = await q()
        .select()
        .from(email)
        .where(eq(email.id, w.message.id));
      expect(message?.status).toBe(revoked ? "researching" : "unsettled");
    },
  );

  it.each([
    "swapped line amounts",
    "inflated totals",
    "fabricated card",
  ] as const)(
    "refuses %s despite genuine verbatim quotations",
    async (variant) => {
      const w = await admitted();
      const changed = structuredClone(w.order);
      if (variant === "swapped line amounts") {
        changed.lines[0]!.amount = 8;
        changed.lines[1]!.amount = 12;
      } else if (variant === "inflated totals") {
        changed.lines[0]!.amount = 120;
        changed.lines[1]!.amount = 80;
        changed.printedGrandTotal = 200;
      } else {
        changed.payments = [
          { tender: "card", amount: 20, cardLastFour: "9900" },
        ];
        changed.sourceReferences!.payments = [RECEIPT_VISA];
      }
      await expect(w.prepare(changed)).rejects.toThrow(
        /Copy .*printed|Copy .*final/u,
      );
      expect(await w.bookings()).toEqual([]);
    },
  );

  it("refuses a final total cut out of a subtotal before a discount", async () => {
    const w = await admitted({
      body: pageText()
        .replace("Oak tray\nQty: 1\n$8.00", "Oak tray\nQty: 1\n$18.00")
        .replace(
          "Grand total",
          "Subtotal $30.00\nDiscount -$10.00\nGrand total",
        ),
    });
    w.order.lines[1]!.amount = 18;
    w.order.sourceReferences!.lines[1] = "Oak tray Qty: 1 $18.00";
    w.order.printedGrandTotal = 30;
    w.order.sourceReferences!.printedGrandTotal = "total $30.00";

    await expect(w.book()).rejects.toThrow(/labeled final order total/u);
    expect(await w.bookings()).toEqual([]);
  });

  it("refuses item citations that borrow money from the preceding row", async () => {
    const w = await admitted({
      body: pageText().replace("Pine mug", "You saved $8.00\nPine mug"),
    });
    w.order.lines[0]!.amount = 8;
    w.order.lines[1]!.amount = 12;
    w.order.sourceReferences!.lines = [
      "$8.00 Pine mug Qty: 2",
      "$12.00 Oak tray Qty: 1",
    ];

    await expect(w.book()).rejects.toThrow(/printed amount and label/u);
    expect(await w.bookings()).toEqual([]);
  });

  it("refuses to pick an item's price from consecutive unlabeled prices", async () => {
    const w = await admitted({
      body: pageText().replace("$12.00", "$12.00\n$10.00"),
    });

    await expect(w.book()).rejects.toThrow(/printed amount and label/u);
    expect(await w.bookings()).toEqual([]);
  });

  it.each([false, true])(
    "refuses a changed item quantity (inline %s)",
    async (inline) => {
      const w = await admitted({
        body: inline
          ? pageText().replace(
              "Pine mug\nQty: 2\n$12.00",
              "Pine mug Qty: 2 $12.00",
            )
          : pageText(),
      });
      w.order.lines[0]!.quantity = 9;

      await expect(w.book()).rejects.toThrow(/printed quantity/u);
      expect(await w.bookings()).toEqual([]);
    },
  );

  it.each([
    ["separate lines", "\n"],
    ["one line", " "],
  ])("refuses conflicting item quantities on %s", async (_, separator) => {
    const w = await admitted({
      body: pageText().replace(
        "Pine mug\nQty: 2",
        `Pine mug Qty: 2${separator}Quantity: 3`,
      ),
    });
    w.order.sourceReferences!.lines[0] = "Pine mug Qty: 2 Quantity: 3 $12.00";

    await expect(w.book()).rejects.toThrow(/printed quantity/u);
    expect(await w.bookings()).toEqual([]);
  });

  it("refuses to skip a quantity printed immediately below the price", async () => {
    const w = await admitted({
      body: pageText().replace(
        "Pine mug\nQty: 2\n$12.00",
        "Pine mug $12.00\nQty: 2",
      ),
    });
    w.order.lines[0]!.quantity = 9;
    w.order.sourceReferences!.lines[0] = "Pine mug $12.00";

    await expect(w.book()).rejects.toThrow(/printed quantity/u);
    expect(await w.bookings()).toEqual([]);
  });

  it.each([
    ["above the item", "Qty: 2\nPine mug $12.00"],
    ["absent", "Pine mug $12.00"],
  ])("refuses quantity 9 when the printed quantity is %s", async (_, row) => {
    const w = await admitted({
      body: pageText().replace("Pine mug\nQty: 2\n$12.00", row),
    });
    w.order.lines[0]!.quantity = 9;
    w.order.sourceReferences!.lines[0] = "Pine mug $12.00";

    const result = await w.bookViaMcp();
    expect.soft(result.isError).toBe(true);
    expect(await w.bookings()).toHaveLength(0);
  });

  it("refuses an unprinted payment date that would select a later charge", async () => {
    const w = await admitted();
    const chargedAt = "2026-04-03T00:00:00Z";
    await q()
      .update(financialAccount)
      .set({ identity: { kind: "credit_card", network: "visa" } })
      .where(eq(financialAccount.id, w.card.id));
    await seedReceiptCharge(w);
    const later = await seedReceiptCharge(w, "2026-04-03");
    w.order.payments = [
      { tender: "card", amount: 20, cardLastFour: "4242", chargedAt },
    ];
    w.order.sourceReferences!.payments = [RECEIPT_VISA];

    const result = await w.bookViaMcp();
    expect.soft(result.isError).toBe(true);
    expect.soft(await w.bookings()).toHaveLength(0);
    expect(
      await q()
        .select({ amount: financialTransactionAllocation.amountMinor })
        .from(financialTransactionAllocation)
        .where(
          and(
            eq(financialTransactionAllocation.transactionId, later.id),
            isNull(financialTransactionAllocation.deletedAt),
          ),
        ),
    ).toEqual([]);
  });

  it("refuses a declined card row when the receipt names another paid card", async () => {
    const declined = "Declined Visa ending in 4242 $20.00";
    const w = await admitted({
      body: pageText().replace(
        RECEIPT_VISA,
        `Paid Visa ending in 9999 $20.00\n${declined}`,
      ),
    });
    w.order.payments = [{ tender: "card", amount: 20, cardLastFour: "4242" }];
    w.order.sourceReferences!.payments = [declined];

    const result = await w.bookViaMcp();
    expect.soft(result.isError).toBe(true);
    expect(await w.bookings()).toHaveLength(0);
  });

  it.each([
    "Visa ending in 4242 $20.00\nAuthorization declined\nPaid with Mastercard $20.00",
    "Voided Visa ending in 4242 $20.00\nPaid with Mastercard $20.00",
  ])(
    "refuses an interrupted or voided payment before another tender",
    async (payment) => {
      const w = await admitted({
        body: pageText().replace(RECEIPT_VISA, payment),
      });
      w.order.payments = [{ tender: "card", amount: 20, cardLastFour: "4242" }];
      w.order.sourceReferences!.payments = [payment.split("\n")[0]!];
      expect((await w.bookViaMcp()).isError).toBe(true);
      expect(await w.bookings()).toHaveLength(0);
    },
  );

  it("refuses to default to one when a standalone quantity wraps above an item", async () => {
    const w = await admitted({
      body: pageText().replace(
        "Pine mug\nQty: 2\n$12.00",
        "Qty:\n2\nPine mug $12.00",
      ),
    });
    w.order.lines[0]!.quantity = 1;
    w.order.sourceReferences!.lines[0] = "Pine mug $12.00";
    expect((await w.bookViaMcp()).isError).toBe(true);
    expect(await w.bookings()).toHaveLength(0);
  });

  it.each([
    "uncited split",
    "payment-free",
    "wrong card",
    "matching card",
  ] as const)(
    "requires printed payment proof before attaching a same-total charge (%s)",
    async (scenario) => {
      const paymentRows =
        scenario === "uncited split"
          ? "Visa ending in 4242 $5.00\nGift card $15.00"
          : scenario === "payment-free"
            ? ""
            : RECEIPT_VISA;
      const w = await admitted({
        body: pageText().replace(
          `Payment method\n${RECEIPT_VISA}`,
          paymentRows,
        ),
      });
      await q()
        .update(financialAccount)
        .set({
          identity: { kind: "credit_card", network: "visa" },
          cardNumbers: [
            {
              last4: scenario === "matching card" ? "4242" : "9999",
              kind: "primary",
              note: null,
              validFrom: null,
              validTo: null,
            },
          ],
        })
        .where(eq(financialAccount.id, w.card.id));
      const charge = await seedReceiptCharge(w);
      const links = () =>
        q()
          .select({ purchaseId: financialTransactionAllocation.purchaseId })
          .from(financialTransactionAllocation)
          .where(
            and(
              eq(financialTransactionAllocation.transactionId, charge.id),
              isNull(financialTransactionAllocation.deletedAt),
            ),
          );
      const result = await w.bookViaMcp();
      expect(result.isError === true).toBe(scenario === "uncited split");
      const booked = await w.bookings();
      expect(booked).toHaveLength(scenario === "uncited split" ? 0 : 1);
      expect(await links()).toEqual(
        scenario === "matching card" ? [{ purchaseId: booked[0]!.id }] : [],
      );
      if (scenario === "payment-free" || scenario === "wrong card")
        await reconcilePurchaseOrder(ctx.db, {
          kind: "transaction",
          transactionId: charge.id,
        });
      expect(
        (await links()).some(({ purchaseId }) => purchaseId === booked[0]?.id),
      ).toBe(scenario === "matching card");
    },
  );

  async function splitPaymentReceipt() {
    const w = await admitted({
      body: pageText().replace(
        RECEIPT_VISA,
        "Visa ending in 4242 $10.00\nGift card\n$10.00",
      ),
    });
    w.order.payments = [
      { tender: "card", amount: 10, cardLastFour: "4242" },
      { tender: "stored_value", amount: 10 },
    ];
    w.order.sourceReferences!.payments = [
      "Visa ending in 4242 $10.00",
      "Gift card $10.00",
    ];
    return w;
  }

  it("refuses two payments citing the same original payment row", async () => {
    const w = await splitPaymentReceipt();
    w.order.payments[1] = w.order.payments[0]!;
    const quotes = w.order.sourceReferences!.payments;
    quotes[1] = quotes[0]!;

    await expect(w.book()).rejects.toThrow(/payment 2.*own printed row/u);
    expect(await w.bookings()).toEqual([]);
  });

  it("books equal split payments from separate printed rows", async () => {
    const w = await splitPaymentReceipt();

    await w.book();
    expect(await w.bookings()).toHaveLength(1);
  });

  it("refuses a submitted order date that differs from the quoted date", async () => {
    const w = await admitted();
    w.order.orderedAt = "2026-01-01";

    await expect(w.book()).rejects.toThrow(/printed order date/u);
    expect(await w.bookings()).toEqual([]);
  });

  it("refuses a delivery date quoted as the order date", async () => {
    const w = await admitted({
      body: pageText().replace("Order placed", "Estimated delivery"),
    });
    w.order.sourceReferences!.orderedAt = "Estimated delivery February 3, 2026";

    await expect(w.book()).rejects.toThrow(/printed order date/u);
    expect(await w.bookings()).toEqual([]);
  });

  it("books complete rows when the order date and total wrap", async () => {
    const w = await admitted({
      body: pageText()
        .replace("Order placed February 3", "Order date:\nFeb. 3")
        .replace("Grand total $", "Grand total\n$")
        .replace("Pine mug\nQty: 2\n$12.00", "Pine mug Qty: 2 $12.00"),
    });
    w.order.sourceReferences!.orderedAt = "Order date: Feb. 3, 2026";

    await w.book();
    expect(await w.bookings()).toEqual([
      expect.objectContaining({ date: DAY }),
    ]);
  });

  it("refuses a receipt its member marked distinct from another Purchase", async () => {
    const w = await admitted();
    const other = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: w.vendor.id,
      orderId: "TEST-2002",
    });
    const [event] = await q()
      .insert(orderMailEvent)
      .values({
        orderMailId: w.orderMailId,
        event: "placed",
        orderId: null,
        sourceKey: "synthetic-decided",
      })
      .returning();
    await seedEmailLinkDecision(ctx.db, {
      eventId: event!.id,
      purchaseId: other.id,
      decision: "distinct",
      evidenceChecksum: w.message.checksum,
      decidedByUserId: ctx.actor.userId,
      proposedBy: "member",
    });

    await expect(w.prepare()).rejects.toThrow(/marked distinct/u);
    expect(await w.bookings()).toMatchObject([{ id: other.id }]);
  });

  it.each([
    ["a distinct choice", /marked distinct/u],
    ["another order number", /another number/u],
  ])("refuses an older preparation that stored %s", async (stored, message) => {
    const w = await admitted();
    const prepared = await w.prepare();
    if (stored === "a distinct choice")
      await q()
        .update(runOperation)
        .set({
          result: sql`jsonb_set(${runOperation.result}, '{orderObservations,0,distinctFromPurchases}', '["SYNTHETIC"]')`,
        })
        .where(eq(runOperation.operationId, prepared.operationId));
    else
      await q()
        .update(importPreparedOrder)
        .set({
          extraction: sql`jsonb_set(${importPreparedOrder.extraction}, '{candidate,orderId}', '"TEST-2002"')`,
        })
        .where(
          eq(importPreparedOrder.prepareOperationId, prepared.operationId),
        );

    await expect(w.commit(prepared)).rejects.toThrow(message);
    expect(await w.bookings()).toEqual([]);
  });

  it.each(["another account", "another Email", "another change"])(
    "offers no undo once the standing purchaser audit names %s",
    async (altered) => {
      const w = await admitted({ standing: true });
      const code = (await w.book()).items[0]!.purchaseId!;
      const preview = () =>
        previewImportUndo(ctx.db, ctx.actor, w.party.id, code);
      expect(await preview()).toMatchObject({ lineCount: 2 });
      const other = sql`to_jsonb(${crypto.randomUUID()}::text)`;
      const rows = await q()
        .update(auditLog)
        .set(
          altered === "another Email"
            ? {
                provenance: sql`jsonb_set(${auditLog.provenance}, '{inputs,0,id}', ${other})`,
              }
            : {
                changes:
                  altered === "another account"
                    ? sql`jsonb_set(${auditLog.changes}, '{vendorAccountId,to}', ${other})`
                    : sql`jsonb_set(${auditLog.changes}, '{notes}', ${other})`,
              },
        )
        .where(
          sql`${auditLog.provenance}->>'rule' = 'standing-vendor-purchaser'`,
        )
        .returning({ id: auditLog.id });
      expect(rows).toHaveLength(1);

      expect(await preview()).toBeNull();
    },
  );

  it("files a standing purchaser audit that undo validates", async () => {
    const w = await admitted({ standing: true });
    const saved = await w.book();
    const code = saved.items[0]!.purchaseId!;
    const [record] = await w.bookings();
    const audits = await q()
      .select()
      .from(auditLog)
      .where(eq(auditLog.entityId, record!.id));
    expect(audits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provenance: expect.objectContaining({
            rule: "standing-vendor-purchaser",
          }),
        }),
      ]),
    );
    const inverse = await previewImportUndo(
      ctx.db,
      ctx.actor,
      w.party.id,
      code,
    );
    expect(inverse).toMatchObject({ lineCount: 2 });
    await expect(
      undoImport(ctx.db, ctx.actor, w.party.id, {
        purchaseId: code,
        operationId: inverse!.operationId,
        runId: inverse!.runId,
      }),
    ).resolves.toEqual({ removed: 2 });
    expect(await w.bookings()).toEqual([]);
  });

  it("lets the other member take back a receipt, and remembers it for its owner", async () => {
    const w = await admitted({ standing: true });
    const code = (await w.book()).items[0]!.purchaseId!;
    const [record] = await w.bookings();
    const otherId = userId.parse(crypto.randomUUID());
    await q().insert(user).values({
      id: otherId,
      name: "Synthetic other member",
      email: "other@example.test",
    });
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
      userId: otherId,
    });
    const member = buildActorContext(otherId);
    const own = await previewImportUndo(ctx.db, ctx.actor, w.party.id, code);
    expect(own).toMatchObject({ lineCount: 2 });
    expect(await previewImportUndo(ctx.db, member, other.id, code)).toEqual(
      own,
    );

    const input = {
      purchaseId: code,
      operationId: own!.operationId,
      runId: own!.runId,
    };
    // An agent acting for the member, and a party that is not the caller's.
    for (const [actor, partyId] of [
      [{ ...member, agentId: "pi:synthetic" }, other.id],
      [{ ...member, agentId: "member-pi:synthetic" }, other.id],
      [member, w.party.id],
    ] as const) {
      expect(await previewImportUndo(ctx.db, actor, partyId, code)).toBeNull();
      await expect(undoImport(ctx.db, actor, partyId, input)).rejects.toThrow(
        "changed",
      );
    }
    expect(await w.bookings()).toHaveLength(1);

    await expect(undoImport(ctx.db, member, other.id, input)).resolves.toEqual({
      removed: 2,
    });
    expect(await w.bookings()).toEqual([]);
    const deleted = await q()
      .select({ userId: auditLog.userId })
      .from(auditLog)
      .where(
        and(eq(auditLog.entityId, record!.id), eq(auditLog.action, "delete")),
      );
    expect(deleted).toEqual([{ userId: otherId }]);
    const remembered = await q()
      .select({ actorId: decision.actorId, value: decision.value })
      .from(decision).where(sql`${decision.value}->>'ledgerPartyId' IS NOT NULL
        AND ${decision.value}->>'purchaseId' = ${record!.id}`);
    expect(remembered).toEqual([
      {
        actorId: otherId,
        value: expect.objectContaining({ ledgerPartyId: w.party.id }),
      },
    ]);
  });

  it("keeps a changed receipt from the other member too", async () => {
    const w = await admitted({ standing: true });
    const code = (await w.book()).items[0]!.purchaseId!;
    const otherId = userId.parse(crypto.randomUUID());
    await q().insert(user).values({
      id: otherId,
      name: "Synthetic other member",
      email: "other@example.test",
    });
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other member",
      kind: "member",
      userId: otherId,
    });
    const member = buildActorContext(otherId);
    const seen = await previewImportUndo(ctx.db, member, other.id, code);
    expect(seen).not.toBeNull();
    const [record] = await w.bookings();
    await q()
      .update(expense)
      .set({ notes: "Synthetic later edit" })
      .where(eq(expense.purchaseId, record!.id));
    await expect(
      undoImport(ctx.db, member, other.id, {
        purchaseId: code,
        operationId: seen!.operationId,
        runId: seen!.runId,
      }),
    ).rejects.toThrow("changed");
    expect(await w.bookings()).toHaveLength(1);
  });

  it("binds an existing Product without learning catalog facts or fetching a cover", async () => {
    const w = await admitted({
      body: pageText().replace(
        "Pine mug\n",
        "Pine mug\nSize Large SKU SYN-MUG\n",
      ),
    });
    const existing = await insertWithShortcode(ctx.db, "product", {
      name: "Pine mug",
    });
    const cover = vi
      .spyOn(thumbnails, "attachOrderLineThumbnails")
      .mockResolvedValue(undefined);
    const sourcesBefore = await q()
      .select()
      .from(externalSource)
      .where(eq(externalSource.vendorId, w.vendor.id));
    w.order.lines[0] = {
      ...w.order.lines[0]!,
      size: "Large",
      sku: "SYN-MUG",
      imageUrl: "https://store.example/synthetic.png",
    };
    w.order.sourceReferences!.lines[0] =
      "Pine mug Size Large SKU SYN-MUG Qty: 2 $12.00";
    await w.book(w.order, existing.shortcode);
    const [record] = await w.bookings();
    expect(
      await q()
        .select()
        .from(expense)
        .where(eq(expense.purchaseId, record!.id)),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ productId: existing.id }),
      ]),
    );
    const [after] = await q()
      .select()
      .from(product)
      .where(eq(product.id, existing.id));
    expect(after?.size).toBe(existing.size);
    expect(
      await q()
        .select()
        .from(entityExternalId)
        .where(eq(entityExternalId.entityId, existing.id)),
    ).toEqual([]);
    expect(
      await q()
        .select()
        .from(externalSource)
        .where(eq(externalSource.vendorId, w.vendor.id)),
    ).toEqual(sourcesBefore);
    expect(cover).not.toHaveBeenCalled();
  });
});
