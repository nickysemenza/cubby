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

import {
  BrowserInvestigationDoc,
  browserRepairExtension,
} from "./browser-tools";
import { receiptEndExtension } from "./receipt-end";

const context = BACKGROUND_CONTEXT;
const WRITE = "mcp__cubby__run";
const applied = { status: "applied", replayed: false, undone: false };
const refused = { status: "refused", reason: "not_printed", detail: "x" };

type Call = { name: string; args?: object; answer?: unknown };
const fill = (source: object, answer: object = applied): Call => ({
  name: WRITE,
  args: { action: "itemize_purchase", input: source },
  answer,
});
const mail = { emailShortcode: "EML-44444" };
const receipt = fill(mail);
const page = (answer: object): Call => ({ name: "browser_read", answer });
const shown = page({ pageRef: "p1", challenge: { detected: false } });
const signIn = page({ ok: false, errorCode: "login_required" });
const botCheck = page({ pageRef: "p1", challenge: { detected: true } });

/** Plays the turns and returns how many the Run took, and its saved step. */
async function play(orderPageKnown: boolean | undefined, turns: Call[][]) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const answers = turns.flat().map((call) => call.answer ?? {});
  registry.install(receiptEndExtension);
  registry.install(
    defineExtension({
      name: "fixture",
      hooks: browserRepairExtension({
        services: vi.fn(),
        generationFor: vi.fn(),
        loadContext: vi.fn(),
      }).hooks,
      tools: [WRITE, "browser_read", "ask_member"].map((name) =>
        defineTool({
          name,
          description: name,
          parameters: { type: "object", additionalProperties: true },
          replay: "safe",
          execute: async () => ({
            output: [{ type: "text", text: JSON.stringify(answers.shift()) }],
          }),
        }),
      ),
    }),
  );
  let played = 0;
  faux.setResponses([
    ...turns.map((calls) => () => {
      played += 1;
      return fauxAssistantMessage(
        calls.map(({ name, args }) => fauxToolCall(name, { ...args })),
        { stopReason: "toolUse" },
      );
    }),
    () => {
      played += 1;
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
    await root.commit(async (tx) => {
      const doc = await tx.doc(BrowserInvestigationDoc, root.id);
      if (orderPageKnown !== undefined) doc.orderPageKnown = orderPageKnown;
    }, context);
    const submission = await root.submit(
      { type: "input", content: "Repair" },
      context,
    );
    expect((await submission.wait(context)).status).toBe("done");
    const doc = await pi.snapshot(BrowserInvestigationDoc, root.id, context);
    return { played, stage: doc?.stage };
  } finally {
    await pi.close(context);
  }
}

const ask: Call = { name: "ask_member" };

it.each<[string, boolean, Call[][], number]>([
  ["at the fill without an order page", false, [[receipt], [shown]], 1],
  ["whatever else the turn held", false, [[receipt, shown], [shown]], 1],
  ["at a sign-in on the known page", true, [[receipt], [signIn], [ask]], 2],
  ["at a bot check on the known page", true, [[receipt], [botCheck], [ask]], 2],
  [
    "at a bot check in a group of pages",
    true,
    [
      [receipt],
      [page({ pages: [{ ok: false, errorCode: "captcha" }], stoppedAt: 1 })],
      [ask],
    ],
    2,
  ],
  ["at the fill after a sign-in", true, [[signIn], [receipt], [ask]], 2],
])("ends the Run %s", async (_, known, turns, played) => {
  expect(await play(known, turns)).toEqual({ played, stage: "completed" });
});

it.each<[string, boolean | undefined, Call[][]]>([
  ["a refused fill", false, [[fill(mail, refused)], [shown]]],
  ["a fill someone undid", false, [[fill(mail, { ...applied, undone: true })]]],
  ["a fill from the order page", false, [[fill({ pageRef: "p1" })], [shown]]],
  ["a known page that opened", true, [[receipt], [shown], [shown]]],
  ["a sign-in the member solved", true, [[signIn], [ask], [shown], [receipt]]],
  ["a sign-in before any receipt", false, [[signIn], [ask]]],
  ["a receipt for one purchase of an account", undefined, [[receipt], [shown]]],
])("goes on after %s", async (_, known, turns) => {
  expect((await play(known, turns)).played).toBe(turns.length + 1);
});
