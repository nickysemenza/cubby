import { AGENT_OBSERVATION_HEADER } from "@cubby/schemas/values/client-constants";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import {
  createObservationRegistry,
  latestObservationRequest,
  openAgentObservation,
  photoReviewPollInterval,
  watchAgentChanges,
  type AgentConversationObservation,
  type AgentConversationObservationSnapshot,
} from "./agent-observation";

const created: Array<ReturnType<typeof fakeObservation>> = [];

const registry = createObservationRegistry(() => {
  const fake = fakeObservation();
  created.push(fake);
  return fake.observation;
});
const retainAgentObservation = registry.retain;

function fakeObservation() {
  let snapshot: AgentConversationObservationSnapshot = { phase: "connecting" };
  const listeners = new Set<() => void>();
  const close = vi.fn();
  const observation: AgentConversationObservation = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh: vi.fn(),
    close,
  };
  return {
    observation,
    close,
    listenerCount: () => listeners.size,
    publish(next: Partial<AgentConversationObservationSnapshot>) {
      snapshot = { ...snapshot, ...next };
      for (const listener of listeners) listener();
    },
  };
}

const conversation = (messageCount: number, partsPerMessage = 1) =>
  fromPartial<AgentConversationObservationSnapshot["conversation"]>({
    status: "running",
    messages: Array.from({ length: messageCount }, () => ({
      parts: Array.from({ length: partsPerMessage }),
    })),
    settlements: [],
  });

