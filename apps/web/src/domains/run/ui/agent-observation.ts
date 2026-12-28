import {
  agentConversationSchema,
  type AgentConversation,
} from "@cubby/schemas/agent-conversation";
import { AGENT_OBSERVATION_HEADER } from "@cubby/schemas/values/client-constants";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { Effect, Schedule } from "effect";
import { EventSourceParserStream } from "eventsource-parser/stream";
import { useEffect, useSyncExternalStore } from "react";

import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import type { UnparsedError } from "~/lib/error-utils";
import { reconnectDelay } from "~/lib/reconnect-backoff";

/** The Cubby agent conversation route for a run's agent (`GET`/`POST`/`stream`/`abort`). */
export const agentUrl = (publicId: string) =>
  `/api/import/runs/${encodeURIComponent(publicId)}/agent`;

/** The client's connection phase, distinct from the conversation's own `status`. */
type AgentConversationObservationPhase =
  | "connecting"
  | "live"
  | "absent"
  | "closed"
  | "error";

export interface AgentConversationObservationSnapshot {
  phase: AgentConversationObservationPhase;
  /** The server holds the stream open and pushes changes (not one snapshot). */
  held?: boolean;
  conversation?: AgentConversation;
  error?: Error;
  /** Monotonic sequence of the latest applied stream/refresh update. */
  seq?: number;
}

export interface AgentConversationObservation {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => AgentConversationObservationSnapshot;
  /** A one-off GET, for a run with no agent yet (the stream has nothing to push). */
  refresh: () => void;
  close: () => void;
}

const INITIAL_SNAPSHOT: AgentConversationObservationSnapshot = {
  phase: "connecting",
};

/** Every event's `data` is a full snapshot; a malformed one is dropped, not applied. */
function parseSnapshotData(data: string): AgentConversation | undefined {
  if (!data || data === "[DONE]") return undefined;
  try {
    const parsed = agentConversationSchema.safeParse(JSON.parse(data));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Decodes and parses SSE framing (tolerating a `data:` line split across
 * chunk boundaries — `EventSourceParserStream` buffers a partial line itself).
 */
async function readEvents(
  body: ReadableStream<BufferSource>,
  onData: (data: string) => void,
) {
  const reader = body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new EventSourceParserStream())
    .getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      onData(value.data);
    }
  } finally {
    // SILENT: canceling an already-closed or already-errored reader just
    // rejects; the stream is ending either way, so there is nothing left to
    // surface it to.
    await reader.cancel().catch(() => {});
  }
}

const phaseForStatus = (
  status: AgentConversation["status"],
): AgentConversationObservationPhase =>
  status === "absent" ? "absent" : "live";

const toError = (error: UnparsedError) =>
  error instanceof Error ? error : new Error(String(error));

/**
 * Opens the run's agent conversation: an SSE connection to `${url}/stream`
 * (reconnected with backoff while open) plus a `refresh` escape hatch for a
 * plain `GET ${url}` snapshot. Every reader of a run shares one of these
 * through the registry below.
 */
