import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { expect, it, vi } from "vite-plus/test";

import { browserRepairExtension } from "./browser-tools";

const context = BACKGROUND_CONTEXT;
const applied = { status: "applied", replayed: false, undone: false };
const refused = { status: "refused", reason: "readings_disagree", detail: "x" };
const page = { pageRef: "p1", challenge: { detected: false } };

type Call = [name: string, action?: string];
const write = (action: string): Call => ["mcp__cubby__run", action];
const read = (action: string): Call => ["mcp__cubby__run_read", action];

/** Plays one model turn holding `calls` and returns what ran and was answered. */
async function playTurn(calls: Call[], answers: Record<string, unknown>) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const log: string[] = [];
  registry.install(
    defineExtension({
      name: "fixture",
      hooks: browserRepairExtension({
        services: vi.fn(),
        generationFor: vi.fn(),
        loadContext: vi.fn(),
      }).hooks,
      tools: [
        "mcp__cubby__run",
        "mcp__cubby__run_read",
        "browser_read",
        "ask_member",
        "propose_purchase_repair",
      ].map((name) =>
        defineTool({
          name,
          description: name,
          parameters: { type: "object", additionalProperties: true },
          replay: "safe",
          execute: async (args: { action?: string }) => {
            const key = args.action ?? name;
            log.push(`${key} starts`);
            await Promise.resolve();
            log.push(`${key} ends`);
            const answer = answers[key];
            if (answer instanceof Error) throw answer;
            return {
              output: [
                {
                  type: "text" as const,
                  text:
                    typeof answer === "string"
                      ? answer
                      : JSON.stringify(answer ?? {}),
                },
              ],
              ...(name === "propose_purchase_repair" && {
                control: { terminate: true as const },
              }),
            };
          },
        }),
      ),
    }),
  );
  let results: string[] = [];
  faux.setResponses([
    () =>
      fauxAssistantMessage(
        calls.map(([name, action]) =>
          fauxToolCall(name, action ? { action } : {}),
        ),
        { stopReason: "toolUse" },
      ),
    (request) => {
      results = request.messages.flatMap((message) =>
        message.role === "toolResult"
          ? message.content.flatMap((part) =>
              part.type === "text" ? [part.text] : [],
            )
          : [],
      );
      return fauxAssistantMessage("Finished");
    },
  ]);
  const pi = await Harness.open(
    new MemoryStorage(),
    { models, registry, settings: { toolExecution: "sequential" } },
    context,
  );
  try {
    const root = await pi.root(context);
    await root.configure(
      { model: { provider: faux.provider.id, modelId: faux.getModel().id } },
      context,
    );
    const submission = await root.submit(
      { type: "input", content: "Repair" },
      context,
    );
    expect((await submission.wait(context)).status).toBe("done");
    return { log, results };
  } finally {
    await pi.close(context);
  }
}

const ran = (...names: string[]) =>
  names.flatMap((name) => [`${name} starts`, `${name} ends`]);

it("finishes each call of a turn before it starts the next", async () => {
  const { log } = await playTurn(
    [
      write("itemize_purchase"),
      write("save_order_page"),
      read("repair_products"),
    ],
    { itemize_purchase: applied, save_order_page: applied },
  );
  expect(log).toEqual(
    ran("itemize_purchase", "save_order_page", "repair_products"),
  );
});

it.each<[string, Call, unknown]>([
  ["a refused write", write("itemize_purchase"), refused],
  [
    "a write someone undid since",
    write("itemize_purchase"),
    { ...applied, undone: true },
  ],
  [
    "a write with an unknown outcome",
    write("itemize_purchase"),
    new Error("The answer was lost."),
  ],
  ["a write with an unreadable answer", write("itemize_purchase"), "{"],
  [
    "a link that was not saved",
    write("link_products"),
    { lines: [applied, { status: "refused", reason: "needs_choice" }] },
  ],
  [
    "a page that did not load",
    ["browser_read"],
    { ok: false, errorCode: "expired" },
  ],
  [
    "a page behind a sign-in",
    ["browser_read"],
    { ...page, challenge: { detected: true } },
  ],
  [
    "a group of pages cut short",
    ["browser_read"],
    { pages: [page], stoppedAt: 1, remaining: 2 },
  ],
])("runs nothing after %s", async (_, first, answer) => {
  const { log, results } = await playTurn(
    [first, write("save_order_page"), read("repair_shop")],
    { [first[1] ?? first[0]]: answer, save_order_page: applied },
  );
  expect(log).toEqual(ran(first[1] ?? first[0]));
  expect(results).toHaveLength(3);
  expect(results[1]).toContain("Not run");
  expect(results[2]).toContain("Not run");
});

it("goes on after a link that was already there", async () => {
  const { log } = await playTurn(
    [write("link_products"), read("repair_shop")],
    {
      link_products: {
        lines: [applied, { status: "refused", reason: "already_linked" }],
      },
    },
  );
  expect(log).toEqual(ran("link_products", "repair_shop"));
});

it.each(["propose_purchase_repair", "ask_member"])(
  "refuses %s beside calls it has not seen the results of",
  async (name) => {
    const { log, results } = await playTurn(
      [write("save_order_page"), [name]],
      { save_order_page: applied },
    );
    expect(log).toEqual(ran("save_order_page"));
    expect(results[1]).toContain("alone");
  },
);

it("ends the Run on a report sent alone", async () => {
  const { log, results } = await playTurn([["propose_purchase_repair"]], {});
  expect(log).toEqual(ran("propose_purchase_repair"));
  expect(results).toEqual([]);
});