beforeEach(() => {
  created.length = 0;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("watchAgentChanges", () => {
  it("fires on a phase change and on new messages or parts, not on identical snapshots", () => {
    const fake = fakeObservation();
    const onChange = vi.fn();
    watchAgentChanges(fake.observation, onChange, 1_000);

    fake.publish({ phase: "live" });
    expect(onChange).toHaveBeenCalledTimes(1);

    // Same phase and same content: a token delta inside one part.
    vi.advanceTimersByTime(1_000);
    fake.publish({ conversation: conversation(1) });
    expect(onChange).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1_000);
    fake.publish({ conversation: conversation(1) });
    expect(onChange).toHaveBeenCalledTimes(2);

    // A tool call adds a part to the same message.
    fake.publish({ conversation: conversation(1, 2) });
    vi.advanceTimersByTime(1_000);
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it("collapses a burst into a leading and one trailing call", () => {
    const fake = fakeObservation();
    const onChange = vi.fn();
    watchAgentChanges(fake.observation, onChange, 1_000);

    fake.publish({ phase: "connecting" });
    fake.publish({ phase: "live" });
    fake.publish({ conversation: conversation(1) });
    fake.publish({ conversation: conversation(2) });
    expect(onChange).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1_000);
    expect(onChange).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5_000);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("stops listening and drops a pending trailing call", () => {
    const fake = fakeObservation();
    const onChange = vi.fn();
    const stop = watchAgentChanges(fake.observation, onChange, 1_000);

    fake.publish({ phase: "live" });
    fake.publish({ conversation: conversation(1) });
    stop();
    vi.advanceTimersByTime(5_000);

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(fake.listenerCount()).toBe(0);
  });
});

describe("retainAgentObservation", () => {
  it("shares one stream between retainers and closes it after the last release", async () => {
    const releaseSurface = retainAgentObservation("RUN-SHARE");
    const releaseReview = retainAgentObservation("RUN-SHARE");
    expect(created).toHaveLength(1);

    releaseSurface();
    await Promise.resolve();
    expect(created[0]?.close).not.toHaveBeenCalled();

    releaseReview();
    await Promise.resolve();
    expect(created[0]?.close).toHaveBeenCalledTimes(1);

    // A later mount opens a fresh stream instead of reusing the closed one.
    const releaseAgain = retainAgentObservation("RUN-SHARE");
    expect(created).toHaveLength(2);
    releaseAgain();
  });

  it("keeps the stream through a synchronous release and re-retain", async () => {
    const release = retainAgentObservation("RUN-REMOUNT");
    release();
    const releaseRemount = retainAgentObservation("RUN-REMOUNT");
    await Promise.resolve();

    expect(created).toHaveLength(1);
    expect(created[0]?.close).not.toHaveBeenCalled();
    releaseRemount();
  });
});

describe("photoReviewPollInterval", () => {
  const idle = { images: [{ cutout: "done", describe: "done" }] };
  const busy = { images: [{ cutout: "leased", describe: "done" }] };

  it("polls every 3s while a live run has no agent stream to tell it what changed", () => {
    expect(
      photoReviewPollInterval({
        runStatus: "running",
        agentLive: false,
        data: idle,
      }),
    ).toBe(3_000);
  });

  it("relaxes to a 30s safety poll while the agent stream is live", () => {
    expect(
      photoReviewPollInterval({
        runStatus: "running",
        agentLive: true,
        data: idle,
      }),
    ).toBe(30_000);
  });

  it("stops polling a paused Run until real worker work is pending", () => {
    expect(
      photoReviewPollInterval({
        runStatus: "paused",
        agentLive: true,
        data: idle,
      }),
    ).toBe(false);
    expect(
      photoReviewPollInterval({
        runStatus: "paused",
        agentLive: false,
        data: { images: [{ cutout: "waiting_for_device", describe: "done" }] },
      }),
    ).toBe(false);
    expect(
      photoReviewPollInterval({
        runStatus: "paused",
        agentLive: false,
        data: busy,
      }),
    ).toBe(15_000);
  });

  it("keeps the 15s worker poll, which the agent stream does not signal", () => {
    expect(
      photoReviewPollInterval({
        runStatus: "running",
        agentLive: true,
        data: busy,
      }),
    ).toBe(15_000);
    expect(
      photoReviewPollInterval({
        runStatus: "completed",
        agentLive: false,
        data: busy,
      }),
    ).toBe(15_000);
  });

  it("stops once the run is over and no worker is pending", () => {
    expect(
      photoReviewPollInterval({
        runStatus: "completed",
        agentLive: false,
        data: idle,
      }),
    ).toBe(false);
  });
});

/**
 * `openAgentObservation` against a fake `fetch`: regression coverage for the
 * SSE line parser (a `data:` line split across chunk boundaries) and for a
 * malformed snapshot not clobbering the last good one.
 */
describe("openAgentObservation", () => {
  const snapshotLine = (status: "absent" | "idle" | "running") =>
    `data: ${JSON.stringify({ status, messages: [], settlements: [] })}\n\n`;

  function streamResponse(chunks: string[], headers: HeadersInit = {}) {
    const encoder = new TextEncoder();
    const mergedHeaders = new Headers(headers);
    let index = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index >= chunks.length) {
          // The server holds the stream open unless it says otherwise.
          if (mergedHeaders.has(AGENT_OBSERVATION_HEADER)) controller.close();
          return;
        }
        controller.enqueue(encoder.encode(chunks[index]));
        index += 1;
      },
    });
    if (!mergedHeaders.has("content-type"))
      mergedHeaders.set("content-type", "text/event-stream");
    return new Response(body, {
      status: 200,
      headers: mergedHeaders,
    });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reassembles a snapshot line split across chunk boundaries", async () => {
    const full = snapshotLine("running");
    const splitAt = Math.floor(full.length / 2);
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        streamResponse([full.slice(0, splitAt), full.slice(splitAt)]),
      );
    vi.stubGlobal("fetch", fetchMock);

    const observation = openAgentObservation("/api/agent");
    await vi.waitFor(() =>
      expect(observation.getSnapshot().conversation?.status).toBe("running"),
    );
    expect(observation.getSnapshot().phase).toBe("live");
    observation.close();
  });

  it("keeps the last good conversation when a later line fails validation", async () => {
    const goodLine = snapshotLine("running");
    const malformedLine = "data: {not json\n\n";
    const fetchMock = vi
      .fn()
      .mockResolvedValue(streamResponse([goodLine, malformedLine]));
    vi.stubGlobal("fetch", fetchMock);

    const observation = openAgentObservation("/api/agent");
    await vi.waitFor(() =>
      expect(observation.getSnapshot().conversation?.status).toBe("running"),
    );
    await vi.waitFor(() =>
      expect(observation.getSnapshot().error).toBeTruthy(),
    );
    // The malformed line that followed must not have cleared the snapshot.
    expect(observation.getSnapshot().conversation?.status).toBe("running");
    observation.close();
  });

  it("marks only a held stream, not a retained snapshot, as held", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        streamResponse([snapshotLine("running")], {
          [AGENT_OBSERVATION_HEADER]: "snapshot",
        }),
      )
      .mockResolvedValue(streamResponse([snapshotLine("running")]));
    vi.stubGlobal("fetch", fetchMock);

    const snapshot = openAgentObservation("/api/agent");
    await vi.waitFor(() =>
      expect(snapshot.getSnapshot()).toMatchObject({
        phase: "live",
        held: false,
      }),
    );
    snapshot.close();
    const held = openAgentObservation("/api/agent");
    await vi.waitFor(() =>
      expect(held.getSnapshot()).toMatchObject({ phase: "live", held: true }),
    );
    held.close();
  });

  it("rejects an older GET refresh that resolves after a newer SSE snapshot", async () => {
    const encoder = new TextEncoder();
    let pushStream!: (chunk: string) => void;
    const streamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        pushStream = (chunk) => controller.enqueue(encoder.encode(chunk));
      },
    });
    let resolveStaleGet!: (res: Response) => void;
    const fetchMock = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/stream")) {
        return Promise.resolve(
          new Response(streamBody, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        );
      }
      return new Promise<Response>((resolve) => {
        resolveStaleGet = resolve;
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const observation = openAgentObservation("/api/agent");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // Start a GET refresh before the newer SSE snapshot arrives.
    observation.refresh();
    await vi.waitFor(() => expect(resolveStaleGet).toBeTypeOf("function"));

    // Newer SSE snapshot arrives with 1 message.
    pushStream(
      `data: ${JSON.stringify({
        status: "running",
        messages: [
          {
            id: "newer",
            role: "assistant",
            purpose: "coordinator",
            display: "12:00:02",
            createdAt: "2026-11-01T00:00:02Z",
            parts: [{ type: "text", text: "Newer stream message" }],
          },
        ],
        settlements: [],
      })}\n\n`,
    );
    await vi.waitFor(() =>
      expect(observation.getSnapshot().conversation?.messages).toHaveLength(1),
    );
    const seqAfterStream = observation.getSnapshot().seq;

    // Older GET finally resolves with an outdated empty snapshot: must be ignored.
    resolveStaleGet(
      new Response(
        JSON.stringify({
          status: "running",
          messages: [],
          settlements: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(observation.getSnapshot().phase).toBe("live");
    expect(observation.getSnapshot().conversation?.messages).toHaveLength(1);
    expect(observation.getSnapshot().conversation?.messages[0]?.id).toBe(
      "newer",
    );
    expect(observation.getSnapshot().seq).toBe(seqAfterStream);
    observation.close();
  });

  it("marks observation as error on refresh failure while preserving the last good conversation", async () => {
    const fetchMock = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/stream")) {
        return Promise.resolve(
          streamResponse([snapshotLine("running")], {
            [AGENT_OBSERVATION_HEADER]: "snapshot",
          }),
        );
      }
      return Promise.resolve(new Response("boom", { status: 500 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const observation = openAgentObservation("/api/agent");
    await vi.waitFor(() =>
      expect(observation.getSnapshot().phase).toBe("live"),
    );

    observation.refresh();
    await vi.waitFor(() =>
      expect(observation.getSnapshot().phase).toBe("error"),
    );
    expect(observation.getSnapshot().error?.message).toContain("500");
    expect(observation.getSnapshot().conversation?.status).toBe("running");
    observation.close();
  });
});

/**
 * Failure modes: a question the member answered comes back from a response
 * that was requested before the answer landed, or stays approvable after the
 * stream that reported it has ended.
 */
describe("openAgentObservation question authority", () => {
  const question = (id: string) => ({
    stage: "awaiting_member",
    observationsUsed: 1,
    maxObservations: 10,
    visitedPages: [],
    latestProposal: null,
    pendingIntervention: {
      taskId: "task-1",
      interventionId: id,
      kind: "clarification",
      prompt: "Synthetic question",
    },
  });
  const payload = (interventionId: string | null, text = "Trace line") => ({
    status: "running",
    messages: [
      {
        id: "m1",
        role: "assistant",
        purpose: "coordinator",
        display: "12:00",
        createdAt: "2026-11-01T00:00:00Z",
        parts: [{ type: "text", text }],
      },
    ],
    settlements: [],
    ...(interventionId && { browserState: question(interventionId) }),
  });

  /** Every request the observation makes, answered by the test in any order. */
  function agentServer() {
    const streams: ReturnType<typeof stream>[] = [];
    const reads: Array<{ answer: (body: unknown, status?: number) => void }> =
      [];
    const stream = () => {
      const encoder = new TextEncoder();
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start: (value) => {
          controller = value;
        },
      });
      let respond!: (response: Response) => void;
      const response = new Promise<Response>((resolve) => {
        respond = resolve;
      });
      return {
        response,
        open: () =>
          respond(
            new Response(body, {
              headers: { "content-type": "text/event-stream" },
            }),
          ),
        push: (value: unknown) =>
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(value)}\n\n`),
          ),
        end: () => controller.close(),
        fail: () => controller.error(new Error("Synthetic stream break")),
      };
    };
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL) => {
        if (String(input).endsWith("/stream")) {
          const next = stream();
          streams.push(next);
          return next.response;
        }
        return new Promise<Response>((resolve) => {
          reads.push({
            answer: (body, status = 200) =>
              resolve(new Response(JSON.stringify(body), { status })),
          });
        });
      }),
    );
    return { streams, reads };
  }
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const pending = (observation: AgentConversationObservation) => {
    const { phase, error, conversation: current } = observation.getSnapshot();
    return phase === "live" && !error
      ? (current?.browserState?.pendingIntervention?.interventionId ?? null)
      : null;
  };
  const traceText = (observation: AgentConversationObservation) =>
    observation
      .getSnapshot()
      .conversation?.messages.flatMap(({ parts }) => parts)
      .flatMap((part) => (part.type === "text" ? [part.text] : []));

  afterEach(() => vi.unstubAllGlobals());

  it("withdraws the question when a held stream ends and keeps the trace", async () => {
    const { streams } = agentServer();
    const observation = openAgentObservation("/api/agent");
    await settle();
    streams[0]!.open();
    streams[0]!.push(payload("int-1"));
    await settle();
    expect(pending(observation)).toBe("int-1");
    expect(observation.getSnapshot().held).toBe(true);

    streams[0]!.end();
    await settle();
    expect(pending(observation)).toBeNull();
    expect(observation.getSnapshot().held).toBe(false);
    expect(traceText(observation)).toEqual(["Trace line"]);

    // The next connection reports the question again if it is still open.
    await vi.advanceTimersByTimeAsync(1_000);
    streams[1]!.open();
    streams[1]!.push(payload("int-1"));
    await settle();
    expect(pending(observation)).toBe("int-1");
    observation.close();
  });

  it("drops a reconnect that was requested before a newer refresh", async () => {
    const { streams, reads } = agentServer();
    const observation = openAgentObservation("/api/agent");
    await settle();
    streams[0]!.open();
    streams[0]!.push(payload("int-1"));
    await settle();
    streams[0]!.end();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(streams).toHaveLength(2);

    // The refresh, requested later, reports the question answered.
    observation.refresh();
    await settle();
    reads[0]!.answer(payload(null, "Answered"));
    await settle();
    expect(pending(observation)).toBeNull();

    streams[1]!.open();
    streams[1]!.push(payload("int-1"));
    await settle();
    expect(pending(observation)).toBeNull();
    expect(traceText(observation)).toEqual(["Answered"]);

    // A fresh connection takes over, so the page keeps following the agent.
    await vi.advanceTimersByTimeAsync(1_000);
    streams.at(-1)!.open();
    streams.at(-1)!.push(payload("int-2", "Next question"));
    await settle();
    expect(streams.length).toBeGreaterThan(2);
    expect(pending(observation)).toBe("int-2");
    observation.close();
  });

  it("drops a refresh that was requested before the stream ended", async () => {
    const { streams, reads } = agentServer();
    const observation = openAgentObservation("/api/agent");
    await settle();
    streams[0]!.open();
    streams[0]!.push(payload("int-1"));
    await settle();
    observation.refresh();
    await settle();
    streams[0]!.end();
    await settle();
    reads[0]!.answer(payload("int-1"));
    await settle();
    expect(pending(observation)).toBeNull();
    observation.close();
  });

  it("dates what it shows by the request, so an older response never reads as newer", async () => {
    const { streams, reads } = agentServer();
    const observation = openAgentObservation("/api/agent");
    await settle();
    streams[0]!.open();
    await settle();
    const sent = latestObservationRequest();
    // Pushed after the send, on a stream opened before it.
    streams[0]!.push(payload("int-1"));
    await settle();
    expect(observation.getSnapshot().asOf).toBeLessThanOrEqual(sent);
    observation.refresh();
    await settle();
    reads[0]!.answer(payload("int-1"));
    await settle();
    expect(observation.getSnapshot().asOf).toBeGreaterThan(sent);
    observation.close();
  });

  it("keeps a question withdrawn when an older refresh lands after a newer one failed", async () => {
    const { streams, reads } = agentServer();
    const observation = openAgentObservation("/api/agent");
    await settle();
    streams[0]!.open();
    streams[0]!.push(payload("int-1"));
    await settle();
    observation.refresh();
    observation.refresh();
    await settle();
    reads[1]!.answer({}, 503);
    await settle();
    expect(pending(observation)).toBeNull();
    reads[0]!.answer(payload("int-1"));
    await settle();
    expect(pending(observation)).toBeNull();
    expect(traceText(observation)).toEqual(["Trace line"]);

    // A connection requested after the failure vouches again.
    streams.at(-1)!.open();
    streams.at(-1)!.push(payload("int-2"));
    await settle();
    expect(streams.length).toBeGreaterThan(1);
    expect(pending(observation)).toBe("int-2");
    observation.close();
  });

  it("withdraws the question when the stream sends an unreadable update", async () => {
    const { streams } = agentServer();
    const observation = openAgentObservation("/api/agent");
    await settle();
    streams[0]!.open();
    streams[0]!.push(payload("int-1"));
    await settle();
    streams[0]!.push({ status: "not a status" });
    await settle();
    expect(pending(observation)).toBeNull();
    expect(observation.getSnapshot().error).toBeTruthy();
    expect(traceText(observation)).toEqual(["Trace line"]);

    await vi.advanceTimersByTimeAsync(1_000);
    streams[1]!.open();
    streams[1]!.push(payload("int-1"));
    await settle();
    expect(pending(observation)).toBe("int-1");
    observation.close();
  });

  it("asks again when a refresh and a push that overtook it disagree", async () => {
    const { streams, reads } = agentServer();
    const observation = openAgentObservation("/api/agent");
    await settle();
    streams[0]!.open();
    await settle();
    observation.refresh();
    await settle();
    streams[0]!.push(payload("int-1"));
    await settle();
    reads[0]!.answer(payload(null, "Answered"));
    await settle();
    expect(pending(observation)).toBeNull();
    expect(streams).toHaveLength(2);
    streams[1]!.open();
    streams[1]!.push(payload(null, "Answered"));
    await settle();
    expect(observation.getSnapshot().phase).toBe("live");
    expect(traceText(observation)).toEqual(["Answered"]);
    observation.close();
  });
});
