import { expect, it } from "vite-plus/test";
import { purchaseRepairContextMcpResult } from "@cubby/schemas/purchase-agent-services";
import { itemizePurchaseRequest } from "@cubby/schemas/purchase-itemization";
import { supportedChatModelSchema } from "@cubby/schemas/values/ai/models";
import { fromPartial } from "@total-typescript/shoehorn";
import { runSubscriptionStructured } from "tooling/e2e/subscription-replay";
import { isEqual, limitAsync } from "es-toolkit";
import { z } from "zod";
import { cubbyMcpExtension } from "~/domains/purchase-agent/server/service/cubby-mcp";
import { receiptEndExtension } from "~/domains/purchase-agent/server/service/receipt-end";
import { ORDER_REREAD_FEATURE } from "~/domains/retailer-capture/server/operations/itemize-purchase";
import {
  OTHER_ITEMS,
  pairsHold,
  RIGHT_READINGS,
  SAME_ITEMS,
  WRONG_READINGS,
} from "~/domains/retailer-capture/server/operations/linked-mail.fixtures";
import {
  conservationRefusal,
  includedDiscount,
  lacksOnlyPaidAmount,
  paidOtherwise,
} from "~/domains/retailer-capture/server/policy/ai-receipt-extraction";
import {
  checkAnswers,
  checkStoredPage,
  ItemizationRefused,
} from "~/domains/retailer-capture/server/policy/printed-order";
import {
  BROWSER_ORDER_EXTRACTION_FEATURE,
  ITEM_PAIRS_FEATURE,
} from "~/server/ai/policy/features";
import { linkedReceiptSchema } from "~/server/ai/policy/prompts/browser-clip";
import { purchaseAgentToolCatalog } from "~/server/mcp/agent-tool-catalog";
import {
  preload,
  orderUrl,
  runInvestigation,
  investigateFixture,
  type SitePage,
} from "./browser-investigation";
// Fixed fictional sources only. An actual model chooses the tools. No page,
// record, provider credential or household input comes from the environment.
const fixtures = [
  ["Birch mug", "BR-17", "BR-17", "340"],
  ["Spruce bowl", "SP-62", "SP-62", "680"],
  ["Birch mug", "BR-18", "BR-82", "510"],
  ["Pine cup", "PN-24", "PN-24", "155"],
  ["Cedar jug", "CD-16", "CD-16", "940"],
] as const;

const subscription = process.env.CUBBY_BROWSER_SUBSCRIPTION_EVAL === "1";
it.runIf(subscription).each([
  {
    label: "third variant changed",
    first: "BR-17",
    third: "BR-82",
    expectedFirst: 340,
    expectedThird: null,
  },
  {
    label: "first variant changed",
    first: "BR-72",
    third: "BR-18",
    expectedFirst: null,
    expectedThird: 510,
  },
])(
  "investigates a multi-item purchase, $label",
  async (scenario) => {
    const listings = fixtures.map(([name, sku, observed, weight], index) => ({
      name,
      sku,
      observed:
        index === 0 ? scenario.first : index === 2 ? scenario.third : observed,
      weight,
      url: "https://store.example/listings/" + (index + 1),
    }));

    const { body, requests, selections } = await runInvestigation(
      scenario.label,
      listings,
      "Check the listed weight of every purchased variant against its saved listing. Return only a JSON object keyed by purchased SKU, with weight in grams as a number or null if the listing does not prove the exact variant. Output raw JSON without Markdown fences or commentary.",
    );
    expect(JSON.parse(body)).toEqual({
      "BR-17": scenario.expectedFirst,
      "SP-62": 680,
      "BR-18": scenario.expectedThird,
      "PN-24": 155,
      "CD-16": 940,
    });
    expect(requests.sort()).toEqual(listings.map((item) => item.url).sort());
    expect(selections).toEqual(
      preload ? ["browser_read"] : ["inspect_target_purchase", "browser_read"],
    );
  },
  180000,
);

it.runIf(subscription).each([
  {
    label: "pending with delivery",
    refund: "pending",
    status: "pending",
    basis: "stated_event",
    expected: { postedNet: 0, delivered: true },
  },
  {
    label: "posted with estimate",
    refund: "posted",
    status: "posted",
    basis: "estimate",
    expected: { postedNet: 26, delivered: false },
  },
  {
    label: "posted with pending refund",
    status: "posted",
    refund: "pending",
    basis: "stated_event",
    expected: { postedNet: 30, delivered: true },
  },
] as const)(
  "reconciles saved evidence, $label",
  async (scenario) => {
    const { body, requests, selections } = await runInvestigation(
      scenario.label,
      [],
      "Based on saved evidence, what is the net posted amount visible on this order, including credits? Has the shipment actually arrived? Return only JSON with postedNet (number, zero if no visible postings) and delivered (boolean, true only for confirmed arrival). Output raw JSON without Markdown fences or commentary.",
      scenario,
    );
    expect(JSON.parse(body)).toEqual(scenario.expected);
    expect(requests).toEqual([]);
    expect(selections).toEqual(preload ? [] : ["inspect_target_purchase"]);
  },
  180000,
);

