import { importRunAgentIdentity } from "@cubby/schemas/import-run-agent";
import type { Message } from "@earendil-works/pi-ai";
import { fromPartial } from "@total-typescript/shoehorn";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vite-plus/test";

import type { DispatchInput } from "./environment";
import {
  compactOversizedContextMessages,
  MAX_LIVE_CONTEXT_TEXT_BYTES,
  PurchaseImportRunAgent,
} from "./run-agent";

const assistantCall = (id: string, name: string): Message =>
  fromPartial({
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: {} }],
  });

const textResult = (id: string, name: string, text: string): Message =>
  fromPartial({
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    isError: false,
    content: [{ type: "text", text }],
  });

describe("compactOversizedContextMessages", () => {
  it("returns messages unchanged when tool result text fits under the ceiling", () => {
    const messages: Message[] = [
      fromPartial({ role: "user", content: "Synthetic kickoff" }),
      assistantCall("c1", "browser_read"),
      textResult("c1", "browser_read", "a".repeat(20_000)),
      assistantCall("c2", "browser_read"),
      textResult("c2", "browser_read", "b".repeat(20_000)),
    ];
    const result = compactOversizedContextMessages(messages);
    expect(result.messages).toBe(messages);
    expect(result.compactedResults).toBe(0);
    expect(result.savedChars).toBe(0);
  });

  it("compacts only older already-seen oversized tool results while preserving unseen and recent ones", () => {
    const oldBody = `HEAD-OLD-${"x".repeat(140_000)}-TAIL-OLD`;
    const recentBody = (n: number) => `RECENT-${n}-${"y".repeat(80_000)}`;
    const unseenBody = `UNSEEN-${"z".repeat(120_000)}`;
    const messages: Message[] = [
      fromPartial({ role: "user", content: "Synthetic kickoff" }),
      assistantCall("old-1", "browser_read"),
      textResult("old-1", "browser_read", oldBody),
      assistantCall("old-2", "inspect_target_purchase"),
      textResult("old-2", "inspect_target_purchase", oldBody),
      assistantCall("r1", "browser_read"),
      textResult("r1", "browser_read", recentBody(1)),
      assistantCall("r2", "browser_read"),
      textResult("r2", "browser_read", recentBody(2)),
      assistantCall("r3", "browser_read"),
      textResult("r3", "browser_read", recentBody(3)),
      assistantCall("r4", "browser_read"),
      textResult("r4", "browser_read", recentBody(4)),
      assistantCall("unseen", "browser_read"),
      textResult("unseen", "browser_read", unseenBody),
    ];

    const result = compactOversizedContextMessages(messages, {
      maxTextBytes: MAX_LIVE_CONTEXT_TEXT_BYTES,
    });
    expect(result.compactedResults).toBe(2);
    expect(result.savedChars).toBeGreaterThan(200_000);

    const byId = (id: string) => {
      const msg = result.messages.find(
        (m) => m.role === "toolResult" && m.toolCallId === id,
      );
      if (msg?.role !== "toolResult") throw new Error(`Missing ${id}`);
      const part = msg.content[0];
      if (part?.type !== "text") throw new Error(`Missing text for ${id}`);
      return part.text;
    };

    // Older already-seen results were compacted while preserving head + tail + marker.
    expect(byId("old-1")).toContain("HEAD-OLD-");
    expect(byId("old-1")).toContain("-TAIL-OLD");
    expect(byId("old-1")).toContain("compacted ");
    expect(byId("old-1")).toContain("browser_read");
    expect(byId("old-1").length).toBeLessThan(4_000);
    expect(byId("old-2")).toContain("inspect_target_purchase");
    expect(byId("old-2").length).toBeLessThan(4_000);

    // Recent 4 seen results and unseen latest result stay completely verbatim.
    expect(byId("r1")).toBe(recentBody(1));
    expect(byId("r2")).toBe(recentBody(2));
    expect(byId("r3")).toBe(recentBody(3));
    expect(byId("r4")).toBe(recentBody(4));
    expect(byId("unseen")).toBe(unseenBody);

    // Original durable messages array is never mutated.
    const origOld1 = messages[2];
    expect(
      origOld1?.role === "toolResult" &&
        origOld1.content[0]?.type === "text" &&
        origOld1.content[0].text,
    ).toBe(oldBody);
  });

  it("never splits UTF-16 surrogate pairs at compaction boundaries", () => {
    const prefix =
      "a".repeat(1999) + "😀" + "b".repeat(10_000) + "😀" + "c".repeat(999);
    const messages: Message[] = [
      assistantCall("old", "browser_read"),
      textResult("old", "browser_read", prefix),
      assistantCall("cur", "browser_read"),
      textResult("cur", "browser_read", "x".repeat(50_000)),
    ];
    const result = compactOversizedContextMessages(messages, {
      maxTextBytes: 10_000,
      keepRecentToolResults: 0,
    });
    expect(result.compactedResults).toBe(1);
    const msg = result.messages[1];
    if (msg?.role !== "toolResult" || msg.content[0]?.type !== "text") {
      throw new Error("Expected compacted toolResult");
    }
    const text = msg.content[0].text;
    expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    expect(text).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
  });
});

