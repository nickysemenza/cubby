import type { AgentConversationMessage } from "@cubby/schemas/agent-conversation";
import { render } from "@testing-library/react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { RecordPill } from "~/ui/domain/record-pill";

import { AgentTranscript } from "./agent-transcript";

const start = Date.UTC(2026, 0, 1);
const messages = Array.from(
  { length: 32 },
  (_, i): AgentConversationMessage => {
    const createdAt = new Date(start + i * 1000).toISOString();
    return {
      id: String(i),
      role: "assistant",
      purpose: "coordinator",
      createdAt,
      display: "Today",
      parts: [
        {
          type: "tool",
          toolName: "browser_inspect_page",
          toolCallId: String(i),
          startedAt: createdAt,
          durationMs: i === 0 ? 1500 : 350,
          input: { page: i },
          output: { ok: true },
          state: "output-available",
        },
      ],
    };
  },
);

function trace(live: boolean, messageJump?: { id: string }) {
  return (
    <div className="mx-auto max-w-5xl p-4">
      <div style={{ width: 124 }}>
        <RecordPill
          mark="•"
          type="PUR"
          name={"Sample".repeat(12)}
          qualifier="Sample order"
          fact={{ text: "$123.45" }}
          badge="default"
        />
      </div>
      <AgentTranscript
        messageJump={messageJump}
        messages={messages}
        live={live}
        settlements={[]}
        filter="tools"
        runStartedAtMs={start}
        now={start + 33000}
      />
    </div>
  );
}

it("keeps the tool being read in place through completion at record widths", async () => {
  const previous = document.documentElement.dataset.theme;
  try {
    for (const theme of ["light", "dark"]) {
      document.documentElement.dataset.theme = theme;
      for (const width of [375, 728, 1440]) {
        await page.viewport(width, 800);
        const view = render(trace(true));
        await document.fonts.ready;
        const pill = view.container.querySelector("[data-entity-pill]")!;
        expect(pill.scrollWidth).toBeLessThanOrEqual(pill.clientWidth + 1);
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
          width + 1,
        );
        const bars = view.container.querySelectorAll("[data-bucket]");
        expect(bars[0]!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
          bars[1]!.getBoundingClientRect().top,
        );
        const row = view.container.querySelector("#trace-tool-16")!;
        row.scrollIntoView({ block: "center", behavior: "instant" });
        const before = row.getBoundingClientRect().top;
        view.rerender(trace(false));
        await new Promise(requestAnimationFrame);
        expect(Math.abs(row.getBoundingClientRect().top - before)).toBeLessThan(
          1,
        );
        view.unmount();
      }
    }
  } finally {
    if (previous) document.documentElement.dataset.theme = previous;
    else delete document.documentElement.dataset.theme;
  }
}, 30000);

it("refocuses a message when the same waterfall marker is selected twice", () => {
  const view = render(trace(false, { id: "16" }));
  const row = view.container.querySelector<HTMLElement>("#trace-msg-16")!;
  expect(document.activeElement).toBe(row);
  row.blur();
  view.rerender(trace(false, { id: "16" }));
  expect(document.activeElement).toBe(row);
  view.unmount();
});
