import type { AgentConversationMessage } from "@cubby/schemas/agent-conversation";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { toolSummary } from "./agent-tool-renderers";
import {
  AgentToolTimeline,
  buildToolTimeline,
  formatAxisTime,
  formatRelativeOffset,
  traceToolEventId,
} from "./agent-tool-timeline";

it("keeps omitted read results distinct from unstarted reads in the trace", () => {
  expect(
    toolSummary({
      name: "entity_read.get",
      input: { items: [] },
      output: {
        summary: {
          requested: 4,
          succeeded: 1,
          failed: 0,
          omitted: 2,
          notStarted: 1,
        },
        results: [
          { index: 0, status: "succeeded", reference: "PRD-A3F2" },
          { index: 1, status: "omitted" },
          { index: 2, status: "omitted" },
          { index: 3, status: "not_started" },
        ],
      },
    }),
  ).toBe("1 result · 2 omitted from response · 1 not started");
});

const ORIGIN = Date.parse("2026-09-01T12:00:00.000Z");
const atOffset = (offsetMs: number) =>
  new Date(ORIGIN + offsetMs).toISOString();

function syntheticMessages(): AgentConversationMessage[] {
  return [
    {
      id: "turn-1",
      role: "assistant",
      purpose: "coordinator",
      display: "12:00:10",
      createdAt: atOffset(10_000),
      parts: [
        {
          type: "tool",
          toolName: "codemode",
          toolCallId: "call-script",
          input: { code: "read()" },
          state: "output-available",
          output: { ok: true },
          startedAt: atOffset(10_000),
          durationMs: 2_000,
        },
        {
          type: "tool",
          toolName: "browser_inspect_page",
          toolCallId: "call-browser",
          input: { page: 1 },
          state: "output-available",
          output: { title: "Synthetic order page" },
          startedAt: atOffset(20_000),
          durationMs: 30_000,
        },
        {
          type: "tool",
          toolName: "entity.update",
          toolCallId: "call-write",
          input: { entity: "purchase", id: "PUR-4K7M" },
          state: "output-available",
          output: { ok: true },
          startedAt: atOffset(90_000),
          durationMs: 10_000,
        },
      ],
    },
  ];
}

describe("buildToolTimeline", () => {
  it("computes true-scale bar geometry from recorded timestamps without guessing", () => {
    const model = buildToolTimeline(syntheticMessages(), {
      runStartedAtMs: ORIGIN,
    });
    expect(model).not.toBeNull();
    expect(model!.totalSpanMs).toBe(100_000);
    expect(model!.unmeasuredCount).toBe(0);
    expect(model!.bucketsPresent).toEqual(["read_script", "browser", "write"]);
    expect(model!.longest?.toolCallId).toBe("call-browser");
    expect(model!.ticks.map((tick) => tick.label)).toEqual([
      "0s",
      "25s",
      "50s",
      "1m 15s",
      "1m 40s",
    ]);

    const [script, browser, write] = model!.spans;
    expect(script?.leftPct).toBeCloseTo(10, 4);
    expect(script?.widthPct).toBeCloseTo(2, 4);
    expect(browser?.leftPct).toBeCloseTo(20, 4);
    expect(browser?.widthPct).toBeCloseTo(30, 4);
    expect(write?.leftPct).toBeCloseTo(90, 4);
    expect(write?.widthPct).toBeCloseTo(10, 4);
  });

  it("never guesses missing start times or durations and returns null when none are measured", () => {
    const unmeasured: AgentConversationMessage[] = [
      {
        id: "legacy",
        role: "assistant",
        purpose: "coordinator",
        display: "Today",
        createdAt: atOffset(5_000),
        parts: [
          {
            type: "tool",
            toolName: "entity_read.get",
            toolCallId: "no-start",
            input: { entity: "purchase" },
            state: "output-available",
            output: { ok: true },
            durationMs: 120,
          },
          {
            type: "tool",
            toolName: "entity_read.get",
            toolCallId: "no-duration-stopped",
            input: { entity: "purchase" },
            state: "input-available",
            startedAt: atOffset(6_000),
          },
        ],
      },
    ];
    expect(
      buildToolTimeline(unmeasured, { runStartedAtMs: ORIGIN, live: false }),
    ).toBeNull();
  });

  it("plots an actively running tool call up to live now and marks it open", () => {
    const liveMessages: AgentConversationMessage[] = [
      {
        id: "live-1",
        role: "assistant",
        purpose: "coordinator",
        display: "Now",
        createdAt: atOffset(5_000),
        parts: [
          {
            type: "tool",
            toolName: "browser_inspect_page",
            toolCallId: "in-flight",
            input: { page: 2 },
            state: "input-available",
            startedAt: atOffset(10_000),
          },
        ],
      },
    ];
    const model = buildToolTimeline(liveMessages, {
      runStartedAtMs: ORIGIN,
      live: true,
      now: ORIGIN + 25_000,
    });
    expect(model).not.toBeNull();
    expect(model!.totalSpanMs).toBe(25_000);
    expect(model!.spans).toHaveLength(1);
    expect(model!.spans[0]?.open).toBe(true);
    expect(model!.spans[0]?.leftPct).toBeCloseTo(40, 4);
    expect(model!.spans[0]?.widthPct).toBeCloseTo(60, 4);
  });

  it("formats axis ticks and relative offsets consistently without rollover bugs", () => {
    expect(formatAxisTime(0)).toBe("0s");
    expect(formatAxisTime(350)).toBe("350ms");
    expect(formatAxisTime(11_200)).toBe("11.2s");
    expect(formatAxisTime(59_960)).toBe("1m");
    expect(formatAxisTime(106_500)).toBe("1m 46.5s");
    expect(formatRelativeOffset(142_000)).toBe("+2m 22s");
    expect(traceToolEventId("abc")).toBe("trace-tool-abc");
  });
});