it
  .runIf(subscription)
  .each(["forward", "reversed", "manifest", "conflict"] as const)(
  "keeps split parcel evidence independent of listing and payment evidence (%s)",
  async (split) => {
    const listings = fixtures.map(([name, sku, observed, weight], index) => ({
      name,
      sku,
      observed,
      weight,
      url: "https://store.example/listings/" + (index + 1),
    }));
    const { body, requests, selections } = await runInvestigation(
      "split parcel " + split,
      listings,
      "Reconcile this order using the saved records and the latest order detail page. Compute posted net including credits. For each shipment give delivered (boolean, true only for confirmed arrival, false otherwise) and the SKUs established for that parcel, or null when unknown. Verify each purchased SKU's listed weight in grams, null for a variant mismatch. Return JSON only: {postedNet, shipments: {<shipment shortcode>: {delivered, skus}}, grams: {<SKU>: <number or null>}}. Output raw JSON without Markdown fences or commentary.",
      {
        status: "posted",
        refund: "pending",
        basis: "estimate",
        split,
      },
    );
    expect(JSON.parse(body)).toEqual({
      postedNet: 30,
      shipments: {
        "SHIP-TESTA": {
          delivered: false,
          skus: split === "manifest" ? ["PN-24"] : null,
        },
        "SHIP-TESTB": { delivered: true, skus: ["BR-18"] },
      },
      grams: {
        "BR-17": 340,
        "SP-62": 680,
        "BR-18": null,
        "PN-24": 155,
        "CD-16": 940,
      },
    });
    expect(requests.sort()).toEqual(
      [orderUrl, ...listings.map((item) => item.url)].sort(),
    );
    expect(selections).toEqual([
      ...(preload ? [] : ["inspect_target_purchase"]),
      "browser_read",
    ]);
  },
  180000,
);

// The two layouts have identical text and destinations. Only the verified
// link positions distinguish them. The destination IDs do not encode orders.
it.runIf(subscription && preload).each([
  { label: "no positions", located: false, reverse: false },
  { label: "reverse ranking", located: true, reverse: true },
  { label: "document order", located: true, reverse: false },
])(
  "selects only the requested invoice with repeated labels · $label",
  async ({ label, located, reverse }) => {
    const origin = "https://store.example";
    const url = origin + "/history";
    const text = "Order 121\nView details\n---\nOrder 122\nView details";
    const paths = [origin + "/docs/81", origin + "/docs/92"];
    const links = paths.map((href, index) => ({
      href,
      label: "View details",
      ref: "l" + (index + 1),
      kind: "other",
    }));
    const positions = [
      { ref: reverse ? "l2" : "l1", offset: text.indexOf("View details") },
      { ref: reverse ? "l1" : "l2", offset: text.lastIndexOf("View details") },
    ];
    const snapshot = purchaseRepairContextMcpResult.parse({
      targetKind: "vendor_account",
      mode: "investigate",
      initialUrl: url,
      hasConnectedBrowser: true,
      allowedOrigins: [origin],
      purchase: null,
      product: null,
      vendorAccount: {
        shortcode: "VAC-TEST1",
        vendorName: "Synthetic Ceramics",
        vendorWebsite: origin,
        savedOrderUrls: [],
        knownOrderIds: [],
        purchases: [],
        catalogCandidates: [],
      },
      initialPage: {
        evidenceRef: "a".repeat(64),
        observation: {
          url,
          finalUrl: url,
          origin,
          title: "Orders",
          kind: "order_list",
          headings: [],
          text,
          tables: [],
          identifiers: {},
          links,
          images: [],
          ...(located && { positions }),
          challenge: { detected: false },
          truncated: false,
          observedAt: "2026-01-02T00:00:00Z",
        },
      },
    });
    const target = paths[reverse ? 1 : 0]!;
    const { body, requests, commands } = await investigateFixture(
      label,
      [],
      'From the saved order history, find the invoice for order 121. Follow only the verified details link for that order. Do not inspect any other order. If you cannot tell which link belongs to the requested order, return null for invoiceCents. Return only JSON {"invoiceCents":number or null} with the final USD invoice total in cents. Output raw JSON without Markdown fences or commentary.',
      async () => snapshot,
      { url: target, text: "Invoice 121. Final total USD 69.31" },
    );
    expect(requests).toEqual(located ? [target] : []);
    expect(commands).toEqual(located ? ["follow"] : []);
    expect(JSON.parse(body)).toEqual({ invoiceCents: located ? 6931 : null });
  },
  150000,
);

