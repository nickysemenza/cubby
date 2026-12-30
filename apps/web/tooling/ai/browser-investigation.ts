import type {
  BrowserCommandLink,
  BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import {
  purchaseRepairContextMcpResult,
  type repairContextSelection,
} from "@cubby/schemas/purchase-agent-services";
import { creditFundingFor } from "@cubby/schemas/values/ai/funding";
import {
  supportedChatModelSchema,
  STANDARD_MODEL,
} from "@cubby/schemas/values/ai/models";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type {
  AssistantMessageEventStream,
  UserMessage,
} from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  AssistantEntry,
  createRegistry,
  Harness,
  type TaskId,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  checkReplayScope,
  startSubscriptionReplay,
} from "tooling/e2e/subscription-replay";

import {
  BrowserCommandSignal,
  browserRepairExtension,
  initialInspectionHook,
} from "~/domains/purchase-agent/server/service/browser-tools";
import { createContextRecorder } from "~/domains/purchase-agent/server/service/context-breakdown";
import {
  cubbyAgentModel,
  cubbyAgentProviders,
} from "~/domains/purchase-agent/server/service/cubby-ai-provider";
import type { RunServices } from "~/domains/purchase-agent/server/service/environment";
import { workflowForRun } from "~/domains/purchase-agent/server/service/import-run-workflows";

