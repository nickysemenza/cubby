import { buildActorContext } from "@cubby/schemas/context";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { mailAttemptResult } from "@cubby/schemas/purchase-agent-services";
import {
  preparePurchaseImportInput,
  preparePurchaseImportOut,
} from "@cubby/schemas/purchase-import";
import { testUserId } from "@cubby/schemas/testing";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonObject } from "@earendil-works/pi-ai";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { resolveVendorProductIdentifierSource } from "~/domains/product/server/repo/product-identifier-source";
import {
  cubbyMcpExtension,
  cubbyToolResult,
  runMcpClient,
} from "~/domains/purchase-agent/server/service/cubby-mcp";
import {
  mailAttempts,
  mailExtraction,
} from "~/domains/purchase-agent/server/service/mail-attempts";
import { runServicesFor } from "~/domains/purchase-import/server/operations/agent-services";
import { preparePurchaseImport } from "~/domains/purchase-import/server/operations/import-orders";
import { retainedMailFixture } from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { originalChecksum } from "~/domains/purchase-import/server/repo/gmail/checksum";
import { normalizeMessage } from "~/domains/purchase-import/server/repo/gmail/normalize";
import * as gmail from "~/domains/purchase-import/server/repo/gmail/provider";
import { setHouseholdReceiptLookup } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { authorizePurchaseAgent } from "~/domains/purchase-import/server/repo/purchase-agent-workerd.fixtures";
import {
  DAY,
  ORDER,
  pageText,
} from "~/domains/retailer-capture/server/operations/itemize-purchase.fixtures";
import { captureCatalogPolicySql } from "~/domains/retailer-capture/server/repo/product-link-policy";
import { readUndoableWrites } from "~/domains/retailer-capture/server/repo/repair-writes";
import { readRunById } from "~/domains/run/server/repo/run";
import {
  canDispatchRunCoordinator,
  controlRun,
  acknowledgeRunCoordinator,
  resumeAuthorizedRuns,
} from "~/domains/run/server/repo/run-control";
import { loadRunDetail } from "~/domains/run/server/repo/run-detail";
import { mapShopOrder } from "~/domains/shop/server/policy/order";
import { shopOrderFixture } from "~/domains/shop/server/policy/order.fixtures";
import { pollUntil } from "~/lib/retry";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  email,
  orderMail,
  vendor,
  entityExternalId,
  expense,
  financialTransaction,
  financialTransactionAllocation,
  product,
  purchase,
  purchasePaymentEvidence,
  shopOrder,
  vendorAccount,
  run,
  runOperation,
  shipment,
  sourceOrderObservation,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { purchaseAgentToolCatalog } from "~/server/mcp/agent-tool-catalog";

import {
  executionFor,
  investigationFixture,
  plainMailPart,
  receiptCandidate,
  receiptCommit,
  receiptPreparation,
  RECEIPT_TIME,
  syntheticGmail,
} from "./investigation.fixtures";

const SECOND_RECEIPT_TITLE = "Synthetic Desk Calendar";
const ZERO_GOODS_SKU = "SYN-FREE-CALENDAR";
const UNTYPED_GOODS_TITLE = "A Long Journal Spring Edition";
const UNTYPED_GOODS_SKU = "SYN-SPRING-JOURNAL";

const addSkuToQuote = (quote: string, sku: string) =>
  quote.replace(/\r\n\r\n(?=\$)/u, `\r\nSKU: ${sku}\r\n\r\n`);
const WRAPPED_RECEIPT_TITLE = "Pre-Order: A Long Journal’s Spring 28 Edition";
const WRAPPED_ITEM_QUOTE =
  "Pre-Order: A Long Journal’s Spring\r\n28 Edition × 1\r\n\r\n$12.00";
const SHOPIFY_PAYMENT_QUOTE =
  "Payment method\r\n--------------\r\n\r\nEnding in 1234 — $20.00";

