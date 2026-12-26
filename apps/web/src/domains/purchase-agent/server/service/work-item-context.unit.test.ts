import type { Message } from "@earendil-works/pi-ai";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import {
  AttachmentImages,
  attachmentImagePlaceholder,
  currentPhotoWorkItemMessages,
  currentWorkItemMessages,
  handedOffWork,
  handoffWork,
  hydrateAttachmentImages,
  MAIL_YIELD_CONTINUATION,
  rememberPersistentInputs,
  withPersistentInputs,
  workItemHandoff,
} from "./work-item-context";

const MIB = 1024 * 1024;

const call = (id: string, name: string): Message =>
  fromPartial({
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: {} }],
  });

const attachment = (id: string, data: string): Message =>
  fromPartial({
    role: "toolResult",
    toolCallId: id,
    toolName: "mcp__cubby__purchase_import_read",
    isError: false,
    content: [
      { type: "text", text: `{"attachmentId":"synthetic-${id}"}` },
      { type: "image", data, mimeType: "image/png" },
    ],
  });

const images = (messages: readonly Message[]) =>
  messages.flatMap((message) =>
    message.role === "toolResult"
      ? message.content.flatMap((part) =>
          part.type === "image" ? [part.data.slice(0, 1)] : [],
        )
      : [],
  );

describe("currentWorkItemMessages attachment media", () => {
  it("resends only the newest attachment images within one work item", () => {
    const messages: Message[] = [
      fromPartial({ role: "user", content: "Synthetic kickoff" }),
      call("claim", "claim_next_import_work"),
      fromPartial({
        role: "toolResult",
        toolCallId: "claim",
        toolName: "claim_next_import_work",
        isError: false,
        content: [{ type: "text", text: '{"kind":"email"}' }],
      }),
      call("a", "mcp__cubby__purchase_import_read"),
      attachment("a", "A".repeat(16)),
      call("b", "mcp__cubby__purchase_import_read"),
      attachment("b", "B".repeat(16)),
      call("c", "mcp__cubby__purchase_import_read"),
      attachment("c", "C".repeat(16)),
    ];
    const projected = currentWorkItemMessages(messages);
    expect(images(projected)).toEqual(["B", "C"]);
    const omitted = projected.find(
      (message) => message.role === "toolResult" && message.toolCallId === "a",
    );
    expect(omitted?.role === "toolResult" && omitted.content[1]).toMatchObject({
      type: "text",
      text: expect.stringContaining("Image omitted"),
    });
    // The stored transcript itself is never rewritten.
    expect(images(messages)).toEqual(["A", "B", "C"]);
  });

  it("keeps the newest image even past the media budget, and nothing older", () => {
    const messages: Message[] = [
      call("a", "mcp__cubby__purchase_import_read"),
      attachment("a", "A".repeat(4 * MIB)),
      call("b", "mcp__cubby__purchase_import_read"),
      attachment("b", "B".repeat(7 * MIB)),
    ];
    expect(images(currentWorkItemMessages(messages))).toEqual(["B"]);
  });

  it("returns the same messages when no image is omitted", () => {
    const messages: Message[] = [
      call("a", "mcp__cubby__purchase_import_read"),
      attachment("a", "A".repeat(16)),
    ];
    expect(currentWorkItemMessages(messages)).toBe(messages);
  });

  it("keeps every image in tool results after the last assistant message, trimming only older turns", () => {
    const multiAttachment: Message = fromPartial({
      role: "toolResult",
      toolCallId: "newest",
      toolName: "codemode",
      isError: false,
      content: [
        { type: "image", data: "X".repeat(4 * MIB), mimeType: "image/png" },
        { type: "image", data: "Y".repeat(4 * MIB), mimeType: "image/png" },
        { type: "image", data: "Z".repeat(4 * MIB), mimeType: "image/png" },
      ],
    });
    const messages: Message[] = [
      call("old", "mcp__cubby__purchase_import_read"),
      attachment("old", "O".repeat(16)),
      call("newest", "codemode"),
      multiAttachment,
    ];
    expect(images(currentWorkItemMessages(messages))).toEqual(["X", "Y", "Z"]);
  });
});

const claimed = {
  kind: "email",
  email: {
    mailboxId: "synthetic-mailbox",
    messageId: "synthetic-next",
    subject: "Synthetic order shipped",
  },
  read: { content: { bodyText: "Synthetic body\nline two" } },
  importTool: "import_extracted_order",
};