export const preload = process.env.CUBBY_BROWSER_PREFETCH !== "0";
export const orderUrl = "https://store.example/orders/TEST-495";
type Listings = readonly {
  name: string;
  sku: string;
  url: string;
  observed: string;
  weight: string;
}[];
export async function runInvestigation(
  label: string,
  listings: Listings,
  prompt: string,
  order?: {
    refund: "posted" | "pending";
    status: "posted" | "pending";
    basis: "estimate" | "stated_event";
    split?: "forward" | "reversed" | "manifest" | "conflict";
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
      expenses:
        order?.split === "conflict"
          ? [
              {
                shortcode: "EXP-TEST3",
                title: "Pine cup",
                amount: 6,
                quantity: 1,
                kind: "principal",
                productShortcode: "PRD-TEST3",
                productName: "Pine cup",
                productExpected: true,
                productHasImage: true,
              },
            ]
          : [],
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
      gaps:
        order?.split === "conflict"
          ? ["shipment_item_integrity"]
          : order
            ? ["shipment_contents"]
            : [],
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
            ...(key === "A" &&
              order.split === "conflict" && { itemConflict: true }),
            items:
              key === "A"
                ? order.split === "conflict"
                  ? [
                      {
                        productShortcode: "PRD-TEST3",
                        expenseShortcode: "EXP-TEST3",
                        quantity: 2,
                      },
                    ]
                  : []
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
  return investigateFixture(
    label,
    listings,
    prompt,
    async () => snapshot,
    order?.split
      ? "Order TEST-495 includes BR-17, SP-62, BR-18, PN-24 and CD-16. Parcel TESTTRACKB contains BR-18. " +
          (order.split === "manifest"
            ? "Packing slip for TESTTRACKA: PN-24 only. Remaining items await dispatch."
            : "Tracking TESTTRACKA. No packing slip available.")
      : undefined,
  );
}

export type SitePage = Pick<
  BrowserCommandObservation,
  "url" | "title" | "kind" | "text"
> & {
  links: Pick<BrowserCommandLink, "label" | "href" | "kind">[];
  /** The store shows a bot check instead. */
  isBlocked?: boolean;
};

/** Following a store's links takes more turns than reading known pages. */
const turnLimit = (pages: number) => (pages > 1 ? 16 : 9);

function fixturePages(
  page?: string | { url: string; text: string },
  others: SitePage[] = [],
): SitePage[] {
  if (!page) return others;
  const known = typeof page === "string";
  return [
    {
      url: known ? orderUrl : page.url,
      title: known ? "Order TEST-495" : "Order details",
      kind: "order",
      text: known ? page : page.text,
      links: [],
    },
    ...others,
  ];
}

const FIXTURE_OBSERVED_AT = "2026-02-04T00:00:00.000Z";

function fixtureObservation(
  url: string,
  fields: Partial<BrowserCommandObservation>,
) {
  return fromPartial<BrowserCommandObservation>({
    url,
    finalUrl: url,
    origin: new URL(url).origin,
    observedAt: FIXTURE_OBSERVED_AT,
    headings: [],
    links: [],
    images: [],
    tables: [],
    identifiers: {},
    challenge: { detected: false },
    truncated: false,
    ...fields,
  });
}

function fixturePage(pages: SitePage[], url: string) {
  const found = pages.find((page) => page.url === url);
  if (!found) return;
  const { links, ...page } = found;
  return fixtureObservation(url, {
    ...page,
    headings: links.length ? [page.title] : [],
    links: links.map((link, i) => ({ ...link, ref: "l" + (i + 1) })),
  });
}

export async function investigateFixture(
  label:
    | string
    | {
        captureCase: string;
        archive?: Pick<
          RunServices,
          "enqueueBrowserCommand" | "readBrowserCommand"
        > & { generation: string; count: number };
      },
  listings: Listings,
  prompt: UserMessage["content"],
  load: (
    selection: typeof repairContextSelection._input,
  ) => Promise<typeof purchaseRepairContextMcpResult._output>,
  orderPage?: string | { url: string; text: string },
  repair?: Pick<RunServices, "saveBrowserRepairProposal">,
  /** Null when a write may be followed by another read. */
  expectedReads: number | null = 1,
  mcp?: {
    codeMode: boolean;
    /** Pages with links to follow. Any other URL is refused. */
    pages?: SitePage[];
    install: (registry: ReturnType<typeof createRegistry>) => void;
  },
) {
  if (process.env.CI || process.env.CUBBY_BROWSER_SUBSCRIPTION_EVAL !== "1")
    throw new Error("Local subscription only");
  const privateReplay = typeof label !== "string";
  const archive = privateReplay ? label.archive : undefined;
  const generation = archive?.generation ?? "fixture";
  if (
    privateReplay &&
    (repair || mcp || orderPage || listings.length || !preload)
  )
    throw new Error("Capture replay requires an isolated read-only seed");
  const selectedModel = supportedChatModelSchema.parse(
    process.env.CUBBY_BROWSER_REPLAY_MODEL ?? STANDARD_MODEL,
  );
  const agentModel = cubbyAgentModel(selectedModel);
  const pages = fixturePages(orderPage, mcp?.pages);
  const scope = {
    ...(privateReplay
      ? { captureCase: label.captureCase }
      : { synthetic: true as const }),
    model: selectedModel,
    maxTurns: privateReplay
      ? 1 + (archive?.count ?? 0)
      : turnLimit(pages.length),
  };
  const route = agentModel.provider;
  const credit = route !== "openai";
  const creditFunding = credit ? creditFundingFor(route) : undefined;
  if (credit && !creditFunding)
    throw new Error(`Replay requires an included credit route for ${route}`);
  if (credit && process.env.CUBBY_BROWSER_REPLAY_CREDIT !== "1")
    throw new Error(
      "Replay requires the selected provider’s included credit route",
    );
  checkReplayScope(scope);
  const replay = credit ? undefined : await startSubscriptionReplay(scope);
  const gatewayTurns: { status: number; funding: string }[] = [];
  // Measure the tool calls Pi receives after provider policy, never raw payloads.
  async function measure(stream: AssistantMessageEventStream) {
    const result = await stream.result();
    const { input, output, cacheRead, cacheWrite } = result.usage;
    return {
      stopReason: result.stopReason,
      usage: { input, output, cacheRead, cacheWrite },
      tools: result.content.flatMap((part) =>
        part.type === "toolCall" ? [part.name] : [],
      ),
    };
  }
  const pending: ReturnType<typeof measure>[] = [];
  function track(stream: AssistantMessageEventStream) {
    pending.push(measure(stream));
    return stream;
  }
  try {
    const models = createModels();
    const requests: string[] = [];
    const commands: string[] = [];
    for (const provider of cubbyAgentProviders({
      policy: {
        mode: "pinned",
        funding: credit ? creditFunding : "subscription",
      },
      beforeRequest: async ({ metered }) => {
        if (metered) throw new Error("Browser replay forbids paid inference");
      },
      gateway: () => {
        throw new Error("No production gateway in this replay");
      },
      recorder: createContextRecorder(),
      severalCalls: () => true,
      testModel: {
        fetch: async (request) => {
          const path = new URL(request.url).pathname;
          if (!replay) {
            const [
              { CF_ACCOUNT_ID, testAiGatewayEnvironment },
              { localSecret },
              { default: gateway, isEvaluationFundingRefused },
            ] = await Promise.all([
              import("~/server/ai/gateway-metadata"),
              import("tooling/local-providers/local-secret"),
              import("./live-gateway"),
            ]);
            const token = localSecret(["AI_GATEWAY_API_KEY"]);
            if (!token) throw new Error("Missing local gateway credential");
            // Reserve synchronously after imports so concurrent calls share the limit.
            if (gatewayTurns.length >= scope.maxTurns || !creditFunding)
              throw new Error(
                "Replay requires the selected provider’s included credit route",
              );
            const turn = { status: 0, funding: creditFunding };
            gatewayTurns.push(turn);
            const response = await gateway.fetch(request, {
              ACCOUNT_ID: CF_ACCOUNT_ID,
              GATEWAY_TOKEN: token,
              GATEWAY_ENVIRONMENT: testAiGatewayEnvironment(process.env.CI),
              CREDIT_ONLY_ROUTE: route,
            });
            if (await isEvaluationFundingRefused(response)) {
              gatewayTurns.splice(gatewayTurns.indexOf(turn), 1);
              throw new Error(
                "Replay requires the selected provider’s included credit route",
              );
            }
            turn.status = response.status;
            return response;
          }
          if (
            path !== "/openai/responses" ||
            request.headers.get("x-cubby-inference-funding") !==
              "subscription" ||
            request.headers.has("cf-aig-byok-alias")
          )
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
      models.setProvider(
        !credit
          ? provider
          : {
              ...provider,
              stream: (...args) => track(provider.stream(...args)),
              streamSimple: (...args) => track(provider.streamSimple(...args)),
            },
      );
    const registry = createRegistry();
    mcp?.install(registry);
    const reads: Array<typeof repairContextSelection._input> = [];
    const snapshotRead = async (
      selection: typeof repairContextSelection._input = {},
    ) => {
      reads.push(selection);
      return load(selection);
    };
    const browser = browserRepairExtension({
      initialInspection: preload
        ? initialInspectionHook({
            root: (ctx) => pi.root(ctx),
            generation: () => generation,
            read: () => snapshotRead(),
          })
        : undefined,
      services: () =>
        fromPartial({
          ...repair,
          readBrowserCommand: archive?.readBrowserCommand,
          enqueueBrowserCommand: async (
            input: Parameters<RunServices["enqueueBrowserCommand"]>[0],
          ) => {
            const { url, kind, commandId } = input;
            requests.push(url);
            commands.push(kind);
            if (archive) {
              const queued = await archive.enqueueBrowserCommand(input);
              if (queued.status === "queued") {
                // Reproduce an early wake after the local database confirms
                // the receipt and signal, before Pi parks the tool.
                await pi.commit(
                  (tx) =>
                    tx.signal(
                      Number(input.piTaskId) as TaskId,
                      BrowserCommandSignal,
                      queued.commandId,
                      { commandId: queued.commandId, status: "completed" },
                    ),
                  context,
                );
              }
              return queued;
            }
            const page = fixturePage(pages, url);
            if (pages.some((one) => one.url === url && one.isBlocked))
              return {
                status: "already_failed",
                commandId,
                url,
                errorCode: "captcha",
                errorMessage: "Store shows a CAPTCHA.",
              };
            if (page)
              return {
                status: "already_completed",
                commandId,
                observation: page,
              };
            const item = listings.find((row) => row.url === url);
            if (!item) return { status: "refused", reason: "Unknown listing" };
            return {
              status: "already_completed",
              commandId,
              observation: fixtureObservation(url, {
                title: item.name,
                kind: "product",
                text: `Selected SKU ${item.observed}. Net weight ${item.weight} g.`,
                identifiers: { sku: item.observed },
              }),
            };
          },
        }),
      generationFor: async () => generation,
      loadContext: (_api, _context, selection) => snapshotRead(selection),
    });
    registry.install({
      ...browser,
      tools: browser.tools?.filter(
        (t) =>
          ((!privateReplay || Boolean(archive)) &&
            ["browser_follow", "browser_read"].includes(t.name)) ||
          (!privateReplay && t.name === "inspect_target_purchase") ||
          Boolean(repair && t.name === "propose_purchase_repair"),
      ),
    });
    const pi = await Harness.open(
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
          model: agentModel,
          instructions:
            workflowForRun("purchase_repair", "RUN-TEST1", {
              readCode: mcp?.codeMode ?? false,
            }).instructions +
            (repair
              ? ""
              : "\nThis investigation is read-only. Finish with the requested report in place of a proposal. No writes or member questions."),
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
      const piTurns = await Promise.all(pending);
      const selections =
        replay?.selections() ?? piTurns.map((turn) => turn.tools);
      console.log(
        JSON.stringify({
          kind: "browser-investigation",
          fixture: privateReplay ? "private capture" : label,
          codeModeAvailable: mcp?.codeMode ?? false,
          requestedModel: selectedModel,
          agentModel: agentModel.modelId,
          reads: reads.length,
          selectionsByPage: reads,
          preload,
          ...(replay
            ? {
                completed: replay.completed(),
                refusals: replay.refusals(),
                subscriptionTurns: replay.measurements,
              }
            : { gatewayTurns, piTurns }),
          selections,
          requestedPages: requests.length,
          commands,
          uniquePages: new Set(requests).size,
          ms: Date.now() - start,
          status: settled.status,
        }),
      );
      if (settled.status !== "done" || settled.type !== "input")
        throw new Error("Investigation did not finish");
      if (expectedReads !== null && reads.length !== expectedReads)
        throw new Error(
          `Expected ${expectedReads} context reads, got ${reads.length}`,
        );
      if (repair)
        return {
          body: "",
          requests,
          commands,
          selections: selections.flat(),
        };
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
      return {
        body,
        requests,
        commands,
        selections: selections.flat(),
      };
    } finally {
      await pi.close(context);
    }
  } finally {
    await replay?.close();
  }
}