describe("one Pi receipt investigation", () => {
  const ctx = withTestDb();
  const fixture = investigationFixture(ctx);
  const {
    q,
    household,
    runRow,
    actorRow,
    addMember,
    connectMailbox,
    startInvestigation,
    classifyReceipt,
    queued,
  } = fixture;

  afterEach(() => vi.restoreAllMocks());

  async function seedTarget(
    home: Awaited<ReturnType<typeof household>>,
    purchaser: typeof home.party,
    {
      householdRepair,
      reuse,
      numberless,
      attributedSender,
      keepShopLink,
      sellerConflict,
      householdTarget,
      wrappedReceipt,
      wrongCard,
      twoGoods,
      zeroCostGoods,
      untypedBookedGoods,
      optionalProducts,
    }: {
      householdRepair: boolean;
      reuse: boolean;
      numberless: boolean;
      attributedSender: boolean;
      keepShopLink: boolean;
      sellerConflict: boolean;
      householdTarget?: "purchase" | "expense";
      wrappedReceipt: boolean;
      wrongCard: boolean;
      twoGoods: boolean;
      zeroCostGoods: boolean;
      untypedBookedGoods: boolean;
      optionalProducts: boolean;
    },
  ) {
    const extraction = receiptCandidate(home.vendor.name);
    if (!householdRepair) {
      const target = await insertWithShortcode(ctx.db, "shipment", {
        name: "Synthetic shipment",
        purpose: "incoming",
        orderId: ORDER,
        resolvedSellerVendorId: home.vendor.id,
      });
      return {
        target: { entity: "shipment" as const, id: target.shortcode },
        linked: async () =>
          (
            await q().select().from(shipment).where(eq(shipment.id, target.id))
          )[0]?.purchaseId,
        extraction,
        bank: null,
        product: null,
        startingLink: null,
      };
    }
    const fixtureShop = shopOrderFixture(2000);
    await q()
      .update(vendor)
      .set({
        name: "Synthetic Press and Editions",
        ...(reuse &&
          !householdTarget && {
            website: null,
            aliases: [],
            orderEmailSenders: attributedSender
              ? [`store+${fixtureShop.shopify_shop_id}@t.shopifyemail.com`]
              : [],
            browserDomains: [],
          }),
      })
      .where(eq(vendor.id, home.vendor.id));
    home.vendor.name = "Synthetic Press and Editions";
    extraction.merchant = "Synthetic Press";
    if (numberless) {
      extraction.orderId = null;
      extraction.sourceReferences!.orderId = null;
    }
    const knownProduct = zeroCostGoods
      ? await seedReceiptCatalogProduct(
          home,
          SECOND_RECEIPT_TITLE,
          ZERO_GOODS_SKU,
        )
      : reuse && !wrappedReceipt
        ? await seedReceiptCatalogProduct(home, "Pine mug", "SYNTH-PINE")
        : null;
    if (knownProduct && !wrappedReceipt)
      Object.assign(extraction.lines[0]!, {
        sku: "SYNTH-PINE",
        costType: "materials",
      });
    extraction.lines[1] = {
      title: "Shipping",
      amount: 8,
      lineKind: "shipping",
      costType: "services",
    };
    extraction.sourceReferences!.lines[1] = "Shipping $8.00";
    if (wrappedReceipt) {
      extraction.orderedAt = null;
      extraction.lines[0] = {
        title: untypedBookedGoods ? UNTYPED_GOODS_TITLE : WRAPPED_RECEIPT_TITLE,
        amount: zeroCostGoods ? 20 : 12,
        quantity: 1,
        lineKind: "principal",
        ...(untypedBookedGoods
          ? { sku: UNTYPED_GOODS_SKU }
          : { costType: "materials" }),
      };
      if (twoGoods)
        extraction.lines[1] = {
          title: SECOND_RECEIPT_TITLE,
          amount: zeroCostGoods ? 0 : 8,
          quantity: 1,
          lineKind: "principal",
          costType: "materials",
          ...(zeroCostGoods && { sku: ZERO_GOODS_SKU }),
        };
      const paidQuote = untypedBookedGoods
        ? `${UNTYPED_GOODS_TITLE} × 1\r\n\r\n$12.00`
        : zeroCostGoods
          ? WRAPPED_ITEM_QUOTE.replace("$12.00", "$20.00")
          : WRAPPED_ITEM_QUOTE;
      const secondQuote = twoGoods
        ? `${SECOND_RECEIPT_TITLE} × 1\r\n\r\n$${zeroCostGoods ? "0" : "8"}.00`
        : "Shipping\r\n\r\n$8.00";
      extraction.payments = [
        { amount: 20, tender: "card", cardLastFour: "1234" },
      ];
      Object.assign(extraction.sourceReferences!, {
        orderedAt: null,
        lines: [
          untypedBookedGoods
            ? addSkuToQuote(paidQuote, UNTYPED_GOODS_SKU)
            : paidQuote,
          zeroCostGoods
            ? addSkuToQuote(secondQuote, ZERO_GOODS_SKU)
            : secondQuote,
        ],
        payments: [SHOPIFY_PAYMENT_QUOTE],
        printedGrandTotal: "Total\r\n\r\n$20.00 USD",
      });
    }
    const bank = await (async () => {
      if (!reuse) return null;
      const card = await insertWithShortcode(ctx.db, "financialAccount", {
        name: "Synthetic purchaser card",
        identity: { kind: "credit_card", network: "visa" },
        ledgerPartyId: purchaser.id,
        ...(wrappedReceipt && {
          cardNumbers: [
            {
              last4: wrongCard ? "9876" : "1234",
              kind: "primary",
              validFrom: null,
              validTo: null,
              note: null,
            },
          ],
        }),
      });
      const booking = await fixture.bankPurchase(
        { ...home, party: purchaser, card },
        { date: DAY },
      );
      const category = optionalProducts
        ? await insertWithShortcode(ctx.db, "spendingCategory", {
            name: "Synthetic periodicals",
            productExpectation: "not_expected",
          })
        : null;
      await q()
        .update(purchase)
        .set({
          statedTotal: null,
          purchaserOverrideId: null,
          ...(category && { spendingCategoryId: category.id }),
        })
        .where(eq(purchase.id, booking.id));
      const allocations = () =>
        q()
          .select({
            id: financialTransactionAllocation.id,
            transactionId: financialTransactionAllocation.transactionId,
            amount: financialTransactionAllocation.amountMinor,
          })
          .from(financialTransactionAllocation)
          .where(eq(financialTransactionAllocation.purchaseId, booking.id));
      const prior = await allocations();
      await q()
        .update(financialTransaction)
        .set({
          rawDescription: sellerConflict
            ? "SP UNRELATED CRAFT TOWN GBR"
            : "SP SYNTHETIC PRESS ED TOWN GBR",
          merchant: null,
        })
        .where(eq(financialTransaction.id, prior[0]!.transactionId));
      const [placeholder] = await q()
        .select({ id: expense.id, shortcode: expense.shortcode })
        .from(expense)
        .where(eq(expense.purchaseId, booking.id));
      return {
        id: booking.id,
        shortcode: booking.shortcode,
        placeholder: placeholder!,
        allocations,
        prior,
      };
    })();
    if (householdTarget && bank) {
      return {
        target:
          householdTarget === "purchase"
            ? {
                entity: "purchase" as const,
                id: parseShortcodeFor("purchase", bank.shortcode),
              }
            : {
                entity: "expense" as const,
                id: parseShortcodeFor("expense", bank.placeholder.shortcode),
              },
        linked: async () => bank.id,
        extraction,
        bank,
        product: knownProduct,
        startingLink: bank.id,
      };
    }
    const mapped = await mapShopOrder({
      ...fixtureShop,
      label: "Synthetic preorder",
      placed_at: RECEIPT_TIME,
      seller: {
        ...fixtureShop.seller,
        name: "Synthetic Press",
        domain: "www.store.example",
      },
      line_items: [
        {
          item: {
            id: "gid://shopify/ProductVariant/30004",
            price: wrappedReceipt ? (zeroCostGoods ? 2000 : 1200) : 600,
            title: extraction.lines[0]!.title,
          },
          quantity: { total: wrappedReceipt ? 1 : 2 },
        },
        ...(twoGoods
          ? [
              {
                item: {
                  id: "gid://shopify/ProductVariant/30005",
                  price: zeroCostGoods ? 0 : 800,
                  title: SECOND_RECEIPT_TITLE,
                },
                quantity: { total: 1 },
              },
            ]
          : []),
      ],
    });
    const target = await insertWithShortcode(ctx.db, "shopOrder", {
      ...mapped.row,
      ledgerPartyId: purchaser.id,
      vendorId: null,
    });
    const startingLink = keepShopLink ? bank!.id : null;
    if (startingLink)
      await q()
        .update(shopOrder)
        .set({ linkedPurchaseId: startingLink })
        .where(eq(shopOrder.id, target.id));
    return {
      target: { entity: "shopOrder" as const, id: target.shortcode },
      linked: async () =>
        (
          await q().select().from(shopOrder).where(eq(shopOrder.id, target.id))
        )[0]?.linkedPurchaseId,
      extraction,
      bank,
      product: knownProduct,
      startingLink,
    };
  }

  async function startProductInvestigation(
    seeded: Awaited<ReturnType<typeof seedTarget>>,
    home: Awaited<ReturnType<typeof household>>,
  ) {
    const member = await actorRow();
    const { runId } = await startInvestigation(
      home.party,
      {
        target: seeded.target,
        intent: "find_purchase",
        mode: "repair",
      },
      member,
    );
    const started = await runRow(runId);
    await acknowledgeRunCoordinator(ctx.db, {
      runId: started.id,
      eventId: started.dispatchEventId!,
    });
    const services = fixture.agentHost(runId);
    const agentScope = await services.loadScope();
    expect(agentScope).toMatchObject({ investigation: "repair" });
    const invoke = runMcpClient(
      () => services,
      () => "synthetic-model",
      "purchase_repair",
    );
    const tools = cubbyMcpExtension(
      purchaseAgentToolCatalog("purchase_repair", agentScope.investigation),
      invoke,
      async () => started.dispatchEventId!,
      runId,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    const call = (
      name: "run" | "run_read",
      action: string,
      input: JsonObject,
      operationId: string,
    ) => {
      const registered = tools.tools?.find(
        (tool) => tool.name === `mcp__cubby__${name}`,
      );
      if (!registered) throw new Error(`Missing Pi tool ${name}`);
      return registered.execute(
        { action, input: { ...input }, _runExecution: { operationId, runId } },
        fromPartial<ToolExecutionApi>({
          taskId: operationId,
          getTask: async () => undefined,
          now: () => 0,
          details: async () => {},
          commit: async () => {},
        }),
        { ...BACKGROUND_CONTEXT, abortSignal: new AbortController().signal },
      );
    };
    return { started, call };
  }

  async function seedReceiptCatalogProduct(
    home: Awaited<ReturnType<typeof household>>,
    name: string,
    sku: string,
  ) {
    const item = await insertWithShortcode(ctx.db, "product", { name });
    const source = await resolveVendorProductIdentifierSource(ctx.db, {
      vendorId: home.vendor.id,
      urls: [],
    });
    await q().insert(entityExternalId).values({
      entityId: item.id,
      entityKind: "product",
      source,
      kind: "retailer_sku",
      externalId: sku,
      isPrimary: true,
    });
    return item;
  }

  async function verifyAcceptedProductRepair(
    seeded: Awaited<ReturnType<typeof seedTarget>>,
    home: Awaited<ReturnType<typeof household>>,
    linked: NonNullable<Awaited<ReturnType<typeof seeded.linked>>>,
    shared?: {
      userId: Parameters<typeof fixture.memberMcp>[0];
      share: (enabled: boolean) => Promise<unknown>;
    },
    activeCall?: Awaited<ReturnType<typeof startProductInvestigation>>["call"],
    ownershipChange = false,
  ) {
    const principalTitle = seeded.extraction.lines[0]!.title;
    const reuseOnly = seeded.extraction.lines[0]?.sku === UNTYPED_GOODS_SKU;
    // The initial import took place before this Product was available.
    const catalog = reuseOnly
      ? await seedReceiptCatalogProduct(home, principalTitle, UNTYPED_GOODS_SKU)
      : null;
    const call =
      activeCall ?? (await startProductInvestigation(seeded, home)).call;
    const [order] = await q()
      .select()
      .from(purchase)
      .where(eq(purchase.id, linked));
    const liveItems = () =>
      q()
        .select({
          shortcode: expense.shortcode,
          lineKind: expense.lineKind,
          productId: expense.productId,
          productQuantity: expense.productQuantity,
          date: expense.date,
          cost: expense.cost,
        })
        .from(expense)
        .where(and(eq(expense.purchaseId, linked), isNull(expense.deletedAt)))
        .orderBy(expense.lineKind, desc(expense.cost));
    const finances = () =>
      Promise.all([
        q()
          .select()
          .from(financialTransactionAllocation)
          .where(eq(financialTransactionAllocation.purchaseId, linked))
          .orderBy(financialTransactionAllocation.id),
        q()
          .select()
          .from(purchasePaymentEvidence)
          .orderBy(purchasePaymentEvidence.id),
        q()
          .select({
            id: email.id,
            status: email.status,
            checksum: email.checksum,
            runId: email.runId,
          })
          .from(email)
          .orderBy(email.id),
      ]);
    const bookedFacts = await finances();
    const before = await liveItems();
    const [item, shipping] = before;
    expect(item).toMatchObject({
      lineKind: "principal",
      productId: null,
      cost: 1200n,
    });
    const twoGoods = seeded.extraction.lines[1]?.lineKind === "principal";
    expect(shipping).toMatchObject({
      lineKind: seeded.extraction.lines[1]!.lineKind,
      productId: null,
      cost: 800n,
    });
    const optionalProducts = Boolean(order?.spendingCategoryId);
    const verifyCatalogPolicy = async () =>
      expect(
        await q()
          .select({ policy: captureCatalogPolicySql() })
          .from(expense)
          .where(and(eq(expense.purchaseId, linked), isNull(expense.deletedAt)))
          .orderBy(expense.lineKind),
      ).toEqual([{ policy: false }, { policy: null }]);
    if (optionalProducts) await verifyCatalogPolicy();
    if (shared) await shared.share(true);
    const context = await call("run_read", "repair_context", {}, "context");
    expect(context.structuredOutput).toMatchObject({ mode: "repair" });
    const verifyReadOnlyLead = () =>
      expect(context.structuredOutput).toMatchObject({
        purchase: null,
        investigation: {
          householdReceiptRepair: true,
          purchaseLeads: expect.arrayContaining([
            expect.objectContaining({ id: order!.shortcode, readOnly: true }),
          ]),
        },
      });
    if (shared) verifyReadOnlyLead();
    const {
      investigation: { receiptProductRepair },
    } = z
      .object({
        investigation: z.object({
          receiptProductRepair: z.object({
            purchaseShortcode: z.string(),
            lines: z.array(
              z.object({
                expenseShortcode: z.string(),
                title: z.string(),
                reuseOnly: z.literal(true).optional(),
              }),
            ),
          }),
        }),
      })
      .parse(context.structuredOutput);
    const exposed = receiptProductRepair.lines;
    expect(receiptProductRepair.purchaseShortcode).toBe(order!.shortcode);
    const expectedLines = [
      {
        expenseShortcode: item!.shortcode,
        title: principalTitle,
        ...(reuseOnly && { reuseOnly: true }),
      },
      ...(twoGoods
        ? [
            {
              expenseShortcode: shipping!.shortcode,
              title: SECOND_RECEIPT_TITLE,
            },
          ]
        : []),
    ];
    expect(exposed.toSorted((a, b) => a.title.localeCompare(b.title))).toEqual(
      expectedLines.toSorted((a, b) => a.title.localeCompare(b.title)),
    );
    const choices = catalog
      ? [{ existing: catalog.shortcode }]
      : [{ create: {} }];
    const link = (
      requestKey: string,
      expenseShortcode = exposed.find((line) => line.title === principalTitle)!
        .expenseShortcode,
      requestedChoices = choices,
    ) =>
      call(
        "run",
        "link_products",
        {
          purchaseShortcode: receiptProductRepair.purchaseShortcode,
          acceptedReceipt: true,
          requestKey,
          lines: [
            {
              expenseShortcode,
              choices: requestedChoices,
            },
          ],
        },
        requestKey,
      );
    const lookup = (requestKey: string, name = principalTitle) =>
      call(
        "run_read",
        "repair_products",
        { items: [{ name, sku: "UNRELATED-CALLER-SKU" }] },
        requestKey,
      );
    const verifyLookup = async () => {
      const result = await lookup("find-existing-product");
      if (result.isError) throw new Error(JSON.stringify(result.output));
      const matchedSku = expect.arrayContaining([
        expect.objectContaining({
          shortcode: catalog?.shortcode,
          matchReason: "external_id",
        }),
      ]);
      expect(result.structuredOutput).toMatchObject({
        entries: [
          {
            query: principalTitle,
            candidates: catalog ? matchedSku : [],
            skuCollision: catalog ? { externalId: UNTYPED_GOODS_SKU } : null,
          },
        ],
      });
      expect(
        await lookup("refuse-unlisted-product", "Unrelated synthetic item"),
      ).toMatchObject({ isError: true });
    };
    if (shared) await verifyLookup();
    const verifyRevoked = async () => {
      await shared!.share(false);
      const revoked = await call(
        "run_read",
        "repair_context",
        {},
        "revoked-context",
      );
      expect(revoked.structuredOutput).not.toHaveProperty(
        "investigation.receiptProductRepair",
      );
      expect(await lookup("revoked-product-lookup")).toMatchObject({
        isError: true,
      });
      expect((await link("revoked-product")).structuredOutput).toMatchObject({
        lines: [{ status: "refused" }],
      });
      await shared!.share(true);
    };
    if (shared) await verifyRevoked();
    const verifyShippingExcluded = async () => {
      expect(
        (await link("refuse-shipping-product", shipping!.shortcode))
          .structuredOutput,
      ).toMatchObject({
        lines: [{ status: "refused", reason: "not_expected" }],
      });
      expect(await liveItems()).toEqual(before);
    };
    if (optionalProducts) await verifyShippingExcluded();
    const verifyReuseOnly = async () => {
      const result = await link("refuse-untyped-creation", undefined, [
        { create: {} },
      ]);
      expect(
        JSON.stringify(result.structuredOutput ?? result.output),
      ).toContain(
        "A new Product needs an explicit choice for a verified goods line",
      );
      expect(await liveItems()).toEqual(before);
    };
    if (reuseOnly) await verifyReuseOnly();
    const linkedProduct = await link("product-create");
    if (linkedProduct.isError)
      throw new Error(JSON.stringify(linkedProduct.output));
    const linkReceipt = z.object({
      lines: z.array(
        z.object({
          status: z.literal("applied"),
          receiptRef: z.string(),
          created: z.literal(!reuseOnly),
        }),
      ),
    });
    const firstRef = linkReceipt.parse(linkedProduct.structuredOutput).lines[0]!
      .receiptRef;
    expect((await link("product-create")).structuredOutput).toMatchObject({
      lines: [{ replayed: true }],
    });
    expect((await link("product-second")).structuredOutput).toMatchObject({
      lines: [{ status: "refused", reason: "already_linked" }],
    });
    const [published, ...otherItems] = await liveItems();
    expect(otherItems).toEqual(before.slice(1));
    const createdId = expect.any(String);
    expect(published).toMatchObject({
      ...item,
      productId: catalog?.id ?? createdId,
      productQuantity: 1,
    });
    expect(
      await q().select().from(purchase).where(eq(purchase.id, linked)),
    ).toEqual([{ ...order, updatedAt: expect.any(Date) }]);
    expect(await finances()).toEqual(bookedFacts);
    const undo = (memberCall = fixture.memberMcp(), ref = firstRef) =>
      memberCall("run", {
        action: "undo_repair_write",
        input: {
          purchaseShortcode: receiptProductRepair.purchaseShortcode,
          receiptRef: ref,
        },
      });
    const verifySharedUndoScope = async () => {
      await shared!.share(false);
      expect(await undo(fixture.memberMcp(shared!.userId))).toMatchObject({
        isError: true,
      });
    };
    const verifySecondLink = async () => {
      const second = await link(
        "second-good",
        exposed.find((line) => line.title === SECOND_RECEIPT_TITLE)!
          .expenseShortcode,
      );
      const secondRef = linkReceipt.parse(second.structuredOutput).lines[0]!
        .receiptRef;
      expect((await liveItems()).map(({ productId }) => productId)).toEqual([
        expect.any(String),
        expect.any(String),
      ]);
      expect(
        (await undo(fixture.memberMcp(), secondRef)).structuredContent,
      ).toMatchObject({ replayed: false });
    };
    if (twoGoods) await verifySecondLink();
    const verifyOwnershipChange = async () => {
      await q()
        .update(purchase)
        .set({ purchaserOverrideId: home.party.id })
        .where(eq(purchase.id, linked));
      expect(await undo()).toMatchObject({
        isError: true,
        content: expect.arrayContaining([
          expect.objectContaining({
            text: expect.stringContaining("The recorded purchaser changed"),
          }),
        ]),
      });
      expect((await liveItems())[0]).toMatchObject({
        productId: expect.any(String),
      });
    };
    if (ownershipChange) return verifyOwnershipChange();
    if (shared) await verifySharedUndoScope();
    expect((await undo()).structuredContent).toMatchObject({ replayed: false });
    expect((await undo()).structuredContent).toMatchObject({ replayed: true });
    if (shared) await shared.share(true);
    expect(await liveItems()).toEqual(before);
    expect(await finances()).toEqual(bookedFacts);
    expect((await link("product-held")).structuredOutput).toMatchObject({
      lines: [{ status: "refused", reason: "needs_choice" }],
    });
    const verifyHeld = async () =>
      expect(
        (await call("run_read", "repair_context", {}, "held-context"))
          .structuredOutput,
      ).not.toHaveProperty("investigation.receiptProductRepair");
    const verifyNewProductUndone = async () =>
      expect(
        await q()
          .select({ deletedAt: product.deletedAt })
          .from(product)
          .where(eq(product.id, published!.productId!)),
      ).toEqual([{ deletedAt: expect.any(Date) }]);
    if (optionalProducts) await verifyNewProductUndone();
    if (reuseOnly || optionalProducts) await verifyHeld();
    expect(await seeded.linked()).toBe(linked);
  }

  async function verifyReimportHold(
    seeded: Awaited<ReturnType<typeof seedTarget>>,
    home: Awaited<ReturnType<typeof household>>,
    original: typeof email.$inferSelect,
    deletedProductId: string,
    previousRunId: string,
  ) {
    const previous = await runRow(previousRunId);
    await controlRun(ctx.db, ctx.actor, {
      action: "cancel",
      runPublicId: parseShortcodeFor("run", previous.shortcode),
    });
    const { started, call } = await startProductInvestigation(seeded, home);
    expect(started.id).not.toBe(previous.id);
    const search = await call(
      "run_read",
      "investigation_mail_search",
      {
        anchor: { kind: "receipt", terms: ["A Long Journal"] },
      },
      "find-after-undo",
    );
    const found = z
      .object({ candidates: z.array(z.object({ candidate: z.string() })) })
      .parse(search.structuredOutput);
    expect(found.candidates).toHaveLength(1);
    const acquired = await call(
      "run",
      "investigation_mail_acquire",
      {
        candidate: found.candidates[0]!.candidate,
        importOrder: true,
      },
      "acquire-after-undo",
    );
    expect(acquired).toMatchObject({
      structuredOutput: { status: "import_pending" },
    });
    const [child] = await q()
      .select()
      .from(run)
      .where(eq(run.parentRunId, started.id));
    const childActor = buildActorContext(ctx.actor.userId, "mcp", {
      runId: child!.id,
      agentId: `pi:${child!.id}`,
    });
    const execution = executionFor(child!.id, child!.dispatchEventId!);
    await expect(
      preparePurchaseImport(
        ctx.db,
        preparePurchaseImportInput.parse({
          ...receiptPreparation(
            original.mailboxId,
            original.messageId,
            original.checksum,
            {
              stableOrderId: "reimport-order",
              itemOperationId: "reimport-original",
              vendorId: home.vendor.shortcode,
              candidate: seeded.extraction,
            },
          ),
          _runExecution: execution("prepare-reimport"),
        }),
        childActor,
      ),
    ).rejects.toThrow(/This Email has a Purchase-link question/u);
    expect(await fixture.livePurchases(home.vendor.id)).toEqual([]);
    expect(await seeded.linked()).toBeNull();
    expect(
      await q()
        .select()
        .from(product)
        .where(eq(product.name, WRAPPED_RECEIPT_TITLE)),
    ).toMatchObject([{ id: deletedProductId, deletedAt: expect.any(Date) }]);
  }

  async function verifyHouseholdUndo(
    seeded: Awaited<ReturnType<typeof seedTarget>>,
    purchaser: Awaited<ReturnType<typeof household>>["party"],
    runId: string,
    id: NonNullable<Awaited<ReturnType<typeof seeded.linked>>>,
    shared: boolean,
    unrelatedEdit = false,
  ) {
    const [saved] = await q()
      .select()
      .from(purchase)
      .where(eq(purchase.id, id));
    const [vendorBinding] = await q()
      .select()
      .from(vendorAccount)
      .where(eq(vendorAccount.id, saved!.vendorAccountId!));
    expect(vendorBinding?.ledgerPartyId).toBe(purchaser.id);
    expect(saved).toMatchObject({
      orderId: seeded.extraction.orderId,
      statedTotal: 2000n,
    });
    expect(await fixture.livePurchases(saved!.vendorId)).toHaveLength(1);
    if (seeded.bank) await verifyPreservedCharge(seeded.bank, id);
    const invoke = fixture.memberMcp();
    const snapshot = await invoke("run_read", {
      action: "work_snapshot",
      input: { runId: (await runRow(runId)).shortcode },
    });
    const { repairWrites: changes } = z
      .object({
        repairWrites: z.array(
          z.object({ receiptRef: z.string(), kind: z.string() }),
        ),
      })
      .parse(snapshot.structuredContent);
    const change = changes.find(({ kind }) => kind === "itemize_purchase");
    const undo = (member = invoke) =>
      member("run", {
        action: "undo_repair_write",
        input: {
          purchaseShortcode: saved!.shortcode,
          receiptRef: change!.receiptRef,
        },
      });
    const verifySharedOwnership = async () => {
      expect(
        await readUndoableWrites(
          ctx.db,
          purchaser.id,
          parseShortcodeFor("purchase", saved!.shortcode),
        ),
      ).toEqual([]);
      expect(await undo(fixture.memberMcp(purchaser.userId!))).toMatchObject({
        isError: true,
        content: [
          expect.objectContaining({
            text: expect.stringContaining("Only the member who started"),
          }),
        ],
      });
    };
    const verifyUnrelatedEditBlocksUndo = async () => {
      await q()
        .update(expense)
        .set({ notes: "Synthetic later edit" })
        .where(
          and(eq(expense.purchaseId, id), eq(expense.lineKind, "principal")),
        );
      expect(await undo()).toMatchObject({
        isError: true,
        content: expect.arrayContaining([
          expect.objectContaining({
            text: expect.stringContaining("This import has changed"),
          }),
        ]),
      });
      expect(await seeded.linked()).toBe(id);
    };
    if (unrelatedEdit) return verifyUnrelatedEditBlocksUndo();
    if (shared) await verifySharedOwnership();
    expect((await undo()).structuredContent).toMatchObject({ replayed: false });
    expect((await undo()).structuredContent).toMatchObject({ replayed: true });
    expect(await seeded.linked()).toBe(seeded.startingLink);
    if (seeded.bank) await verifyRestoredCharge(seeded.bank);
    expect(await fixture.livePurchases(saved!.vendorId)).toHaveLength(
      seeded.bank ? 1 : 0,
    );
  }
  type BankBooking = NonNullable<
    Awaited<ReturnType<typeof seedTarget>>["bank"]
  >;
  async function verifyPreservedCharge(
    bank: BankBooking,
    purchaseId: BankBooking["id"],
  ) {
    expect(purchaseId).toBe(bank.id);
    expect(await bank.allocations()).toEqual(bank.prior);
    expect(
      await q()
        .select({ kind: expense.lineKind })
        .from(expense)
        .where(and(eq(expense.purchaseId, bank.id), isNull(expense.deletedAt))),
    ).toEqual(
      expect.arrayContaining([{ kind: "principal" }, { kind: "shipping" }]),
    );
  }
  async function verifyRestoredCharge(bank: BankBooking) {
    expect(
      await q().select().from(purchase).where(eq(purchase.id, bank.id)),
    ).toMatchObject([
      {
        orderId: null,
        statedTotal: null,
        vendorAccountId: null,
        purchaserOverrideId: null,
      },
    ]);
    expect(await bank.allocations()).toEqual(bank.prior);
    expect(
      await q()
        .select({ deletedAt: expense.deletedAt })
        .from(expense)
        .where(eq(expense.id, bank.placeholder.id)),
    ).toEqual([{ deletedAt: null }]);
  }

  async function seedReceiptMailbox(
    home: Awaited<ReturnType<typeof household>>,
    shared: boolean,
  ) {
    const member = await actorRow();
    const mailboxId = "synthetic-one-pi-receipt";
    const mailboxEmail = shared
      ? "synthetic-one-pi-owner@example.test"
      : member.email;
    const userId = shared
      ? testUserId("synthetic-one-pi-owner")
      : ctx.actor.userId;
    const party = shared
      ? await addMember(userId, "Other synthetic member", mailboxEmail)
      : home.party;
    const mailboxOwner = { userId, ledgerPartyId: party.id };
    await connectMailbox(mailboxId, userId);
    const share = (enabled: boolean) =>
      setHouseholdReceiptLookup(ctx.db, { mailboxId, enabled }, mailboxOwner);
    if (shared) await share(true);
    return {
      member,
      mailboxId,
      mailboxEmail,
      userId,
      party,
      mailboxOwner,
      share,
    };
  }

  function receiptCase(outcome: string) {
    const retainedShopLink = outcome.includes("from a retained Shopify");
    const wrappedReceipt = outcome.includes("wrapped receipt");
    const wrongCard = outcome.endsWith("wrong card");
    const wrongDay = outcome.endsWith("wrong day");
    const itemized = outcome.includes("already itemized");
    const zeroCostGoods = outcome.includes("with a zero-price good");
    const untypedBookedGoods = outcome.includes("reusing an untyped good");
    const twoGoods = outcome.includes("with two goods") || zeroCostGoods;
    const ownReceipt = outcome.includes("on own receipt");
    const productCase = outcome.includes("with Product") && !itemized;
    const rivalProduct = outcome.endsWith("with Product rival");
    const preserveProduct = outcome.endsWith("with Product edited");
    const referenceProduct = outcome.endsWith("with Product referenced");
    const reusedNumberAt = outcome.includes("with an old order number")
      ? outcome.endsWith("prepare")
        ? "prepare"
        : "commit"
      : undefined;
    const plainShopLink = outcome.includes("plain text link") || wrappedReceipt;
    const householdTarget: "expense" | "purchase" | undefined =
      outcome === "book household receipt from a numberless Purchase"
        ? "purchase"
        : outcome === "book household receipt from a posted Expense"
          ? "expense"
          : undefined;
    const numberless =
      outcome === "book household receipt with no number into posted charge" ||
      householdTarget === "purchase";
    const attributedSender =
      outcome === "book household receipt through a verified Shopify sender";
    const keepShopLink =
      outcome === "book household receipt through a linked Shop";
    const sellerConflict =
      outcome === "book household receipt with an unconfirmed statement seller";
    const reuse =
      outcome.endsWith("into posted charge") ||
      attributedSender ||
      keepShopLink ||
      sellerConflict ||
      (retainedShopLink &&
        !reusedNumberAt &&
        (!itemized || !ownReceipt) &&
        !rivalProduct &&
        !outcome.includes("into a new Purchase")) ||
      !!householdTarget;
    return {
      reuse,
      numberless,
      attributedSender,
      keepShopLink,
      sellerConflict,
      householdTarget,
      wrappedReceipt,
      wrongCard,
      wrongDay,
      itemized,
      ownReceipt,
      twoGoods,
      zeroCostGoods,
      untypedBookedGoods,
      optionalProducts: outcome.endsWith("in a Product-optional category"),
      productCase,
      rivalProduct,
      preserveProduct,
      referenceProduct,
      reusedNumberAt,
      retainedShopLink,
      plainShopLink,
    };
  }

  it.each([
    "book",
    "book shared",
    "book household receipt",
    "book household receipt into posted charge",
    "book household receipt from a retained Shopify plain text link",
    "book household receipt from a retained Shopify HTML link",
    "book household receipt from a retained Shopify wrapped receipt into posted charge",
    "book household receipt from a retained Shopify wrapped receipt into a new Purchase",
    "book household receipt from a retained Shopify wrapped receipt with Product into posted charge",
    "book household receipt from a retained Shopify wrapped receipt with Product into a new Purchase",
    "book household receipt from a retained Shopify wrapped receipt with Product already itemized on own receipt",
    "book household receipt from a retained Shopify wrapped receipt with Product already itemized on own receipt reusing an untyped good",
    "book household receipt from a retained Shopify wrapped receipt into a new Purchase on own receipt with a zero-price good",
    "book household receipt from a retained Shopify wrapped receipt with Product already itemized on own receipt in the same run",
    "book household receipt from a retained Shopify wrapped receipt with Product already itemized with two goods on own receipt",
    "book household receipt from a retained Shopify wrapped receipt with Product already itemized with two goods on own receipt and an unrelated later edit",
    "book household receipt from a retained Shopify wrapped receipt with Product already itemized",
    "book household receipt from a retained Shopify wrapped receipt with Product already itemized reusing an untyped good",
    "book household receipt from a retained Shopify wrapped receipt with Product already itemized in a Product-optional category",
    "book household receipt from a retained Shopify wrapped receipt with Product already itemized and a changed purchaser",
    "book household receipt from a retained Shopify wrapped receipt with Product into a new Purchase on own receipt",
    "book household receipt from a retained Shopify wrapped receipt with Product rival",
    "book household receipt from a retained Shopify wrapped receipt with Product edited",
    "book household receipt from a retained Shopify wrapped receipt with Product referenced",
    "book household receipt from a retained Shopify wrapped receipt with the wrong card",
    "book household receipt from a retained Shopify wrapped receipt on the wrong day",
    "book household receipt from a retained Shopify wrapped receipt with an old order number at prepare",
    "book household receipt from a retained Shopify wrapped receipt with an old order number at commit",
    "book household receipt with no number into posted charge",
    "book household receipt through a verified Shopify sender",
    "book household receipt through a linked Shop",
    "book household receipt from a numberless Purchase",
    "book household receipt from a posted Expense",
    "book household receipt with an unconfirmed statement seller",
    "book household receipt from wrong Shopify shop",
    "book household receipt from a Shopify link on a different domain",
    "cancel during prepare",
    "cancel during commit",
  ] as const)(
    "runs one investigation through ordinary MCP and can %s",
    async (outcome) => {
      const home = await household();
      const householdRepair = outcome.startsWith("book household");
      const { ownReceipt, itemized, ...receiptOptions } = receiptCase(outcome);
      const shared =
        outcome === "book shared" || (householdRepair && !ownReceipt);
      const {
        member,
        mailboxId,
        mailboxEmail,
        userId,
        party,
        mailboxOwner,
        share,
      } = await seedReceiptMailbox(home, shared);
      const {
        wrongDay,
        reusedNumberAt,
        retainedShopLink,
        plainShopLink,
        productCase,
        rivalProduct,
        preserveProduct,
        referenceProduct,
        ...options
      } = receiptOptions;
      const {
        wrappedReceipt,
        wrongCard,
        numberless,
        householdTarget,
        sellerConflict,
      } = options;
      const seeded = await seedTarget(home, party, {
        householdRepair,
        ...options,
      });
      const originalText = pageText().split("\nPayment method\n")[0]!;
      const text = numberless
        ? originalText.replace(`Order # ${ORDER}\n`, "")
        : originalText;
      const platformSender =
        householdRepair &&
        !ownReceipt &&
        !householdTarget &&
        outcome !== "book household receipt";
      const wrongShop =
        outcome === "book household receipt from wrong Shopify shop";
      const wrongDomain =
        outcome ===
        "book household receipt from a Shopify link on a different domain";
      const wrappedText = () =>
        [
          "Order details",
          `Order # ${ORDER}`,
          seeded.extraction.sourceReferences!.lines[0]!,
          ...(options.twoGoods ? [] : ["Subtotal\r\n\r\n$12.00"]),
          seeded.extraction.sourceReferences!.lines[1]!,
          "Total\r\n\r\n$20.00 USD",
          SHOPIFY_PAYMENT_QUOTE,
        ].join("\r\n\r\n");
      const receiptText = wrappedReceipt
        ? wrappedText()
        : householdRepair
          ? text
              .replace("Oak tray\nQty: 1\n$8.00", "Shipping $8.00")
              .replace(
                "Shipping $8.00",
                seeded.product
                  ? "SKU: SYNTH-PINE\nShipping $8.00"
                  : "Shipping $8.00",
              )
          : text;
      const testKey = "synthetic-only-key-".repeat(80);
      const shopId = wrongShop ? "909090" : shopOrderFixture().shopify_shop_id;
      const shopLink = retainedShopLink
        ? `https://www.store.example/${shopId}/orders/${"a1".repeat(16)}/authenticate?key=${testKey}#synthetic-fragment`
        : `https://${wrongDomain ? "unrelated.example" : "store.example"}/${shopId}/orders/synthetic-order`;
      const linkText = plainShopLink
        ? `Order details ( ${shopLink} )`
        : `<a href="${shopLink}">View order</a>`;
      const payload = platformSender
        ? {
            mimeType: "multipart/alternative",
            parts: [
              plainMailPart(
                plainShopLink ? `${receiptText}\n${linkText}` : receiptText,
              ),
              {
                mimeType: "text/html",
                body: {
                  data: Buffer.from(
                    `${receiptText
                      .split("\n")
                      .map((line) => `<p>${line}</p>`)
                      .join("")}<p>${linkText}</p>`,
                  ).toString("base64url"),
                },
              },
            ],
          }
        : plainMailPart(receiptText);
      const receiptInstant = new Date(
        Date.parse(RECEIPT_TIME) +
          (wrongDay ? 86400000 : wrappedReceipt ? 3000 : 0),
      );
      const original = {
        id: "exact-receipt",
        internalDate: String(receiptInstant.getTime()),
        payload: {
          ...payload,
          headers: [
            {
              name: "From",
              value: platformSender
                ? `Synthetic Press <store+${shopOrderFixture().shopify_shop_id}@t.shopifyemail.com>`
                : `${home.vendor.name} <orders@mail.store.example>`,
            },
            { name: "To", value: mailboxEmail },
            { name: "Subject", value: "Your order receipt" },
            {
              name: "Authentication-Results",
              value: platformSender
                ? "mx.google.com; dmarc=pass header.from=shopifyemail.com"
                : "mx.google.com; dmarc=pass header.from=store.example",
            },
          ],
        },
      };
      const provider = syntheticGmail(
        async () => ({ messages: [original] }),
        async () => original,
        mailboxEmail,
      );
      vi.spyOn(gmail, "gmailProviderForUser").mockResolvedValue(provider);
      const seedRetainedCopy = async () => {
        const normalized = normalizeMessage(mailboxId, original);
        const checksum = await originalChecksum(normalized);
        const mail = await fixture.inEnv(() =>
          retainedMailFixture(ctx.db, {
            ...mailboxOwner,
            mailboxId,
            messageId: original.id,
            receivedAt: receiptInstant,
            sender: normalized.mail.headers.from,
            subject: normalized.mail.headers.subject,
            checksum,
            content: {
              ...normalized.mail,
              labelIds: [...normalized.mail.labelIds],
            },
          }),
        );
        await q()
          .update(email)
          .set({ status: "unsettled" })
          .where(eq(email.orderMailId, mail.id));
        return mail;
      };
      const priorMail = retainedShopLink ? await seedRetainedCopy() : null;
      const dispatched = () =>
        queued.mock.calls
          .map(([message]) => message)
          .filter(
            ({ purpose }) =>
              purpose === "purchase_repair" || purpose === "mail_import",
          )
          .map(({ runId: id }) => id);
      queued.mockClear();
      const { runId } = await startInvestigation(
        home.party,
        {
          target: seeded.target,
          intent: "find_purchase",
          mode: "repair",
        },
        member,
      );
      const parentId = parseEntityId("run", runId);
      const { dispatchEventId: generation } = await runRow(runId);
      if (!generation) throw new Error("Missing investigation generation");
      await authorizePurchaseAgent(ctx.db, ctx.actor.userId);
      expect(
        await acknowledgeRunCoordinator(ctx.db, {
          runId: parentId,
          eventId: generation,
        }),
      ).toBe(true);

      const services = runServicesFor(
        fromPartial<Env>({
          HYPERDRIVE: fromPartial({ connectionString: ctx.databaseUrl }),
          BACKGROUND_QUEUE: fromPartial({
            send: async (message: { kind?: string }) => {
              if (message.kind === "run_step") queued(message);
            },
          }),
        }),
        { waitUntil: (work) => void work.catch(() => {}) },
        runId,
      );
      const state = new Map<string, string>();
      const attempts = mailAttempts({
        read: (key) => state.get(key),
        write: (key, value) => {
          state.set(key, value);
        },
      });
      const model = () => "synthetic-model";
      const signal = new AbortController().signal;
      const toolContext = { ...BACKGROUND_CONTEXT, abortSignal: signal };
      const recordAttempt: typeof services.mailAttempt = async (attempt) =>
        mailAttemptResult.parse(
          await services.receiptWork(
            { kind: "attempt", generation, attempt },
            model(),
            signal,
          ),
        );
      let loseCommitAnswer = true;
      const invoke = runMcpClient(
        () => ({
          ...services,
          receiptWork: async (input, ...args) => {
            const response = await services.receiptWork(input, ...args);
            if (
              input.kind === "call" &&
              input.args.action === "commit" &&
              loseCommitAnswer &&
              !cubbyToolResult(response).isError
            ) {
              loseCommitAnswer = false;
              throw new Error("Synthetic lost commit acknowledgement");
            }
            return response;
          },
        }),
        model,
        "purchase_repair",
        (work) => {
          attempts.observeClaim(work);
          return attempts.source() !== undefined;
        },
      );
      const agentScope = await services.loadScope();
      expect(agentScope).toMatchObject({ investigation: "repair" });
      const tool = cubbyMcpExtension(
        purchaseAgentToolCatalog("purchase_repair", agentScope.investigation),
        invoke,
        async () => generation,
        runId,
        true,
        undefined,
        undefined,
        attempts.source,
        (commit, write) => attempts.publish(commit, write, recordAttempt),
        true,
      );
      const call = async (
        name: string,
        action: string,
        input: JsonObject,
        id = typeof input.operationId === "string" ? input.operationId : action,
        wake = false,
      ) => {
        const registered = tool.tools?.find(
          ({ name: key }) => key === `mcp__cubby__${name}`,
        );
        if (!registered) throw new Error(`Missing MCP tool ${name}`);
        const args = {
          action,
          input,
          _runExecution: { operationId: id, runId: crypto.randomUUID() },
        };
        const api = fromPartial<ToolExecutionApi>({
          taskId: id,
          getTask: async () => undefined,
          now: () => 0,
          details: async () => {},
          commit: async () => {},
          ...(wake && {
            wake: fromPartial({}),
            checkpoint: { recheck: 0, status: "classification_pending" },
          }),
        });
        return registered.execute(args, api, toolContext);
      };

      await expect(call("purchase_import", "prepare", {})).rejects.toThrow(
        /Acquire the exact receipt/,
      );
      expect(
        purchaseAgentToolCatalog("purchase_repair", "investigate").map(
          ({ name }) => name,
        ),
      ).toEqual(["run_read"]);
      const verifyRepairContext = async () => {
        const context = await call("run_read", "repair_context", {});
        expect(context.structuredOutput).toMatchObject({
          mode: "repair",
          targetKind: "investigation",
          investigation: {
            ...(shared && { householdReceiptRepair: true }),
            ...(householdTarget && {
              target: { entity: "purchase", id: seeded.bank?.shortcode },
            }),
          },
        });
      };
      if (householdRepair) await verifyRepairContext();
      const search = await call("run_read", "investigation_mail_search", {
        anchor: householdRepair
          ? {
              kind: "receipt",
              terms: [wrappedReceipt ? "A Long Journal" : "Pine mug"],
            }
          : { kind: "order", value: ORDER },
      });
      const {
        candidates: [lead],
      } = z
        .object({
          candidates: z.array(z.object({ candidate: z.string() })),
        })
        .parse(search.structuredOutput);
      const selection = { candidate: lead!.candidate, importOrder: true };
      const classifyNewReceipt = async () => {
        await expect(
          call("run", "investigation_mail_acquire", selection),
        ).resolves.toMatchObject({ kind: "sleep" });
        await classifyReceipt(provider, {
          ...mailboxOwner,
          mailboxId,
          messageId: original.id,
        });
      };
      const verifySearchExcerpt = () => {
        const data = z
          .object({ candidates: z.array(z.object({ text: z.string() })) })
          .parse(search.structuredOutput);
        const excerpt = data.candidates[0]!.text;
        expect(excerpt).toContain(
          wrappedReceipt ? "$20.00 USD" : "Grand total $20.00",
        );
        expect.soft(excerpt.includes("synthetic-only-key-")).toBe(false);
        expect.soft(excerpt.includes("synthetic-fragment")).toBe(false);
      };
      if (priorMail) verifySearchExcerpt();
      else await classifyNewReceipt();
      if (outcome === "book shared") {
        const [retained] = await q()
          .select()
          .from(email)
          .where(eq(email.mailboxId, mailboxId));
        await q()
          .insert(decision)
          .values({
            channel: "assignment",
            subject: `email:${retained!.id}`,
            slot: "purchaser",
            field: "purchaser",
            kind: "set",
            value: { checksum: retained!.checksum, partyId: home.party.id },
            actorKind: "member",
            actorId: ctx.actor.userId,
          });
      }
      const acquire = () =>
        call("run", "investigation_mail_acquire", selection, undefined, true);
      const verifyWrongShop = async () => {
        const result = await acquire();
        expect(result.structuredOutput).toMatchObject({
          status: "import_unresolved",
          reason: expect.stringContaining(
            wrongDomain
              ? "no Shopify order link on the saved seller's domain"
              : "A merchant order link names a different Shopify ID",
          ),
        });
        expect(await seeded.linked()).toBeNull();
        expect(await fixture.livePurchases(home.vendor.id)).toEqual([]);
      };
      const verifyConflictingSeller = async () => {
        expect((await acquire()).structuredOutput).toMatchObject({
          status: "import_unresolved",
          reason: expect.stringContaining(
            "does not independently connect its Vendor",
          ),
        });
        expect(await seeded.linked()).toBeNull();
        await verifyRestoredCharge(seeded.bank!);
        expect(await fixture.livePurchases(home.vendor.id)).toHaveLength(1);
      };
      if (sellerConflict) return verifyConflictingSeller();
      if (wrongShop || wrongDomain) return verifyWrongShop();
      const acquired = await (priorMail
        ? call("run", "investigation_mail_acquire", selection)
        : acquire());
      expect(acquired).toMatchObject({
        structuredOutput: {
          status: "import_claimed",
          original: {
            read: { boundToRun: true },
            email: { mailboxId, messageId: original.id },
          },
        },
      });

      const [child] = await q()
        .select()
        .from(run)
        .where(eq(run.parentRunId, parentId));
      expect(child).toMatchObject({
        actorUserId: ctx.actor.userId,
        ledgerPartyId: home.party.id,
      });
      expect(await runRow(runId)).toMatchObject({
        actorUserId: ctx.actor.userId,
        ledgerPartyId: home.party.id,
      });
      expect(await loadRunDetail(ctx.db, child!.shortcode)).toMatchObject({
        dispatch: { state: "managed_by_parent", eventId: null },
        restartInputs: null,
      });
      const receiptControlRefusal =
        "This receipt belongs to its initiating investigation. Control that Run instead.";
      expect(
        (await readRunById(ctx.db, child!.id, { actor: ctx.actor }))
          .commandRefusals?.pause,
      ).toBe(receiptControlRefusal);
      await expect(
        controlRun(ctx.db, ctx.actor, {
          action: "pause",
          runPublicId: parseShortcodeFor("run", child!.shortcode),
        }),
      ).rejects.toThrow(receiptControlRefusal);
      const childDispatch = {
        runId: child!.id,
        eventId: child!.dispatchEventId!,
      };
      expect(await canDispatchRunCoordinator(ctx.db, childDispatch)).toBe(
        false,
      );
      expect(await acknowledgeRunCoordinator(ctx.db, childDispatch)).toBe(
        false,
      );
      expect(
        await resumeAuthorizedRuns(
          ctx.db,
          ctx.actor.userId,
          new Date(Date.now() + 90_000),
        ),
      ).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: child!.id })]),
      );
      expect(dispatched()).toEqual([runId]);

      await expect(
        call("purchase_import_read", "operation_status", {
          operationId: "investigation-receipt-claim",
        }),
      ).rejects.toThrow(/preparation or commit/);
      await expect(
        services.receiptWork(
          { kind: "claim", generation: crypto.randomUUID() },
          model(),
          signal,
        ),
      ).rejects.toThrow(/generation/);
      const verifyCancellation = async (
        write: () => ReturnType<typeof call>,
        operationId: string,
      ) => {
        const parent = await runRow(runId);
        const moneyReady = Promise.withResolvers<number>();
        const releaseMoney = Promise.withResolvers<void>();
        const money = withMoneyLock(ctx.db, async (tx) => {
          const {
            rows: [session],
          } = await getDb(tx).execute<{ pid: number }>(
            sql`SELECT pg_backend_pid() AS pid`,
          );
          moneyReady.resolve(session!.pid);
          await releaseMoney.promise;
        });
        const writerBlockedBy = (db: Database, pid: number) =>
          pollUntil(
            async () => {
              const {
                rows: [writer],
              } = await getDb(db).execute<{ pid: number }>(
                sql`SELECT pid FROM pg_stat_activity
                    WHERE datname = current_database() AND ${pid} = any(pg_blocking_pids(pid))`,
              );
              return writer?.pid;
            },
            {
              label: "receipt writer blocked in PostgreSQL",
              timeoutMs: 4500,
              intervalMs: 20,
            },
          );
        let pending: ReturnType<typeof call> | undefined;
        try {
          const moneyPid = await Promise.race([
            moneyReady.promise,
            money.then(() => {
              throw new Error("Money gate closed before the writer started.");
            }),
          ]);
          pending = write();
          // Retain both outcomes, including a deadlock before cancellation returns.
          void pending.catch(() => {});
          const writerPid = await writerBlockedBy(ctx.db, moneyPid);
          const cancelled = await withTransactionDatabase(
            ctx.db,
            async (tx) => {
              await getDb(tx).execute(sql`SET LOCAL lock_timeout = '3s'`);
              await getDb(tx)
                .select({ id: run.id })
                .from(run)
                .where(eq(run.id, parentId))
                .for("no key update");
              const {
                rows: [session],
              } = await getDb(tx).execute<{ pid: number }>(
                sql`SELECT pg_backend_pid() AS pid`,
              );
              releaseMoney.resolve();
              expect(await writerBlockedBy(tx, session!.pid)).toBe(writerPid);
              return controlRun(tx, ctx.actor, {
                runPublicId: parseShortcodeFor("run", parent.shortcode),
                action: "cancel",
              });
            },
          );
          expect(cancelled.status).toBe("cancelled");
          expect(await pending).toMatchObject({
            isError: true,
            output: expect.arrayContaining([
              expect.objectContaining({
                text: expect.stringContaining(
                  "investigation is no longer authorized",
                ),
              }),
            ]),
          });
        } finally {
          releaseMoney.resolve();
          await Promise.allSettled(pending ? [money, pending] : [money]);
        }
        const [closed] = await q()
          .select()
          .from(run)
          .where(eq(run.id, child!.id));
        expect(closed).toMatchObject({
          status: "needs_review",
          coordinatorStartedAt: null,
        });
        const [held] = await q()
          .select()
          .from(email)
          .where(eq(email.mailboxId, mailboxId));
        expect(held).toMatchObject({ status: "unsettled", runId: child!.id });
        expect(
          await q()
            .select()
            .from(sourceOrderObservation)
            .where(eq(sourceOrderObservation.emailId, held!.id)),
        ).toEqual([]);
        expect(
          await q()
            .select({ state: runOperation.state })
            .from(runOperation)
            .where(
              and(
                eq(runOperation.runId, child!.id),
                eq(runOperation.operationId, operationId),
              ),
            ),
        ).not.toContainEqual({ state: "completed" });
        expect(
          (await readRunById(ctx.db, child!.id, { actor: ctx.actor }))
            .commandRefusals?.restart,
        ).toBe(receiptControlRefusal);
        await expect(
          controlRun(ctx.db, ctx.actor, {
            action: "restart",
            runPublicId: parseShortcodeFor("run", child!.shortcode),
          }),
        ).rejects.toThrow(receiptControlRefusal);
        expect(dispatched()).toEqual([runId]);
      };
      const extract = {
        action: "prepare",
        input: {
          orders: [
            {
              vendorId: home.vendor.shortcode,
              extractionRevision: "synthetic",
              lineIds: ["mug", "tray"],
              extraction: {
                status: "ready",
                candidate: seeded.extraction,
              },
            },
          ],
        },
      } satisfies JsonObject;
      const extractionCall = {
        type: "toolCall" as const,
        name: "mcp__cubby__purchase_import",
        id: "prepare-once",
        arguments: extract,
      };
      attempts.bindCall(extractionCall);
      const preparedArgs = attempts.claimedCall(extractionCall)?.arguments;
      const source = attempts.source()!;
      const admission = {
        action: "admit" as const,
        generation,
        source: { ...source, evidenceVersion: source.evidenceVersion! },
        ...(await mailExtraction(extractionCall, source)),
        invocation: extractionCall.id,
        stage: "primary" as const,
      };
      attempts.reserve(extractionCall, admission);
      expect(await recordAttempt(admission)).toMatchObject({
        kind: "admitted",
      });
      const prepare = () =>
        call(
          "purchase_import",
          "prepare",
          preparedArgs!.input as JsonObject,
          extractionCall.id,
        );
      if (outcome === "cancel during prepare")
        return verifyCancellation(prepare, extractionCall.id);
      const seedOldSameNumber = (phase: "prepare" | "commit") =>
        reusedNumberAt === phase
          ? insertWithShortcode(ctx.db, "purchase", {
              vendorId: home.vendor.id,
              purchaserOverrideId: party.id,
              orderId: ORDER,
              date: "2025-09-01",
              statedTotal: 2000n,
            })
          : null;
      const verifyReusedNumber = async (
        reply: Awaited<ReturnType<typeof call>>,
        old: NonNullable<Awaited<ReturnType<typeof seedOldSameNumber>>>,
      ) => {
        expect(reply).toMatchObject({
          isError: true,
          output: expect.arrayContaining([
            expect.objectContaining({
              text: expect.stringContaining(
                "reused a printed order ID outside the order date window",
              ),
            }),
          ]),
        });
        expect(await seeded.linked()).toBeNull();
        expect(await fixture.livePurchases(home.vendor.id)).toMatchObject([
          { id: old.id, orderId: ORDER, date: old.date, statedTotal: 2000n },
        ]);
      };
      const oldAtPrepare = await seedOldSameNumber("prepare");
      const prep = await prepare();
      if (oldAtPrepare) return verifyReusedNumber(prep, oldAtPrepare);
      const verifyWrongDay = async () => {
        expect(prep).toMatchObject({
          isError: true,
          output: [
            expect.objectContaining({
              text: expect.stringContaining("disagree on the date"),
            }),
          ],
        });
        expect(await seeded.linked()).toBeNull();
        await verifyRestoredCharge(seeded.bank!);
      };
      const verifyWrongCard = async () => {
        expect(prep).toMatchObject({
          isError: true,
          output: [
            expect.objectContaining({
              text: expect.stringContaining(
                "printed tender does not match the posted charge",
              ),
            }),
          ],
        });
        expect(await seeded.linked()).toBeNull();
        await verifyRestoredCharge(seeded.bank!);
      };
      if (wrongCard) return verifyWrongCard();
      if (wrongDay) return verifyWrongDay();
      if (prep.isError) throw new Error(JSON.stringify(prep.output));
      const prepared = preparePurchaseImportOut.parse(prep.structuredOutput);
      await attempts.settlePreparation(
        extractionCall,
        prep,
        generation,
        recordAttempt,
      );
      expect(prepared.runId).toBe(child!.shortcode);

      const commit = receiptCommit(
        prepared,
        "Synthetic receipt identifies no Product variant",
        (lineId) =>
          productCase && lineId === "mug" ? { kind: "new" } : undefined,
      );
      const introduceRival = () =>
        insertWithShortcode(ctx.db, "product", { name: WRAPPED_RECEIPT_TITLE });
      const rival = rivalProduct ? await introduceRival() : null;
      const checkProductResolution = () => {
        const knownLine = seeded.extraction.lines.find(
          (line) => line.title === seeded.product!.name,
        )!;
        expect(
          prepared.orders[0]?.lines.find(
            (line) => line.title === knownLine.title,
          ),
        ).toMatchObject({
          amount: knownLine.amount,
          requiresProductResolution: false,
          candidates: expect.arrayContaining([
            expect.objectContaining({ productId: seeded.product!.shortcode }),
          ]),
        });
      };
      if (seeded.product) checkProductResolution();
      const compact = {
        ...commit,
        resolutions: commit.resolutions.map(({ stableLineId, resolution }) => ({
          stableLineId,
          resolution,
        })),
      };
      if (outcome === "cancel during commit") {
        loseCommitAnswer = false;
        return verifyCancellation(
          async () =>
            cubbyToolResult(
              await invoke("purchase_import", {
                action: "commit",
                input: commit,
                _runExecution: {
                  operationId: "commit-once",
                  runId,
                  generation,
                },
              }),
            ),
          "commit-once",
        );
      }
      const oldAtCommit = await seedOldSameNumber("commit");
      const result = await call(
        "purchase_import",
        "commit",
        compact,
        "commit-once",
      );
      const verifyProductRival = async () => {
        expect(result).toMatchObject({
          isError: true,
          output: expect.arrayContaining([
            expect.objectContaining({
              text: expect.stringContaining(rival!.shortcode),
            }),
          ]),
        });
        expect(await seeded.linked()).toBeNull();
        expect(
          await q()
            .select()
            .from(product)
            .where(eq(product.name, WRAPPED_RECEIPT_TITLE)),
        ).toMatchObject([{ id: rival!.id, deletedAt: null }]);
      };
      if (rival) return verifyProductRival();
      if (oldAtCommit) return verifyReusedNumber(result, oldAtCommit);
      if (result.isError) throw new Error(JSON.stringify(result.output));
      expect(loseCommitAnswer).toBe(false);
      expect(result.structuredOutput).toMatchObject({
        receiptRepair: { status: "import_verified", runId: child!.shortcode },
      });
      expect(
        (await call("purchase_import", "commit", compact, "commit-once"))
          .structuredOutput,
      ).toEqual(result.structuredOutput);
      expect(
        (
          await call("purchase_import_read", "operation_status", {
            operationId: "commit-once",
          })
        ).structuredOutput,
      ).toMatchObject({ state: "completed", operationId: "commit-once" });

      const [settled] = await q()
        .select()
        .from(run)
        .where(eq(run.id, child!.id));
      expect(settled).toMatchObject({
        status: "completed",
        coordinatorStartedAt: null,
      });
      const linked = await seeded.linked();
      expect(linked).toBeTruthy();
      const [retained] = await q()
        .select()
        .from(email)
        .where(eq(email.mailboxId, mailboxId));
      expect(retained).toMatchObject({
        runId: child!.id,
        status: "completed",
        ledgerPartyId: mailboxOwner.ledgerPartyId,
      });
      const observations = await q()
        .select()
        .from(sourceOrderObservation)
        .where(eq(sourceOrderObservation.emailId, retained!.id));
      expect(observations).toMatchObject([
        { ledgerPartyId: householdRepair ? party.id : home.party.id },
      ]);
      const verifyWrappedBooking = async () => {
        const [observation] = observations;
        expect(observation?.extraction.candidate?.orderedAt).toBeNull();
        expect(
          await q().select().from(purchase).where(eq(purchase.id, linked!)),
        ).toMatchObject([{ date: DAY }]);
        expect(
          await q()
            .select()
            .from(purchasePaymentEvidence)
            .where(
              eq(purchasePaymentEvidence.orderObservationId, observation!.id),
            ),
        ).toMatchObject([
          { amountMinor: 2000n, cardLastFour: "1234", tender: "card" },
        ]);
        const verifyNoAllocation = async () =>
          expect(
            await q()
              .select()
              .from(financialTransactionAllocation)
              .where(eq(financialTransactionAllocation.purchaseId, linked!)),
          ).toEqual([]);
        if (!seeded.bank) await verifyNoAllocation();
      };
      if (wrappedReceipt) await verifyWrappedBooking();
      expect(dispatched()).toEqual([runId]);
      const verifyHouseholdReadback = async () => {
        expect((await acquire()).structuredOutput).toMatchObject({
          status: "import_verified",
          purchaseId: seeded.bank?.shortcode,
        });
        expect(
          await q()
            .select({ deletedAt: expense.deletedAt })
            .from(expense)
            .where(eq(expense.id, seeded.bank!.placeholder.id)),
        ).toEqual([{ deletedAt: expect.any(Date) }]);
      };
      if (householdTarget) await verifyHouseholdReadback();
      const verifyRetainedCopy = async () => {
        const [originalRow] = await q()
          .select()
          .from(orderMail)
          .where(eq(orderMail.id, priorMail!.id));
        expect(retained).toMatchObject({
          orderMailId: priorMail!.id,
          checksum: priorMail!.rawChecksum,
        });
        expect(originalRow?.contentObjectKey).toBe(priorMail!.contentObjectKey);
        expect(
          JSON.stringify(acquired.structuredOutput).includes(
            "synthetic-only-key-",
          ),
        ).toBe(false);
      };
      if (priorMail) await verifyRetainedCopy();
      const verifyRevocation = async () => {
        await share(false);
        await expect(
          invoke("purchase_import", {
            action: "commit",
            input: commit,
            _runExecution: { operationId: "commit-once", runId, generation },
          }),
        ).rejects.toThrow(/original is unavailable/);
      };
      if (shared) await verifyRevocation();
      const wrappedProduct = async () => {
        const [row] = await q()
          .select()
          .from(product)
          .where(eq(product.name, WRAPPED_RECEIPT_TITLE));
        expect(row).toMatchObject({
          name: WRAPPED_RECEIPT_TITLE,
          deletedAt: null,
        });
        expect(
          observations[0]?.productBindings.every(
            ({ productId }) => productId !== row!.id,
          ),
        ).toBe(true);
        expect(
          await q()
            .select({
              id: expense.id,
              cost: expense.cost,
              lineKind: expense.lineKind,
              productId: expense.productId,
            })
            .from(expense)
            .where(
              and(eq(expense.purchaseId, linked!), isNull(expense.deletedAt)),
            ),
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              cost: 1200n,
              lineKind: "principal",
              productId: row!.id,
            }),
            expect.objectContaining({
              cost: 800n,
              lineKind: "shipping",
              productId: null,
            }),
          ]),
        );
        return row!;
      };
      const verifyHouseholdResult = async () => {
        const createdProduct = productCase ? await wrappedProduct() : null;
        if (preserveProduct && createdProduct)
          await q()
            .update(product)
            .set({ name: "Edited synthetic journal" })
            .where(eq(product.id, createdProduct.id));
        if (referenceProduct && createdProduct)
          await insertWithShortcode(ctx.db, "expense", {
            name: "Another synthetic use of this Product",
            date: DAY,
            productId: createdProduct.id,
            lineKind: "principal",
            costType: "materials",
          });
        const verifyProductLink = async () => {
          const knownLine = seeded.extraction.lines.find(
            (line) => line.title === seeded.product!.name,
          )!;
          expect(
            await q()
              .select({ cost: expense.cost, productId: expense.productId })
              .from(expense)
              .where(
                and(
                  eq(expense.purchaseId, linked!),
                  eq(expense.name, knownLine.title),
                  isNull(expense.deletedAt),
                  eq(expense.lineKind, "principal"),
                ),
              ),
          ).toEqual([
            {
              cost: moneyToMinor(knownLine.amount!),
              productId: seeded.product!.id,
            },
          ]);
        };
        if (seeded.product) await verifyProductLink();
        const originalReceipt = async () =>
          (
            await q()
              .select({ result: runOperation.result })
              .from(runOperation)
              .where(
                and(
                  eq(runOperation.runId, child!.id),
                  eq(runOperation.operationId, "commit-once"),
                ),
              )
          )[0];
        const verifyReceiptUndoAfterProduct = async () => {
          const prior = await originalReceipt();
          const ownershipChange = outcome.endsWith("a changed purchaser");
          await verifyAcceptedProductRepair(
            seeded,
            home,
            linked!,
            shared ? { userId, share } : undefined,
            outcome.endsWith("in the same run")
              ? (name, action, input, operationId) =>
                  call(name, action, input, operationId)
              : undefined,
            ownershipChange,
          );
          expect(await originalReceipt()).toEqual(prior);
          return ownershipChange;
        };
        if (itemized && (await verifyReceiptUndoAfterProduct())) return;
        const unrelatedEdit = outcome.endsWith("an unrelated later edit");
        await verifyHouseholdUndo(
          seeded,
          party,
          runId,
          linked!,
          shared,
          unrelatedEdit,
        );
        if (unrelatedEdit) return;
        const verifyProductUndo = async () => {
          const deletedTimestamp = expect.any(Date);
          const expectedProduct = preserveProduct
            ? { name: "Edited synthetic journal", deletedAt: null }
            : { deletedAt: referenceProduct ? null : deletedTimestamp };
          expect(
            await q()
              .select()
              .from(product)
              .where(eq(product.id, createdProduct!.id)),
          ).toMatchObject([expectedProduct]);
        };
        const verifyRetainedProduct = async () =>
          expect(
            await q()
              .select({ deletedAt: product.deletedAt })
              .from(product)
              .where(eq(product.name, UNTYPED_GOODS_TITLE)),
          ).toEqual([{ deletedAt: null }]);
        if (options.untypedBookedGoods) await verifyRetainedProduct();
        if (createdProduct) await verifyProductUndo();
        expect(
          await q().select().from(email).where(eq(email.id, retained!.id)),
        ).toMatchObject([
          { status: "unsettled", checksum: retained!.checksum },
        ]);
        if (ownReceipt && createdProduct)
          await verifyReimportHold(
            seeded,
            home,
            retained!,
            createdProduct.id,
            runId,
          );
      };
      if (householdRepair) await verifyHouseholdResult();
    },
  );
});