export function openAgentObservation(
  url: string,
): AgentConversationObservation {
  const listeners = new Set<() => void>();
  let snapshot = INITIAL_SNAPSHOT;
  // Monotonic ordering prevents an older GET refresh from overwriting a newer
  // SSE snapshot (or a newer refresh) when responses settle out of order.
  let nextOrder = 0;
  let appliedOrder = 0;
  // Aborting ends the observation: the reconnect loop, the fetch and its body.
  const lifetime = new AbortController();
  const refused = new Error(
    "Only the member who started this Run can follow its agent.",
  );

  const emit = () => {
    for (const listener of listeners) listener();
  };
  const setSnapshot = (next: AgentConversationObservationSnapshot) => {
    snapshot = next;
    emit();
  };
  const surface = (error: Error) =>
    Effect.sync(() => {
      const order = ++nextOrder;
      appliedOrder = order;
      setSnapshot({ ...snapshot, phase: "error", error, seq: order });
    });

  /** Fails if the stream never opens; resolves with the error that broke an open one. */
  const connect = Effect.tryPromise({
    try: async () => {
      // Keep the last-good conversation visible across a reconnect; only the
      // very first connect (no conversation yet) shows the connecting state.
      if (!snapshot.conversation)
        setSnapshot({ ...snapshot, phase: "connecting" });
      const response = await fetch(`${url}/stream`, {
        credentials: "same-origin",
        headers: { accept: "text/event-stream" },
        signal: lifetime.signal,
      });
      if (response.status === 403) throw refused;
      if (!response.ok || !response.body) {
        throw new Error(`Agent stream responded ${response.status}`);
      }
      const held =
        response.headers.get(AGENT_OBSERVATION_HEADER) !== "snapshot";
      return readEvents(response.body, (data) => {
        const conversation = parseSnapshotData(data);
        if (conversation) {
          const order = ++nextOrder;
          appliedOrder = order;
          setSnapshot({
            phase: phaseForStatus(conversation.status),
            held,
            conversation,
            seq: order,
          });
        }
      }).then(() => undefined, toError);
    },
    catch: toError,
  });

  // A stream that opened resets the backoff: once it closes, reconnect after
  // the first step and continue failed connects from the second.
  const observe = (offset: number): Effect.Effect<void, Error> =>
    connect.pipe(
      Effect.tapError(surface),
      // A refused viewer (another member's Run) stays refused: no retry.
      Effect.retry({
        schedule: Schedule.forever.pipe(
          Schedule.modifyDelay(({ output }) =>
            Effect.succeed(reconnectDelay(output + offset)),
          ),
        ),
        while: (error) => error !== refused,
      }),
      Effect.flatMap((broken) => (broken ? surface(broken) : Effect.void)),
      Effect.andThen(Effect.sleep(reconnectDelay(0))),
      Effect.andThen(() => observe(1)),
    );

  Effect.runFork(observe(0), { signal: lifetime.signal });

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    refresh: () => {
      const order = ++nextOrder;
      void (async () => {
        try {
          const response = await fetch(url, {
            credentials: "same-origin",
            signal: lifetime.signal,
          });
          if (lifetime.signal.aborted || order < appliedOrder) return;
          if (!response.ok) {
            appliedOrder = order;
            setSnapshot({
              ...snapshot,
              phase: "error",
              error: new Error(`Agent history responded ${response.status}`),
              seq: order,
            });
            return;
          }
          let body: unknown = null;
          try {
            body = await response.json();
          } catch {
            // SILENT: invalid JSON leaves body null, which fails schema validation below and surfaces an error.
          }
          if (lifetime.signal.aborted || order < appliedOrder) return;
          const parsed = agentConversationSchema.safeParse(body);
          if (parsed.success) {
            appliedOrder = order;
            setSnapshot({
              phase: phaseForStatus(parsed.data.status),
              held: snapshot.held,
              conversation: parsed.data,
              seq: order,
            });
          } else {
            appliedOrder = order;
            setSnapshot({
              ...snapshot,
              phase: "error",
              error: new Error("Agent conversation snapshot was invalid"),
              seq: order,
            });
          }
        } catch (error) {
          if (lifetime.signal.aborted || order < appliedOrder) return;
          appliedOrder = order;
          setSnapshot({
            ...snapshot,
            phase: "error",
            error: toError(error),
            seq: order,
          });
        }
      })();
    },
    close: () => {
      lifetime.abort();
      setSnapshot({ ...snapshot, phase: "closed" });
      listeners.clear();
    },
  };
}

interface Entry {
  observation: AgentConversationObservation;
  retainers: number;
  reviewWatchers: number;
  stopReviewWatch: (() => void) | undefined;
}

/**
 * One observation per run, shared by everything on the page that reads the
 * agent conversation. Refcounted so the stream opens once and closes with its
 * last reader. `open` is injected so a test can supply a fake stream.
 */
export function createObservationRegistry(
  open: (publicId: string) => AgentConversationObservation,
) {
  const entries = new Map<string, Entry>();
  const entryFor = (publicId: string): Entry => {
    const existing = entries.get(publicId);
    if (existing) return existing;
    const entry: Entry = {
      observation: open(publicId),
      retainers: 0,
      reviewWatchers: 0,
      stopReviewWatch: undefined,
    };
    entries.set(publicId, entry);
    return entry;
  };
  /** Keep the run's observation open until the returned release runs. */
  const retain = (publicId: string): (() => void) => {
    const entry = entryFor(publicId);
    entry.retainers += 1;
    return () => {
      entry.retainers -= 1;
      // Deferred so a synchronous remount (a key change, StrictMode) keeps the
      // stream instead of reconnecting it.
      queueMicrotask(() => {
        if (entry.retainers > 0 || entries.get(publicId) !== entry) return;
        entries.delete(publicId);
        entry.observation.close();
      });
    };
  };
  return { entryFor, retain };
}

const registry = createObservationRegistry((publicId) =>
  openAgentObservation(agentUrl(publicId)),
);
const { entryFor } = registry;
const retainAgentObservation = registry.retain;

/** Whether a run has an agent whose conversation this page can observe. */
export const runHasAgent = (run: {
  dispatch?: { eventId?: string | null | undefined } | null;
}): boolean => Boolean(run.dispatch?.eventId);

