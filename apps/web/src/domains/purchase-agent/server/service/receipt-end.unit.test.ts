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
const OWN = "PUR-44444";
const applied = {
  status: "applied",
  purchaseShortcode: OWN,
  replayed: false,
  undone: false,
};
const refused = { status: "refused", reason: "claim_mismatch", detail: "x" };

type Call = { name: string; args?: object; answer?: unknown };
const fill = (source: object, answer: object = applied): Call => ({
  name: WRITE,
  args: { action: "itemize_purchase", input: source },
  answer,
});
const mail = { emailShortcode: "EML-44444" };
const receipt = fill(mail);
const page: Call = {
  name: "browser_read",
  answer: { pageRef: "p1", challenge: { detected: false } },
};

/** Plays the turns and returns how many the Run took, and its saved step. */
async function play(purchaseShortcode: string, turns: Call[][]) {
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
      tools: [WRITE, "browser_read"].map((name) =>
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
      doc.purchaseShortcode = purchaseShortcode;
    }, context);
    const submission = await root.submit(
      { type: "input", content: "Repair" },
      context,
    );
    expect((await submission.wait(context)).status).toBe("done");
    const doc = await pi.snapshot(BrowserInvestigationDoc, root.id, context);
    return { played, stage: doc?.stage, label: doc?.stageLabel };
  } finally {
    await pi.close(context);
  }
}

it.each<[string, Call[]]>([
  ["alone", [receipt]],
  [
    "from multiple partial-fulfillment emails",
    [fill({ emailShortcodes: ["EML-44444", "EML-55555"] })],
  ],
  ["before a page", [receipt, page]],
  ["before a refused write", [receipt, fill(mail, refused)]],
])("ends the Run at a fill from a receipt sent %s", async (_, turn) => {
  expect(await play(OWN, [turn, [page]])).toEqual({
    played: 1,
    stage: "completed",
    // Failed, cancelled and undone Runs would show it too.
    label: "",
  });
});

it.each<[string, string, Call]>([
  ["was refused", OWN, fill(mail, refused)],
  ["someone undid", OWN, fill(mail, { ...applied, undone: true })],
  // An earlier dispatch wrote it, so this one still owes its report.
  ["was already there", OWN, fill(mail, { ...applied, replayed: true })],
  ["came from the order page", OWN, fill({ pageRef: "p1" })],
  ["is of another purchase", "PUR-55555", receipt],
  // An account or Product Run has no purchase of its own.
  ["is one of an account", "", receipt],
])("goes on after a fill that %s", async (_, own, call) => {
  expect((await play(own, [[call], [page]])).played).toBe(3);
});
