import { purchaseRepairContextMcpResult } from "@cubby/schemas/purchase-agent-services";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  AssistantEntry,
  createRegistry,
  Harness,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { fromPartial } from "@total-typescript/shoehorn";
import { startSubscriptionReplay } from "tooling/e2e/subscription-replay";
import { expect, it } from "vite-plus/test";

import {
  browserRepairExtension,
  initialInspectionHook,
} from "~/domains/purchase-agent/server/service/browser-tools";
import { createContextRecorder } from "~/domains/purchase-agent/server/service/context-breakdown";
import {
  cubbyAgentModel,
  cubbyAgentProviders,
} from "~/domains/purchase-agent/server/service/cubby-ai-provider";
import { workflowForRun } from "~/domains/purchase-agent/server/service/import-run-workflows";

// Fixed fictional sources only. An actual model chooses the tools. No page,
// record, provider credential or household input comes from the environment.
const fixtures = [
  ["Birch mug", "BR-17", "BR-17", "340"],
  ["Spruce bowl", "SP-62", "SP-62", "680"],
  ["Birch mug", "BR-18", "BR-82", "510"],
  ["Pine cup", "PN-24", "PN-24", "155"],
  ["Cedar jug", "CD-16", "CD-16", "940"],
] as const;
const preload = process.env.CUBBY_BROWSER_PREFETCH !== "0";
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
      "Check the listed weight of every purchased variant against its saved listing. Return only a JSON object keyed by purchased SKU, with weight in grams as a number or null if the listing does not prove the exact variant.",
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
      "Based on saved evidence, what is the net posted amount visible on this order, including credits? Has the shipment actually arrived? Return only JSON with postedNet (number, zero if no visible postings) and delivered (boolean, true only for confirmed arrival).",
      scenario,
    );
    expect(JSON.parse(body)).toEqual(scenario.expected);
    expect(requests).toEqual([]);
    expect(selections).toEqual(preload ? [] : ["inspect_target_purchase"]);
  },
  180000,
);

const orderUrl = "https://store.example/orders/TEST-495";
it.runIf(subscription).each(["forward", "reversed", "manifest"] as const)(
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
      "Reconcile this order using the saved records and the latest order detail page. Compute posted net including credits. For each shipment give delivered (confirmed only) and the SKUs recorded in that parcel, or null when unknown. Verify each purchased SKU's listed weight in grams, null for a variant mismatch. Return JSON only: {postedNet, shipments: {<shipment shortcode>: {delivered, skus}}, grams: {<SKU>: <number or null>}}.",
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
      "browser_read",
    ]);
  },
  180000,
);

