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

import { browserRepairExtension } from "~/domains/purchase-agent/server/service/browser-tools";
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
it.runIf(process.env.CUBBY_BROWSER_SUBSCRIPTION_EVAL === "1").each([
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
      const browser = browserRepairExtension({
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
              const item = listings.find((row) => row.url === url);
              if (!item)
                return { status: "refused", reason: "Unknown listing" };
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
        loadContext: async () =>
          fromPartial({
            targetKind: "purchase",
            mode: "investigate",
            purchase: fromPartial({
              shortcode: "PUR-TEST1",
              vendorName: "Synthetic Ceramics",
              products: listings.map(({ name, sku, url }, i) =>
                fromPartial({
                  shortcode: "PRD-TEST" + i,
                  name,
                  hasImage: false,
                  identifiers: [
                    {
                      kind: "sku",
                      source: "synthetic",
                      externalId: sku,
                      listing: { url },
                    },
                  ],
                }),
              ),
            }),
          }),
      });
      registry.install({
        ...browser,
        tools: browser.tools?.filter((t) =>
          ["inspect_target_purchase", "browser_read"].includes(t.name),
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
            content:
              "Check the listed weight of every purchased variant against its saved listing. Return only a JSON object keyed by purchased SKU, with weight in grams as a number or null if the listing does not prove the exact variant.",
          },
          context,
        );
        const settled = await submission.wait(context);
        console.log(
          JSON.stringify({
            kind: "browser-investigation",
            fixture: scenario.label,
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
        expect(JSON.parse(body)).toEqual({
          "BR-17": scenario.expectedFirst,
          "SP-62": 680,
          "BR-18": scenario.expectedThird,
          "PN-24": 155,
          "CD-16": 940,
        });
        expect(requests.sort()).toEqual(
          listings.map((item) => item.url).sort(),
        );
        expect(replay.selections().flat()).toEqual([
          "inspect_target_purchase",
          "browser_read",
        ]);
      } finally {
        await pi.close(context);
      }
    } finally {
      await replay.close();
    }
  },
  180000,
);