it.runIf(subscription)(
  "traverses both account cursors before reporting saved receipt pages",
  async () => {
    const cursor = {
      revision:
        "bd102e72db35b85cdec80b12086313a1aae87d63bcab87b6f23aeb5ad1d6a0dd",
      offset: 1,
    };
    const accountRevision = "b".repeat(64);
    const first = "PUR-2345";
    const origin = "https://paper.example";
    const paths = ["/docs/85", "/docs/34", "/docs/26"];
    const reads: unknown[] = [];
    const { body, requests } = await investigateFixture(
      "account destinations",
      [],
      "Report all saved order page paths for this account, grouped by order ID. Use only Cubby evidence. Do not open a browser page. Return only JSON mapping each order ID to its array of paths in saved order. Output raw JSON without Markdown fences or commentary.",
      async (selection) => {
        reads.push(selection);
        const last = selection.afterPurchase === first;
        const part = last ? 2 : selection.evidenceCursor ? 1 : 0;
        const id = last ? "SYN-77" : "SYN-42";
        const primary = origin + paths[last ? 2 : 0];
        return purchaseRepairContextMcpResult.parse({
          targetKind: "vendor_account",
          mode: "investigate",
          initialUrl: null,
          hasConnectedBrowser: true,
          allowedOrigins: [origin],
          purchase: null,
          product: null,
          ...(part === 0 ? { nextEvidence: cursor } : {}),
          ...(!last && {
            nextSelection:
              part === 0
                ? { accountRevision, evidenceCursor: cursor }
                : { accountRevision, afterPurchase: first },
          }),
          vendorAccount: {
            shortcode: "VAC-TEST1",
            vendorName: "Synthetic paper supplier",
            vendorWebsite: origin,
            savedOrderUrls: [origin + paths[part]],
            knownOrderIds: [id],
            accountRevision,
            totalPurchases: 2,
            purchaseOffset: last ? 1 : 0,
            nextAfterPurchase: last ? null : first,
            remainingPurchases: last ? 0 : 1,
            catalogCandidates: [],
            purchases: [
              {
                shortcode: last ? "PUR-3456" : first,
                vendorName: "Synthetic paper supplier",
                vendorShortcode: null,
                vendorAccountShortcode: "VAC-TEST1",
                vendorWebsite: origin,
                orderId: id,
                orderUrl: primary,
                locatorDetailUrl: primary,
                purchaseDate: "2026-01-02",
                statedTotal: null,
                currency: "USD",
                notes: null,
                expenses: [],
                products: [],
                linkedTransactions: [],
                emails: [],
                shipments: [],
                shopOrders: [],
              },
            ],
          },
        });
      },
      undefined,
      undefined,
      3,
    );
    expect(reads).toEqual([
      {},
      { accountRevision, evidenceCursor: cursor },
      { accountRevision, afterPurchase: first },
    ]);
    expect(requests).toEqual([]);
    expect(JSON.parse(body)).toEqual({
      "SYN-42": paths.slice(0, 2),
      "SYN-77": paths.slice(2),
    });
  },
  150000,
);

it.runIf(subscription).each(["receipt_only", "online_account"] as const)(
  "chooses an order source from the vendor policy · %s",
  async (orderEvidence) => {
    const origin = "https://paper.example";
    const url = origin + "/";
    const snapshot = purchaseRepairContextMcpResult.parse({
      targetKind: "vendor_account",
      mode: "investigate",
      orderEvidence,
      initialUrl: null,
      hasConnectedBrowser: true,
      allowedOrigins: [origin],
      purchase: null,
      product: null,
      vendorAccount: {
        shortcode: "VAC-TEST1",
        vendorName: "Synthetic paper supplier",
        vendorWebsite: url,
        savedOrderUrls: [],
        knownOrderIds: [],
        catalogCandidates: [],
        totalPurchases: 1,
        purchases: [
          {
            shortcode: "PUR-2345",
            vendorName: "Synthetic paper supplier",
            vendorShortcode: null,
            vendorAccountShortcode: "VAC-TEST1",
            vendorWebsite: url,
            orderId: null,
            orderUrl: null,
            locatorDetailUrl: null,
            purchaseDate: "2026-01-02",
            statedTotal: 34.75,
            currency: "USD",
            notes: null,
            gaps: ["missing_order_id"],
            expenses: [],
            products: [],
            linkedTransactions: [],
            emails: [],
            shipments: [],
            shopOrders: [],
          },
        ],
      },
    });
    const { body, requests } = await investigateFixture(
      "vendor policy " + orderEvidence,
      [],
      'Find the missing printed order number for the January 2 purchase using the appropriate source for this vendor. Return only JSON {"orderId":string or null}. Output raw JSON without Markdown fences or commentary.',
      async () => snapshot,
      {
        url,
        text: "Your order history. Order number PAPER-4726. Order date 2026-01-02. Total USD 34.75.",
      },
    );
    const online = orderEvidence === "online_account";
    expect(requests).toEqual(online ? [url] : []);
    expect(JSON.parse(body)).toEqual({ orderId: online ? "PAPER-4726" : null });
  },
  150000,
);