describe("PurchaseImportRunAgent memory hygiene", () => {
  it("coalesces concurrent snapshot frame builds and clears ephemeral attachment cache on idle", async () => {
    const stub = env.PURCHASE_IMPORT_RUN.getByName(
      importRunAgentIdentity(crypto.randomUUID(), "purchase_repair"),
    );
    await runInDurableObject(stub, async (_instance, state) => {
      const agent = new PurchaseImportRunAgent(state, fromPartial({}));
      const internals = agent as unknown as {
        attachmentImages: {
          hold(image: { data: string; mimeType: string }): unknown;
          size: number;
        };
        buildSnapshotFrame(encoder: TextEncoder): Promise<Uint8Array>;
      };
      internals.attachmentImages.hold({
        data: "A".repeat(1_024),
        mimeType: "image/png",
      });
      expect(internals.attachmentImages.size).toBe(1);
      agent.releaseIdleMemory();
      expect(internals.attachmentImages.size).toBe(0);

      const gate = Promise.withResolvers<{
        status: "idle";
        messages: [];
        settlements: [];
      }>();
      const conversationSpy = vi
        .spyOn(agent, "conversation")
        .mockReturnValue(gate.promise);
      const encoder = new TextEncoder();
      const first = internals.buildSnapshotFrame(encoder);
      const second = internals.buildSnapshotFrame(encoder);
      gate.resolve({ status: "idle", messages: [], settlements: [] });
      const [a, b] = await Promise.all([first, second]);
      expect(conversationSpy).toHaveBeenCalledTimes(1);
      expect(a).toBe(b);
      expect(new TextDecoder().decode(a)).toContain('"status":"idle"');
    });
  });
});

it("rolls back a failed submission admission and leaves the newest submission intact on redelivery", async () => {
  const identity = {
    runId: crypto.randomUUID(),
    purpose: "mail_import",
  } as const;
  const stub = env.PURCHASE_IMPORT_RUN.getByName(
    importRunAgentIdentity(identity.runId, identity.purpose),
  );
  await runInDurableObject(stub, (_instance, state) => {
    const agent = new PurchaseImportRunAgent(state, fromPartial({}));
    const internals = agent as unknown as {
      admitSubmission(input: DispatchInput): void;
    };
    const sql = state.storage.sql;
    const write = (key: string, value: string) =>
      sql.exec(
        "INSERT INTO cubby_state (key, value) VALUES (?, ?)",
        key,
        value,
      );
    const read = (key: string) =>
      sql
        .exec<{ value: string }>(
          "SELECT value FROM cubby_state WHERE key = ?",
          key,
        )
        .toArray()[0]?.value;
    write("first_mail_submission", "first");
    write("initial_mail", "cached");
    const admit = (operationId: string) =>
      internals.admitSubmission({
        identity,
        operationId,
        generation: `generation-${operationId}`,
        signal: {
          type: "purchase-import.start_or_resume",
          attributes: { eventId: `event-${operationId}` },
          body: "{}",
        },
      } satisfies DispatchInput);

    admit("first");
    sql.exec(`CREATE TRIGGER abort_admission BEFORE UPDATE ON cubby_state
      WHEN NEW.key = 'received_events'
      BEGIN SELECT RAISE(ABORT, 'Synthetic admission failure'); END`);
    expect(() => admit("next")).toThrow("Synthetic admission failure");
    expect(read("latest_submission")).toBe("first");
    expect(read("submission-generation:next")).toBeUndefined();
    expect(read("initial_mail")).toBe("cached");
    expect(read("received_events")).toBe('["event-first"]');

    sql.exec("DROP TRIGGER abort_admission");
    admit("next");
    expect(read("latest_submission")).toBe("next");
    expect(read("submission-generation:next")).toBe("generation-next");
    expect(read("initial_mail")).toBe("");
    expect(read("received_events")).toBe('["event-first","event-next"]');

    admit("first");
    expect(read("latest_submission")).toBe("next");
    expect(read("submission-generation:first")).toBe("generation-first");
    expect(read("received_events")).toBe('["event-first","event-next"]');
  });
});
