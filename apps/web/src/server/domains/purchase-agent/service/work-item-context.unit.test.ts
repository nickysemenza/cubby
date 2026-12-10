import type { Message } from "@earendil-works/pi-ai";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vitest";

import { currentWorkItemMessages } from "./work-item-context";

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
      text: expect.stringContaining("Read that attachment again"),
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
});
