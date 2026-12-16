import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  defineTool,
  GenerationTask,
  Harness,
  hook,
  ResetEntry,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { describe, expect, it } from "vite-plus/test";

import {
  rememberPersistentInputs,
  withPersistentInputs,
  workItemHandoff,
  type PersistentInput,
} from "./work-item-context";

const context = BACKGROUND_CONTEXT;

/**
 * The contract the Mail coordinator relies on, against pi-durable itself: a
 * tool result's `control.handoff` moves the context head, the configured
 * instructions survive it, and `beforeRequest` sees only the new context.
 */
describe("pi work-item handoff", () => {
  it("starts the next request at the handoff with the instructions and Run inputs", async () => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const next = {
      kind: "email",
      email: { mailboxId: "synthetic-mailbox", messageId: "synthetic-next" },
      read: { content: { bodyText: "Synthetic next Email body" } },
    };
    const seen: (readonly Message[])[] = [];
    let stored: readonly PersistentInput[] = [];
    const registry = createRegistry();
    registry.install(
      defineExtension({
        name: "synthetic.handoff",
        tools: [
          defineTool({
            name: "advance",
            description: "Synthetic: settle this Email and claim the next.",
            parameters: { type: "object", properties: {} },
            execute: async () => ({
              output: [{ type: "text", text: '{"kind":"commit_result"}' }],
              control: { handoff: workItemHandoff(next)! },
            }),
          }),
        ],
        hooks: [
          hook(GenerationTask, {
            beforeRequest: (request) => {
              seen.push(request.messages);
              stored = rememberPersistentInputs(stored, request.messages);
              return {
                messages: withPersistentInputs(request.messages, stored),
              };
            },
          }),
        ],
      }),
    );
    const requests: Message[][] = [];
    faux.setResponses([
      (request) => {
        requests.push([...request.messages]);
        return fauxAssistantMessage(fauxToolCall("advance", {}), {
          stopReason: "toolUse",
        });
      },
      (request) => {
        requests.push([...request.messages]);
        return fauxAssistantMessage("Synthetic batch done");
      },
    ]);
    const pi = await Harness.open(
      new MemoryStorage(),
      { models, registry },
      context,
    );
    const root = await pi.root(context);
    await root.configure(
      {
        model: { provider: faux.provider.id, modelId: faux.getModel().id },
        instructions: "Synthetic coordinator instructions",
      },
      context,
    );
    const submission = await root.submit(
      { type: "input", content: "Synthetic kickoff" },
      context,
    );
    expect((await submission.wait(context)).status).toBe("done");

    expect(requests).toHaveLength(2);
    const [, after = []] = requests;
    const texts = after.map((message) =>
      message.role === "user" && typeof message.content === "string"
        ? message.content
        : message.role === "system"
          ? JSON.stringify(message)
          : message.role,
    );
    // The configured instructions survive the reset as its leading system
    // message.
    expect(texts[0]).toContain("Synthetic coordinator instructions");
    // The previous Email's tool call and result are gone; the Run's kickoff
    // is restored ahead of the handoff that carries the next Email.
    expect(texts.slice(1)).toEqual([
      "Synthetic kickoff",
      workItemHandoff(next),
    ]);
    // pi itself handed beforeRequest only the new context.
    expect(
      seen[1]?.some(
        (message) =>
          message.role === "user" && message.content === "Synthetic kickoff",
      ),
    ).toBe(false);
    const { items } = await root.entries({}, 100, undefined, context);
    expect(items.filter((entry) => ResetEntry.is(entry))).toHaveLength(1);
    await pi.close(context);
  });
});