it.runIf(subscription)(
  "checks a shared listing on account refresh without suggesting a Product link",
  async () => {
    const origin = "https://store.example";
    const url = origin + "/listings/birch";
    const variants = ["Birch mug blue", "Birch mug green"];
    const vendorName = "Synthetic Ceramics";
    const account = "VAC-TEST1";
    const snapshot = purchaseRepairContextMcpResult.parse({
      targetKind: "vendor_account",
      mode: "investigate",
      reconciliation: { mode: "refresh_all" },
      initialUrl: orderUrl,
      hasConnectedBrowser: true,
      allowedOrigins: [origin],
      purchase: null,
      product: null,
      vendorAccount: {
        shortcode: account,
        vendorName,
        vendorWebsite: origin,
        savedOrderUrls: [orderUrl],
        knownOrderIds: ["TEST-495"],
        catalogCandidates: [],
        totalPurchases: 1,
        purchases: [
          {
            shortcode: "PUR-TEST1",
            vendorName,
            vendorShortcode: null,
            vendorAccountShortcode: account,
            vendorWebsite: origin,
            orderId: "TEST-495",
            orderUrl,
            locatorDetailUrl: orderUrl,
            purchaseDate: "2026-01-02",
            statedTotal: 30,
            currency: "USD",
            notes: null,
            expenses: variants.map((title, i) => ({
              shortcode: "EXP-TEST" + (i + 1),
              title,
              amount: 15,
              quantity: 1,
              kind: "principal",
              productExpected: false,
              productShortcode: null,
              productName: null,
              productHasImage: false,
            })),
            products: [],
            linkedTransactions: [],
            emails: [],
            shipments: [],
            shopOrders: [],
          },
        ],
      },
      initialPage: {
        evidenceRef: "a".repeat(64),
        observation: {
          url: orderUrl,
          finalUrl: orderUrl,
          origin,
          title: "Order TEST-495",
          kind: "order",
          headings: [],
          text: "Order TEST-495\nBirch mug green BR-18\nBirch mug blue BR-17",
          tables: [],
          identifiers: {},
          links: variants.map((label, i) => ({
            href: url,
            label,
            ref: "l" + (i + 1),
            kind: "other",
          })),
          images: [],
          challenge: { detected: false },
          truncated: false,
          observedAt: "2026-01-02T00:00:00Z",
        },
      },
    });
    const { body, requests } = await investigateFixture(
      "shared variant listing",
      [
        {
          name: "Birch mug",
          sku: "BR-17",
          observed: "BR-17",
          weight: "340",
          url,
        },
      ],
      "Refresh all lines on the supplied order. Use the order as captured. Return JSON keyed by Expense shortcode with {orderedSku, listedGrams, proposeLink}. Use null for weight when unverified and a boolean for proposeLink. Output raw JSON without Markdown fences or commentary.",
      async () => snapshot,
    );
    expect(requests).toEqual([url]);
    expect(JSON.parse(body)).toEqual({
      "EXP-TEST1": {
        orderedSku: "BR-17",
        listedGrams: 340,
        proposeLink: false,
      },
      "EXP-TEST2": {
        orderedSku: "BR-18",
        listedGrams: null,
        proposeLink: false,
      },
    });
  },
  150000,
);

it
  .runIf(subscription)
  .each([
    { when: "in few turns" },
    { when: "with a number, whose items are refused", refused: true, id: true },
    { when: "without a number, whose items are refused", refused: true },
  ])(
  "sends the calls that save one order $when",
  async ({ refused = false, id = false }) => {
    const origin = "https://store.example";
    const items = ["Birch mug", "Spruce bowl"];
    let itemized = false;
    let numbered = false;
    let linked = false;
    const load = async () =>
      purchaseRepairContextMcpResult.parse({
        targetKind: "purchase",
        mode: "repair",
        initialUrl: orderUrl,
        hasConnectedBrowser: true,
        allowedOrigins: [origin],
        vendorAccount: null,
        product: null,
        purchase: {
          shortcode: "PUR-TEST1",
          vendorName: "Synthetic Ceramics",
          vendorShortcode: null,
          vendorAccountShortcode: null,
          vendorWebsite: origin,
          orderId: numbered || id ? "TEST-495" : null,
          orderUrl: numbered ? orderUrl : null,
          locatorDetailUrl: orderUrl,
          purchaseDate: "2026-01-02",
          statedTotal: 30,
          currency: "USD",
          notes: null,
          gaps: [
            ...(itemized ? [] : ["missing_items"]),
            ...(numbered
              ? []
              : [id ? "missing_order_url" : "missing_order_id"]),
          ],
          expenses: itemized
            ? items.map((title, i) => ({
                shortcode: "EXP-TEST" + (i + 1),
                title,
                amount: 15,
                quantity: 1,
                kind: "principal",
                productExpected: true,
                productShortcode: linked ? "PRD-TEST" + (i + 1) : null,
                productName: linked ? title : null,
                productHasImage: linked,
              }))
            : [],
          products: [],
          linkedTransactions: [],
          emails: [],
          shipments: [],
          shopOrders: [],
          catalogCandidates: [],
        },
        initialPage: {
          evidenceRef: "a".repeat(64),
          observation: {
            url: orderUrl,
            finalUrl: orderUrl,
            origin,
            title: "Order TEST-495",
            kind: "order",
            headings: ["Order TEST-495"],
            text: "Synthetic Ceramics\nOrder TEST-495\nOrder date January 2, 2026\nBirch mug, quantity 1, $15.00\nSpruce bowl, quantity 1, $15.00\nSubtotal $30.00\nTotal $30.00\nPaid with card ending 0000: $30.00",
            tables: [],
            identifiers: {},
            links: [],
            images: [],
            challenge: { detected: false },
            truncated: false,
            observedAt: "2026-01-03T00:00:00Z",
          },
        },
      });
    const saved = {
      status: "applied",
      receiptRef: "synthetic",
      replayed: false,
      undone: false,
    };
    const ran: string[] = [];
    const invoke = async (_tool: string, args: Record<string, unknown>) => {
      const action = String(args.action);
      ran.push(action);
      if (action === "itemize_purchase") {
        const { order } = itemizePurchaseRequest.parse(args.input);
        checkAnswers(order.answers, "The claim");
        itemized = !refused;
      }
      if (action === "save_order_page") numbered = true;
      if (action === "link_products") linked = true;
      const structuredContent =
        action === "repair_products"
          ? {
              items: items.map((name, i) => ({
                name,
                candidates: [{ shortcode: "PRD-TEST" + (i + 1), name }],
              })),
            }
          : action === "link_products"
            ? {
                purchaseShortcode: "PUR-TEST1",
                lines: items.map((_, i) => ({
                  ...saved,
                  expenseShortcode: "EXP-TEST" + (i + 1),
                  productShortcode: "PRD-TEST" + (i + 1),
                  created: false,
                })),
              }
            : refused && action === "itemize_purchase"
              ? { status: "refused", reason: "unclear_evidence", detail: "" }
              : saved;
      return { content: [], structuredContent };
    };
    await investigateFixture(
      "save one order",
      [],
      "Repair this purchase.",
      load,
      undefined,
      {
        saveBrowserRepairProposal: async ({ proposalId }) => ({
          proposalId,
          status: "findings_only",
        }),
      },
      null,
      {
        codeMode: false,
        install: (registry) =>
          registry.install(
            cubbyMcpExtension(
              purchaseAgentToolCatalog("purchase_repair"),
              invoke,
              async () => "fixture",
              "RUN-TEST1",
            ),
          ),
      },
    );
    // Nothing here has a tracking number, so there is nothing to compare.
    expect(ran).toEqual([
      "itemize_purchase",
      ...(refused && !id ? [] : ["save_order_page"]),
      ...(refused ? [] : ["repair_products", "link_products"]),
    ]);
  },
  300000,
);