describe("work-item handoffs", () => {
  it("carries the full claim once and leaves a compact stand-in", () => {
    const handoff = workItemHandoff(claimed);
    expect(handoff).toBeDefined();
    expect(handoffWork(handoff!)).toEqual(claimed);
    expect(handedOffWork(claimed)).toEqual({
      kind: "email",
      handoff: true,
      email: {
        mailboxId: "synthetic-mailbox",
        messageId: "synthetic-next",
        subject: "Synthetic order shipped",
      },
    });
    for (const none of [{ kind: "none" }, { kind: "retry" }, undefined])
      expect(workItemHandoff(none)).toBeUndefined();
    expect(handoffWork("Synthetic member text")).toBeUndefined();
  });

  it("restores the Run's own inputs ahead of a handoff, never stale nudges", () => {
    const kickoff: Message = fromPartial({
      role: "user",
      content: "Synthetic kickoff",
      timestamp: 1,
    });
    const member: Message = fromPartial({
      role: "user",
      content: "Synthetic member steer",
      timestamp: 2,
    });
    const nudge: Message = fromPartial({
      role: "user",
      content: `${MAIL_YIELD_CONTINUATION} Current Email: {}`,
      timestamp: 3,
    });
    const stored = rememberPersistentInputs(
      [],
      [kickoff, call("claim", "claim_next_import_work"), member, nudge],
    );
    expect(stored.map((input) => input.content)).toEqual([
      "Synthetic kickoff",
      "Synthetic member steer",
    ]);
    expect(rememberPersistentInputs(stored, [kickoff, member])).toBe(stored);

    const system: Message = fromPartial({ role: "system", content: "rules" });
    const handoff: Message = fromPartial({
      role: "user",
      content: workItemHandoff(claimed),
      timestamp: 4,
    });
    const reset = [system, handoff, call("read", "mcp__cubby__run_read")];
    const restored = withPersistentInputs(reset, stored);
    expect(
      restored.map((message) =>
        message.role === "user" ? message.content : message.role,
      ),
    ).toEqual([
      "system",
      "Synthetic kickoff",
      "Synthetic member steer",
      workItemHandoff(claimed),
      "assistant",
    ]);
    // A context that never handed off already holds its own inputs.
    const plain = [kickoff, call("claim", "claim_next_import_work")];
    expect(withPersistentInputs(plain, stored)).toBe(plain);
  });

  it("keeps the kickoff and the newest inputs within the bound", () => {
    const many = Array.from({ length: 40 }, (_, index) =>
      fromPartial<Message>({
        role: "user",
        content: `Synthetic input ${index}`,
        timestamp: index,
      }),
    );
    const stored = rememberPersistentInputs([], many);
    expect(stored).toHaveLength(24);
    expect(stored[0]?.content).toBe("Synthetic input 0");
    expect(stored.at(-1)?.content).toBe("Synthetic input 39");
  });
});

describe("ephemeral attachment images", () => {
  it("keeps base64 out of the durable result and hydrates it per request", () => {
    const held = new AttachmentImages(2, 64);
    const first = held.hold({ data: "A".repeat(16), mimeType: "image/png" });
    const second = held.hold({ data: "B".repeat(16), mimeType: "image/png" });
    const third = held.hold({ data: "C".repeat(16), mimeType: "image/jpeg" });
    expect(held.size).toBe(2);
    for (const placeholder of [first, second, third])
      expect(placeholder.text).not.toContain("AAAA");
    const placeholderResult = (id: string, part: typeof first): Message =>
      fromPartial({
        role: "toolResult",
        toolCallId: id,
        toolName: "mcp__cubby__purchase_import_read",
        isError: false,
        content: [{ type: "text", text: `{"attachmentId":"${id}"}` }, part],
      });
    const durable: Message[] = [
      call("a", "mcp__cubby__purchase_import_read"),
      placeholderResult("a", first),
      call("b", "mcp__cubby__purchase_import_read"),
      placeholderResult("b", second),
      call("c", "mcp__cubby__purchase_import_read"),
      placeholderResult("c", third),
    ];
    const hydrated = hydrateAttachmentImages(durable, held);
    expect(images(hydrated)).toEqual(["B", "C"]);
    const evicted = hydrated[1];
    expect(evicted?.role === "toolResult" && evicted.content[1]).toMatchObject({
      type: "text",
      text: expect.stringContaining("Image omitted"),
    });
    // The durable messages are never rewritten.
    expect(images(durable)).toEqual([]);
    // The request projection still trims older seen images as before.
    expect(images(currentWorkItemMessages(hydrated))).toEqual(["B", "C"]);
    held.retain(hydrated.slice(-2));
    expect(images(hydrateAttachmentImages(durable, held))).toEqual(["C"]);
    held.retain([]);
    expect(held.size).toBe(0);
    const plain = [call("x", "claim_next_import_work")];
    expect(hydrateAttachmentImages(plain, held)).toBe(plain);
    expect(attachmentImagePlaceholder("k", "image/png").text).toMatch(
      /^\[cubby:attachment-image:k\]/u,
    );
  });

  it("keeps staged photo IDs without directing repair to cycle through evicted batches", () => {
    const held = new AttachmentImages();
    const messages: Message[] = [];
    const read = (...batch: string[]) => {
      const callId = batch.join("");
      const name = "mcp__cubby__run_read";
      const ids = batch.map((letter) => "IMG-" + letter.repeat(5));
      const metadata = JSON.stringify({
        stagedPhotos: ids.map((attachmentId) => ({ attachmentId })),
      });
      messages.push(
        call(callId, name),
        fromPartial({
          role: "toolResult",
          toolName: name,
          toolCallId: callId,
          isError: false,
          content: [
            { type: "text", text: metadata },
            ...batch.map((data) => held.hold({ data, mimeType: "image/webp" })),
          ],
        }),
      );
      const request = currentWorkItemMessages(
        hydrateAttachmentImages(messages, held),
      );
      held.retain(request);
      expect(JSON.stringify(request)).not.toContain(
        "Read that attachment again",
      );
      return request;
    };
    expect(images(read("A", "B", "C", "D"))).toEqual(["A", "B", "C", "D"]);
    const next = read("E");
    expect(images(next)).toEqual(["A", "B", "C", "D", "E"]);
    for (const id of "ABCDE")
      expect(JSON.stringify(next)).toContain("IMG-" + id.repeat(5));
    read("A", "B");
    expect(images(read("C", "D", "E")).slice(-5)).toEqual([
      "A",
      "B",
      "C",
      "D",
      "E",
    ]);

    // After eviction only the newest three photos may still need a first look.
    const cold = hydrateAttachmentImages(messages, new AttachmentImages());
    expect(
      JSON.stringify(cold).match(/Read that attachment again/gu),
    ).toHaveLength(3);
  });

  it("evicts by size but always keeps the newest image", () => {
    const held = new AttachmentImages(4, 10);
    const old = held.hold({ data: "O".repeat(8), mimeType: "image/png" });
    held.hold({ data: "N".repeat(20), mimeType: "image/png" });
    expect(held.size).toBe(1);
    const key = /attachment-image:([\w-]+)/u.exec(old.text)?.[1];
    expect(held.get(key!)).toBeUndefined();
  });
});