/**
 * The shared observation for a run, open while the caller is mounted. It is
 * created in render (as a per-surface `useMemo` would) and retained from the
 * effect.
 */
export function useAgentObservation(publicId: string, observing: boolean) {
  const observation = observing ? entryFor(publicId).observation : undefined;
  useEffect(() => {
    if (observing) return retainAgentObservation(publicId);
  }, [observing, publicId]);
  return observation;
}

const noopSubscribe = () => () => {};

/** A live conversation the server is pushing, not one reconnecting snapshot. */
function useHeldLive(
  observation: AgentConversationObservation | undefined,
): boolean {
  return useSyncExternalStore(
    observation?.subscribe ?? noopSubscribe,
    () => {
      const snapshot = observation?.getSnapshot();
      return snapshot?.phase === "live" && snapshot.held === true;
    },
    () => false,
  );
}

/** What a reader of the conversation would see change: phase, messages, parts, settlements. */
function conversationSignature({
  conversation,
  phase,
}: AgentConversationObservationSnapshot) {
  const messages = conversation?.messages ?? [];
  const parts = messages.reduce((total, { parts }) => total + parts.length, 0);
  return `${phase}|${messages.length}|${parts}|${conversation?.settlements.length ?? 0}`;
}

/**
 * Calls `onChange` when the conversation gains a message, part or settlement
 * or the stream changes phase — not on every token delta inside a part. The
 * first change fires at once; a burst after it collapses to one trailing call.
 */
export function watchAgentChanges(
  observation: AgentConversationObservation,
  onChange: () => void,
  throttleMs = 1_000,
): () => void {
  let last = conversationSignature(observation.getSnapshot());
  let lastFiredAt = Number.NEGATIVE_INFINITY;
  let trailing: ReturnType<typeof setTimeout> | undefined;
  const fire = () => {
    trailing = undefined;
    lastFiredAt = Date.now();
    onChange();
  };
  const unsubscribe = observation.subscribe(() => {
    const next = conversationSignature(observation.getSnapshot());
    if (next === last) return;
    last = next;
    if (trailing !== undefined) return;
    const wait = lastFiredAt + throttleMs - Date.now();
    if (wait <= 0) fire();
    else trailing = setTimeout(fire, wait);
  });
  return () => {
    unsubscribe();
    if (trailing !== undefined) clearTimeout(trailing);
  };
}

/**
 * One review invalidation per run however many readers ask: the first watcher
 * installs it, the last removes it.
 */
function retainReviewWatch(publicId: string, queryClient: QueryClient) {
  const entry = entryFor(publicId);
  entry.reviewWatchers += 1;
  if (entry.reviewWatchers === 1)
    entry.stopReviewWatch = watchAgentChanges(entry.observation, () => {
      // `photoImport.review` carries the run tag with the rest of the page.
      void invalidateOperationTags(queryClient, ripple.runOnly);
    });
  return () => {
    entry.reviewWatchers -= 1;
    if (entry.reviewWatchers === 0) {
      entry.stopReviewWatch?.();
      entry.stopReviewWatch = undefined;
    }
  };
}

/**
 * While `observing`, keeps a run's run-tagged reads (the photo review, the
 * run's work) fresh from the shared agent stream and reports whether the
 * server holds that stream live. `false` when the run has no agent, is no
 * longer live, the stream has not connected, or each connection is only a
 * retained snapshot.
 */
export function useAgentReviewSync(publicId: string, observing: boolean) {
  const queryClient = useQueryClient();
  const observation = observing ? entryFor(publicId).observation : undefined;
  useEffect(() => {
    if (!observing) return;
    const release = retainAgentObservation(publicId);
    const releaseWatch = retainReviewWatch(publicId, queryClient);
    return () => {
      releaseWatch();
      release();
    };
  }, [observing, publicId, queryClient]);
  return useHeldLive(observation);
}

const WORKER_PENDING_STATES = ["pending", "leased"];

/**
 * How often a photo run's review refetches. A live agent stream reports the
 * agent's changes, so the poll relaxes to a safety net; the cutout and
 * describe workers report through no stream, so their poll stays.
 */
export function photoReviewPollInterval({
  runStatus,
  agentLive,
  data,
}: {
  runStatus: string;
  agentLive: boolean;
  data:
    | {
        images: ReadonlyArray<{
          cutout: string | null;
          describe: string | null;
        }>;
      }
    | undefined;
}): number | false {
  const workersPending = data?.images.some((image) =>
    WORKER_PENDING_STATES.some(
      (state) => image.cutout === state || image.describe === state,
    ),
  );
  if (workersPending)
    return runStatus === "running" && !agentLive ? 3_000 : 15_000;
  if (runStatus !== "running") return false;
  return agentLive ? 30_000 : 3_000;
}