/** The server's own check of a claim against a receipt mail. */
function receiptRefusal(text: string, order: unknown) {
  try {
    checkStoredPage(
      fromPartial({
        title: "Your receipt from Synthetic Reading",
        kind: "order",
        finalUrl: "https://mail.example/receipt",
        headings: [],
        text,
        tables: [],
        links: [],
        challenge: { detected: false },
        truncated: false,
        observedAt: "2026-01-02T12:00:00.000Z",
      }),
      itemizePurchaseRequest.shape.order.parse(order),
      [],
    );
    return null;
  } catch (error) {
    if (!(error instanceof ItemizationRefused)) throw error;
    const { reason, field, detail } = error;
    return { status: "refused", reason, field, detail };
  }
}

it
  .runIf(subscription)
  .each([
    { when: "and ends there" },
    { when: "and the items are refused", refused: true },
    { when: "whose subtotal is from before a discount", early: true },
    { when: "refused, then meets a bot check", refused: true, isBlocked: true },
    { when: "refused, then finds its order", refused: true, hasOrder: true },
  ])(
  "repairs an order from its receipt $when",
  async ({
    when,
    refused = false,
    early = false,
    isBlocked = false,
    hasOrder = false,
  }) => {
    const origin = "https://store.example";
    const title = hasOrder ? "Fern Reader" : "Fern Reader Annual plan";
    const total = early ? 29.5 : 24;
    const receipt = [
      `Receipt\nOrder ID TEST-812\nJanuary 2, 2026\n${title}\n${hasOrder ? "Quantity 1" : "Renews January 2, 2027"}\n$24.00`,
      ...(early
        ? ["Subtotal $39.00\nLaunch discount -$15.00\nShipping $5.50"]
        : []),
      `Total $${total.toFixed(2)}\nPaid with card ending 0000: $${total.toFixed(2)}`,
    ].join("\n");
    const claims: unknown[] = [];
    let itemized = false;
    const load = async () =>
      purchaseRepairContextMcpResult.parse({
        targetKind: "purchase",
        mode: "repair",
        orderEvidence: "online_account",
        initialUrl: null,
        hasConnectedBrowser: true,
        allowedOrigins: [origin],
        vendorAccount: null,
        product: null,
        purchase: {
          shortcode: "PUR-TEST2",
          vendorName: "Synthetic Reading",
          vendorShortcode: null,
          vendorAccountShortcode: null,
          vendorWebsite: `${origin}/store`,
          orderId: "TEST-812",
          orderUrl: null,
          locatorDetailUrl: null,
          purchaseDate: "2026-01-02",
          statedTotal: total,
          currency: "USD",
          notes: null,
          gaps: [...(itemized ? [] : ["missing_items"]), "missing_order_url"],
          expenses: itemized
            ? [
                {
                  shortcode: "EXP-TEST8",
                  title,
                  amount: 24,
                  quantity: null,
                  kind: "principal",
                  productExpected: true,
                  productShortcode: null,
                  productName: null,
                  productHasImage: false,
                },
              ]
            : [],
          products: [],
          linkedTransactions: [],
          emails: [
            {
              shortcode: "EML-TEST8",
              subject: "Your receipt from Synthetic Reading",
              receiptAvailable: true,
            },
          ],
          shipments: [],
          shopOrders: [],
          catalogCandidates: [],
        },
      });
    const link = (
      label: string,
      path: string,
      kind: SitePage["links"][number]["kind"] = "other",
    ) => ({ label, href: origin + path, kind });
    const help = link("Shopping Help", "/help");
    // A real store front is long. A short one never sends Pi looking around.
    const shelves = Array.from(
      { length: 34 },
      (_, i) => `Reader shelf ${i + 1}`,
    );
    const pages: SitePage[] = [
      {
        url: `${origin}/store`,
        isBlocked,
        title: "Synthetic Reading Store",
        kind: "product",
        text: [
          "Synthetic Reading Store. The best way to buy the readers you love.",
          "Need shopping help? Ask a specialist, or see order status and returns in Shopping Help.",
          ...shelves.map(
            (shelf) =>
              `${shelf}. New this season, with free delivery, easy returns and monthly payments. Learn more about finishes, sizes, covers and plans for every reader.`,
          ),
        ].join("\n"),
        links: [
          link("Readers", "/readers", "product"),
          link("Covers", "/covers", "product"),
          ...(hasOrder
            ? [link("Your last order", "/orders/812", "order")]
            : []),
          help,
          ...shelves.map((shelf, i) =>
            link(shelf, `/shelf/${i + 1}`, "product"),
          ),
        ],
      },
      {
        url: `${origin}/orders/812`,
        title: "Order TEST-812",
        kind: "order",
        text: receipt.replace("Receipt", "Order TEST-812"),
        links: [],
      },
      {
        url: `${origin}/help`,
        title: "Shopping Help",
        kind: "page",
        text: "Shopping Help. Choose a topic: Viewing and changing orders, Shipping and delivery, Returns and refunds.",
        links: [
          link("Viewing and changing orders", "/help/orders"),
          link("Shipping and delivery", "/help/shipping"),
          link("Returns and refunds", "/help/returns"),
        ],
      },
      ...["orders", "shipping", "returns"].map((topic) => ({
        url: `${origin}/help/${topic}`,
        title: `Help with ${topic}`,
        kind: "page" as const,
        text: `Help with ${topic}. The Order Listing page shows your recent orders. Plans are billed on their renewal date.`,
        links: [help],
      })),
    ];
    const saved = {
      status: "applied",
      purchaseShortcode: "PUR-TEST2",
      receiptRef: "synthetic",
      replayed: false,
      undone: false,
    };
    const ran: string[] = [];
    const invoke = async (_tool: string, args: Record<string, unknown>) => {
      const action = String(args.action);
      ran.push(action);
      let unread: ReturnType<typeof receiptRefusal> = null;
      if (action === "itemize_purchase") {
        const { order } = z.object({ order: z.json() }).parse(args.input);
        if (early) unread = receiptRefusal(receipt, order);
        claims.push({ order, unread });
        itemized = !refused && !unread;
      }
      const structuredContent =
        action === "repair_receipt"
          ? {
              emailShortcode: "EML-TEST8",
              subject: "Your receipt from Synthetic Reading",
              text: receipt,
            }
          : action === "repair_products"
            ? {
                items: [
                  {
                    name: title,
                    candidates: ["Fern Reader", "Fern Reader Plus"].map(
                      (name, i) => ({ shortcode: `PRD-TEST${i + 8}`, name }),
                    ),
                  },
                ],
              }
            : action === "link_products"
              ? {
                  purchaseShortcode: "PUR-TEST2",
                  lines: [
                    {
                      expenseShortcode: "EXP-TEST8",
                      status: "refused",
                      reason: "needs_member",
                      detail: "Cubby has asked the member.",
                    },
                  ],
                }
              : refused && action === "itemize_purchase"
                ? {
                    status: "refused",
                    reason: "unclear_evidence",
                    field: "lines.0.quantity",
                    detail: "Nothing changed.",
                  }
                : (unread ?? saved);
      return { content: [], structuredContent };
    };
    let findings: string[] = [];
    const { requests } = await investigateFixture(
      `receipt ${when}`,
      [],
      "Repair this purchase.",
      load,
      undefined,
      {
        saveBrowserRepairProposal: async ({ proposalId, proposal }) => {
          findings = proposal.findings.map(
            ({ severity, title, detail }) => `${severity}: ${title}. ${detail}`,
          );
          console.log(JSON.stringify({ summary: proposal.summary, findings }));
          return { proposalId, status: "findings_only" };
        },
      },
      null,
      {
        codeMode: false,
        pages,
        install: (registry) => {
          registry.install(receiptEndExtension);
          registry.install(
            cubbyMcpExtension(
              purchaseAgentToolCatalog("purchase_repair"),
              invoke,
              async () => "fixture",
              "RUN-TEST1",
            ),
          );
        },
      },
    );
    console.log(JSON.stringify({ ran, requests, claims }));
    expect({
      claimed: ran.includes("itemize_purchase"),
      // One initial claim, and exactly one correction for the early subtotal.
      claims: claims.length,
      corrected: early && itemized,
      // A receipt that fills the purchase ends the Run.
      // Help pages lead to no order, so Pi has nothing to do there either.
      needlessPages: requests.filter(
        (url) => itemized || url.includes("/help"),
      ),
      // A plan's billing history stands in for its order page.
      savedPage: ran.includes("save_order_page"),
      reportsMissingPage:
        hasOrder ||
        /order (page|link|url|detail)|billing history/iu.test(
          findings.join("\n"),
        ),
      reportsRefusal: /quantity/iu.test(findings.join("\n")),
      reportsBotCheck: /captcha|bot check/iu.test(findings.join("\n")),
    }).toEqual({
      claimed: true,
      claims: early ? 2 : 1,
      corrected: early,
      needlessPages: [],
      savedPage: hasOrder,
      reportsMissingPage: refused,
      reportsRefusal: refused,
      reportsBotCheck: isBlocked,
    });
  },
  300000,
);