describe("currentPhotoWorkItemMessages", () => {
  const kickoff: Message = fromPartial({
    role: "user",
    timestamp: 1,
    content: "Synthetic photo kickoff",
  });
  const exchange = (id: string, name: string, value: unknown): Message[] => [
    call(id, name),
    fromPartial({
      role: "toolResult",
      toolCallId: id,
      toolName: name,
      isError: false,
      content: [{ type: "text", text: JSON.stringify(value) }],
    }),
  ];
  const claim = (id: string) =>
    exchange(id, "claim_next_import_work", { kind: "photo_inventory" });
  const page = (id: string, image: string) =>
    exchange(id, "mcp__cubby__run_read", {
      remaining: true,
      images: [{ id: image }],
      boundaryGroup: null,
    });
  const publish = (id: string, key: string) =>
    exchange(id, "mcp__cubby__run", { savedGroupKeys: [key] });
  const callIds = (messages: readonly Message[]) =>
    messages.flatMap((message) =>
      message.role === "toolResult" ? [message.toolCallId] : [],
    );

  it("advances past a claim when identical requests replay their stored answer", () => {
    // Each model turn is stored by its request, as `runAgentTurn` stores it.
    const answers = new Map<string, Message[]>();
    const script = [
      claim("claim-1"),
      page("page-1", "synthetic-a"),
      publish("publish-1", "a"),
      claim("claim-2"),
      page("page-2", "synthetic-b"),
      publish("publish-2", "b"),
    ];
    const transcript: Message[] = [kickoff];
    for (let turn = 0; turn < script.length; turn += 1) {
      const request = JSON.stringify(currentPhotoWorkItemMessages(transcript));
      const answer = answers.get(request) ?? script[answers.size]!;
      answers.set(request, answer);
      transcript.push(...answer);
    }
    expect(answers.size).toBe(script.length);
    expect(callIds(transcript).at(-1)).toBe("publish-2");
  });

  it("sends one copy of an exchange an earlier replay loop repeated", () => {
    const first = currentPhotoWorkItemMessages([kickoff]);
    const looped = Array.from({ length: 200 }, () => claim("claim-1")).flat();
    const projected = currentPhotoWorkItemMessages([kickoff, ...looped]);
    expect(projected).toEqual([...first, ...claim("claim-1")]);
  });

  it("drops a published page and keeps the lookups after it", () => {
    const projected = currentPhotoWorkItemMessages([
      kickoff,
      ...claim("claim-1"),
      ...page("page-1", "synthetic-a"),
      ...publish("publish-1", "a"),
      ...exchange("lookup", "mcp__cubby__playbook", { kind: "synthetic" }),
    ]);
    expect(callIds(projected)).toEqual(["lookup"]);
  });

  it("keeps the latest lookup when lookups before a page exceed the budget", () => {
    const large = (id: string) =>
      exchange(id, "mcp__cubby__playbook", { text: id.repeat(20_000) });
    const projected = currentPhotoWorkItemMessages([
      kickoff,
      ...large("one"),
      ...large("two"),
    ]);
    expect(callIds(projected)).toEqual(["two"]);
  });
});