describe("AgentToolTimeline", () => {
  it("renders legend for present buckets, longest-call jump, bar clicks, and arrow-key navigation", () => {
    const onSelectEvent = vi.fn();
    const messages = syntheticMessages();
    // Add one unmeasured call so the honest count note is verified too.
    messages[0]!.parts.push({
      type: "tool",
      toolName: "entity_read.get",
      toolCallId: "unmeasured-1",
      input: { entity: "vendor" },
      state: "output-available",
      output: { ok: true },
    });

    render(
      <AgentToolTimeline
        messages={messages}
        runStartedAtMs={ORIGIN}
        onSelectEvent={onSelectEvent}
      />,
    );

    expect(screen.getByText("Read & script")).toBeTruthy();
    expect(screen.getByText("Browser")).toBeTruthy();
    expect(screen.getByText("Writes & updates")).toBeTruthy();
    expect(screen.queryByText("Needs attention")).toBeNull();
    expect(screen.getByText("1 call without recorded timing")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: /Longest call · 30\.0s/u }),
    );
    expect(onSelectEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        toolCallId: "call-browser",
        eventId: "trace-tool-call-browser",
      }),
    );

    const toolbar = screen.getByRole("toolbar", {
      name: "Tool calls by elapsed run time",
    });
    const bars = toolbar.querySelectorAll("button");
    expect(bars).toHaveLength(3);

    fireEvent.click(bars[2]!);
    expect(onSelectEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ toolCallId: "call-write" }),
    );

    bars[0]!.focus();
    expect(document.activeElement).toBe(bars[0]);
    fireEvent.keyDown(bars[0]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(bars[1]);
    fireEvent.keyDown(bars[1]!, { key: "End" });
    expect(document.activeElement).toBe(bars[2]);
    fireEvent.keyDown(bars[2]!, { key: "Home" });
    expect(document.activeElement).toBe(bars[0]);
  });

  it("categorizes failed tool calls into Needs attention", () => {
    const messages: AgentConversationMessage[] = [
      {
        id: "err-turn",
        role: "assistant",
        purpose: "coordinator",
        display: "12:00:05",
        createdAt: atOffset(5_000),
        parts: [
          {
            type: "tool",
            toolName: "codemode",
            toolCallId: "failed-1",
            input: { code: "fail()" },
            state: "output-error",
            errorText: "Synthetic error",
            startedAt: atOffset(5_000),
            durationMs: 400,
          },
        ],
      },
    ];
    render(<AgentToolTimeline messages={messages} runStartedAtMs={ORIGIN} />);
    expect(screen.getByText("Needs attention")).toBeTruthy();
    const bar = screen.getByRole("button", {
      name: /Call failed.*at \+5s.*400ms.*needs attention/u,
    });
    expect(bar.getAttribute("data-bucket")).toBe("error");
  });
});