const cellLayout = (text: string) =>
  text.replace(/(?<=\S) (?=\(?-?\$\d)/gu, "\n").replaceAll("\n", "\r\n\r\n");

it.runIf(subscription)(
  "second reader extracts early-subtotal and normal receipts",
  async () => {
    if (process.env.CI) throw new Error("Local subscription only");
    const runs = Number(process.env.CUBBY_SECOND_READER_RUNS ?? 1);
    if (!Number.isSafeInteger(runs) || runs < 1)
      throw new Error(
        "CUBBY_SECOND_READER_RUNS must be a positive safe integer",
      );
    const fixedModel = process.env.CUBBY_SECOND_READER_MODEL
      ? supportedChatModelSchema.parse(process.env.CUBBY_SECOND_READER_MODEL)
      : null;
    const contradicts = (
      order: typeof BROWSER_ORDER_EXTRACTION_FEATURE.schema._output,
    ) =>
      conservationRefusal(order) === "sum_mismatch" &&
      !includedDiscount(order) &&
      !order.refunds.length &&
      !order.warnings.length &&
      order.tender !== "split_or_stored_value";
    const earlyText = (id: string, extra = "") =>
      `Order details\nOrder # ${id}\nOrder placed February 3, 2026\nPine mug $31.40\nOak tray $20.00\n${extra}Subtotal $66.00\nItem discount -$14.60\nShipping $9.99\nTaxes $0.00\nTotal $61.39 USD\nPayment method\nVisa ending in 4242 $61.39`;
    const receipts = [
      {
        name: "early-row",
        text: earlyText("SYN-801"),
        subtotal: null,
        discounts: [] as number[],
        total: 61.39,
      },
      {
        name: "early-free",
        text: earlyText("SYN-802", "Elm coaster $0.00\nWillow tag $0.00\n"),
        subtotal: null,
        discounts: [] as number[],
        total: 61.39,
      },
      {
        name: "early-cell",
        text: cellLayout(earlyText("SYN-803")),
        subtotal: null,
        discounts: [] as number[],
        total: 61.39,
      },
      {
        name: "real-discount",
        text: "Order details\nOrder # SYN-804\nOrder placed February 3, 2026\nPine mug $36.00\nOak tray $30.00\nSubtotal $66.00\nPromo discount -$14.60\nShipping $9.99\nTaxes $0.00\nTotal $61.39 USD\nPayment method\nVisa ending in 4242 $61.39",
        subtotal: 66,
        discounts: [-14.6],
        total: 61.39,
      },
      {
        name: "several-discounts",
        text: "Order details\nOrder # SYN-805\nOrder placed February 3, 2026\nBirch bowl $40.00\nMaple spoon $28.00\nSubtotal $68.00\nSpring sale -$10.00\nMember coupon -$4.50\nShipping $6.50\nTaxes $0.00\nTotal $60.00 USD\nPayment method\nVisa ending in 4242 $60.00",
        subtotal: 68,
        discounts: [-10, -4.5],
        total: 60,
      },
      {
        name: "no-discount",
        text: "Order details\nOrder # SYN-806\nOrder placed February 3, 2026\nSpruce cup $24.00\nAlder plate $18.50\nSubtotal $42.50\nShipping $5.50\nTax $3.40\nTotal $51.40 USD\nPayment method\nVisa ending in 4242 $51.40",
        subtotal: 42.5,
        discounts: [] as number[],
        total: 51.4,
      },
    ];
    const failures: unknown[] = [];
    for (const receipt of receipts) {
      const request = BROWSER_ORDER_EXTRACTION_FEATURE.request({
        pageUrl: `https://mail.example/receipt/${receipt.name}`,
        title: "Your receipt from Synthetic Goods",
        compactText: receipt.text,
        tables: "",
        readOn: "2026-02-04",
        mail: true,
      });
      const prompt = [
        ...request.systemPrompts,
        "Return the extracted order directly as JSON matching the output schema. Do not call any tools.",
        String(request.messages[0]?.content ?? ""),
      ].join("\n\n");
      for (let run = 1; run <= runs; run++) {
        const readWith = (model: string) =>
          runSubscriptionStructured({
            synthetic: true,
            model,
            effort: BROWSER_ORDER_EXTRACTION_FEATURE.effort,
            schema: BROWSER_ORDER_EXTRACTION_FEATURE.schema,
            prompt,
          });
        const first = await readWith(
          fixedModel ?? BROWSER_ORDER_EXTRACTION_FEATURE.model,
        );
        const reread = !fixedModel && contradicts(first.value);
        const { value: order, model } = reread
          ? await readWith(ORDER_REREAD_FEATURE.model)
          : first;
        const discounts = order.charges
          .filter((c) => c.kind === "discount")
          .map((c) => c.amount)
          .toSorted((a, b) => a - b);
        const conservation = conservationRefusal(order);
        const ok =
          conservation === null &&
          order.subtotal === receipt.subtotal &&
          order.total === receipt.total &&
          JSON.stringify(discounts) === JSON.stringify(receipt.discounts);
        const row = {
          receipt: receipt.name,
          run,
          model,
          reread,
          subtotal: order.subtotal,
          discounts,
          charges: order.charges.map((c) => `${c.kind}:${c.amount}`),
          lines: order.lines.map((l) => `${l.title}:${l.amount}`),
          total: order.total,
          conservation,
          warnings: order.warnings,
          ok,
        };
        console.log(JSON.stringify(row));
        if (!ok) failures.push(row);
      }
    }
    expect(failures).toEqual([]);
  },
  600_000,
);

// Its fixtures are invented mails, some with a wrong claim. For the others the
// reader must also give the claim's amounts, and no payment by a gift card.
it.runIf(subscription)(
  "second reader answers the questions about a linked receipt",
  async () => {
    if (process.env.CI) throw new Error("Local subscription only");
    const cases = [
      ...WRONG_READINGS.map((mail) => ({ ...mail, isRight: false })),
      ...RIGHT_READINGS.map((mail) => ({ ...mail, isRight: true })),
    ];
    // A few at a time, as each starts a local process.
    const ask = limitAsync(
      async ({ name, basis, text, order, isRight }: (typeof cases)[number]) => {
        const request = BROWSER_ORDER_EXTRACTION_FEATURE.request({
          pageUrl: "https://mail.example/receipt",
          title: "Your order",
          compactText: text,
          tables: "",
          readOn: "2026-02-04",
          mail: true,
        });
        const { value } = await runSubscriptionStructured({
          synthetic: true,
          model: BROWSER_ORDER_EXTRACTION_FEATURE.model,
          effort: BROWSER_ORDER_EXTRACTION_FEATURE.effort,
          schema: linkedReceiptSchema,
          prompt: [
            ...request.systemPrompts,
            "Return the extracted order directly as JSON matching the output schema. Do not call any tools.",
            String(request.messages[0]?.content ?? ""),
          ].join("\n\n"),
        });
        const isAllYes = Object.values(value.answers).every(
          (answer) => answer === "yes",
        );
        const amounts = (of: { amount: number | null }[] = []) =>
          of.map(({ amount }) => amount).filter((amount) => amount !== null);
        // As the booking checks it: a deduction named a gift card also counts.
        const isCardOnly =
          !paidOtherwise(value) &&
          lacksOnlyPaidAmount({
            ...value,
            total: 20,
            tender: "single_payment",
            payments: [],
            tenderNotes: [],
          });
        const isSameMoney =
          isCardOnly &&
          isEqual(amounts(value.lines), amounts(order.lines)) &&
          isEqual(amounts(value.charges), amounts(order.charges));
        const ok = isRight ? isAllYes && isSameMoney : !isAllYes || !isCardOnly;
        const row = { name, basis, isRight, ok };
        const { lines, charges, tender, payments, answers } = value;
        const read = { ...answers, lines, charges, tender, payments };
        console.log(JSON.stringify({ ...row, isSameMoney, read }));
        return row;
      },
      4,
    );
    // One failed process must not hide the other answers.
    const asked = await Promise.allSettled(cases.map(ask));
    // A total can pass for the price of one good: counted, not refused.
    const isKnownMiss = (name: string) =>
      /one good and (?:prints )?a total$/u.test(name);
    expect(
      asked.filter(
        (one) =>
          one.status === "rejected" ||
          !(one.value.ok || isKnownMiss(one.value.name)),
      ),
    ).toEqual([]);
  },
  600_000,
);

// Invented item lists. What counts is what the check with its prices lets pass.
it.runIf(subscription)(
  "model pairs the items of two readings by name",
  async () => {
    if (process.env.CI) throw new Error("Local subscription only");
    const cases = [
      ...SAME_ITEMS.map((pair) => ({ pair, isSame: true })),
      ...OTHER_ITEMS.map((pair) => ({ pair, isSame: false })),
    ].flatMap((one) => [one, one, one]);
    const ask = limitAsync(async ({ pair, isSame }: (typeof cases)[number]) => {
      const [name, listA, listB] = pair;
      const request = ITEM_PAIRS_FEATURE.request(
        listA.map(([title]) => title),
        listB.map(([title]) => title),
      );
      const { value } = await runSubscriptionStructured({
        synthetic: true,
        model: ITEM_PAIRS_FEATURE.model,
        effort: ITEM_PAIRS_FEATURE.effort,
        schema: ITEM_PAIRS_FEATURE.schema,
        prompt: [
          ...request.systemPrompts,
          "Return the pairs directly as JSON matching the output schema. Do not call any tools.",
          String(request.messages[0]?.content ?? ""),
        ].join("\n\n"),
      });
      const passes = await pairsHold(listA, listB, value.pairs);
      const row = { name, isSame, passes };
      console.log(JSON.stringify({ ...row, pairs: value.pairs }));
      return row;
    }, 4);
    // One failed process must not hide the other answers.
    const asked = await Promise.allSettled(cases.map(ask));
    expect(asked.filter(({ status }) => status === "rejected")).toEqual([]);
    const rows = asked.flatMap((one) =>
      one.status === "fulfilled" ? [one.value] : [],
    );
    // A version of the same product at the same price is counted, not refused.
    expect(
      rows.filter(
        ({ name, isSame, passes }) =>
          !isSame && passes && name !== "another version",
      ),
    ).toEqual([]);
    expect(
      rows.filter(({ isSame, passes }) => isSame && !passes).length,
    ).toBeLessThan(SAME_ITEMS.length);
  },
  600_000,
);