async function runInvestigation(
  label: string,
  listings: readonly {
    name: string;
    sku: string;
    url: string;
    observed: string;
    weight: string;
  }[],
  prompt: string,
  order?: {
    refund: "posted" | "pending";
    status: "posted" | "pending";
    basis: "estimate" | "stated_event";
    split?: "forward" | "reversed" | "manifest";
  },
) {
  const transaction = {
    date: "2026-01-02",
    accountName: "Fixture Card",
    merchant: "Synthetic Ceramics",
  };
  const snapshot = purchaseRepairContextMcpResult.parse({
    targetKind: "purchase",
    mode: "investigate",
    initialUrl: null,
    hasConnectedBrowser: true,
    allowedOrigins: ["https://store.example"],
    vendorAccount: null,
    product: null,
    purchase: {
      shortcode: "PUR-TEST1",
      vendorName: "Synthetic Ceramics",
      vendorShortcode: null,
      vendorAccountShortcode: null,
      vendorWebsite: null,
      orderId: "TEST-495",
      orderUrl,
      purchaseDate: "2026-01-02",
      statedTotal: 30,
      currency: "USD",
      notes: null,
      locatorDetailUrl: null,
      expenses: [],
      catalogCandidates: [],
      linkedTransactions: order
        ? [
            {
              ...transaction,
              shortcode: "FTX-TEST1",
              kind: "purchase",
              amount: 30,
              status: order.status,
              postedDate: order.status === "posted" ? "2026-01-03" : null,
            },
            {
              ...transaction,
              shortcode: "FTX-TEST2",
              kind: "refund",
              amount: -4,
              status: order.refund,
              postedDate: order.refund === "posted" ? "2026-01-04" : null,
            },
          ]
        : [],
      emails: order
        ? [{ shortcode: "EML-TEST1", subject: "Your order shipped" }]
        : [],
      shopOrders: order
        ? [{ shortcode: "SHP-TEST1", source: "shop", name: "TEST-495" }]
        : [],
      gaps: order ? ["shipment_contents"] : [],
      shipments: order
        ? (order.split
            ? order.split === "forward"
              ? ["A", "B"]
              : ["B", "A"]
            : ["A"]
          ).map((key) => ({
            shortcode: "SHIP-TEST" + key,
            purpose: "incoming",
            carrier: null,
            trackingNumber: "TESTTRACK" + key,
            otherTrackingNumbers: [],
            items:
              key === "A"
                ? []
                : [
                    {
                      productShortcode: "PRD-TEST2",
                      expenseShortcode: null,
                      quantity: 1,
                    },
                  ],
            events: [
              {
                kind: "delivered",
                basis: key === "A" ? order.basis : "stated_event",
                time: { kind: "date", value: "2026-01-05" },
              },
            ],
          }))
        : [],
      products: listings.map(({ name, sku, url }, i) => ({
        shortcode: "PRD-TEST" + i,
        name,
        brand: null,
        model: null,
        hasImage: false,
        explicitLink: true,
        acquisitionConfirmed: true,
        gaps: null,
        identifiers: [
          {
            kind: "sku",
            source: "synthetic",
            externalId: sku,
            listing: {
              url,
              entityRef: { entityKind: "product", entityId: "PRD-TEST" + i },
              evidenceRef: "fixture-" + i,
            },
          },
        ],
      })),
    },
  });
  if (process.env.CI) throw new Error("Local subscription only");
  const replay = await startSubscriptionReplay({
    synthetic: true,
    maxTurns: 9,
  });
  try {
    const models = createModels();
    const requests: string[] = [];
    for (const provider of cubbyAgentProviders({
      fixedModel: "openai-responses",
      fundingFallback: false,
      gateway: () => {
        throw new Error("No production gateway in this replay");
      },
      recorder: createContextRecorder(),
      testModel: {
        fetch: async (request) => {
          const path = new URL(request.url).pathname;
          if (path !== "/openai/responses")
            throw new Error("Unexpected replay route");
          return fetch(replay.agent.vars.REPLAY_ORIGIN + path, {
            method: "POST",
            headers: {
              authorization: "Bearer " + replay.agent.secrets.REPLAY_TOKEN,
            },
            body: await request.text(),
            signal: request.signal,
            redirect: "error",
          });
        },
      },
    }))
      models.setProvider(provider);
    const registry = createRegistry();
    let reads = 0;
    const snapshotRead = async () => {
      reads++;
      return snapshot;
    };
    let pi: Harness;
    const browser = browserRepairExtension({
      initialInspection: preload
        ? initialInspectionHook({
            root: (ctx) => pi.root(ctx),
            generation: () => "fixture",
            read: snapshotRead,
          })
        : undefined,
      services: () =>
        fromPartial({
          enqueueBrowserCommand: async ({
            url,
            commandId,
          }: {
            url: string;
            commandId: string;
          }) => {
            requests.push(url);
            if (order?.split && url === orderUrl) {
              return {
                status: "already_completed",
                commandId,
                observation: fromPartial({
                  url,
                  finalUrl: url,
                  origin: new URL(url).origin,
                  title: "Order TEST-495",
                  kind: "order",
                  headings: [],
                  links: [],
                  images: [],
                  tables: [],
                  identifiers: {},
                  challenge: { detected: false },
                  truncated: false,
                  text:
                    "Order TEST-495 includes BR-17, SP-62, BR-18, PN-24 and CD-16. Parcel TESTTRACKB contains BR-18. " +
                    (order.split === "manifest"
                      ? "Packing slip for TESTTRACKA: PN-24 only. Remaining items await dispatch."
                      : "Tracking TESTTRACKA. No packing slip available."),
                }),
              };
            }
            const item = listings.find((row) => row.url === url);
            if (!item) return { status: "refused", reason: "Unknown listing" };
            return {
              status: "already_completed",
              commandId,
              observation: fromPartial({
                url,
                finalUrl: url,
                origin: new URL(url).origin,
                title: item.name,
                kind: "product",
                headings: [],
                text: `Selected SKU ${item.observed}. Net weight ${item.weight} g.`,
                links: [],
                images: [],
                tables: [],
                identifiers: { sku: item.observed },
                challenge: { detected: false },
                truncated: false,
              }),
            };
          },
        }),
      generationFor: async () => "fixture",
      loadContext: snapshotRead,
    });
    registry.install({
      ...browser,
      tools: browser.tools?.filter((t) =>
        ["inspect_target_purchase", "browser_read"].includes(t.name),
      ),
    });
    pi = await Harness.open(
      new MemoryStorage(),
      {
        models,
        registry,
        settings: { toolExecution: "sequential", retry: { maxRetries: 0 } },
      },
      context,
    );
    try {
      const root = await pi.root(context);
      await root.configure(
        {
          model: cubbyAgentModel("gpt-6.1-terra", "openai-responses"),
          instructions:
            workflowForRun("purchase_repair", "RUN-TEST1").instructions +
            "\nThis investigation is read-only. Finish with the requested report in place of a proposal. No writes or member questions.",
        },
        context,
      );
      const start = Date.now();
      const submission = await root.submit(
        {
          type: "input",
          content: prompt,
        },
        context,
      );
      const settled = await submission.wait(context);
      console.log(
        JSON.stringify({
          kind: "browser-investigation",
          fixture: label,
          reads,
          preload,
          completed: replay.completed(),
          selections: replay.selections(),
          requestedPages: requests.length,
          uniquePages: new Set(requests).size,
          ms: Date.now() - start,
          status: settled.status,
        }),
      );
      if (settled.status !== "done" || settled.type !== "input")
        throw new Error("Investigation did not finish");
      if (reads !== 1) throw new Error("Expected exactly one context read");
      const answer = await root.commit(
        (tx) => tx.entry(AssistantEntry, settled.answer),
        context,
      );
      const message = answer?.model?.[0];
      if (message?.role !== "assistant")
        throw new Error("Missing assistant response");
      const body = message.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("");
      return { body, requests, selections: replay.selections().flat() };
    } finally {
      await pi.close(context);
    }
  } finally {
    await replay.close();
  }
}
