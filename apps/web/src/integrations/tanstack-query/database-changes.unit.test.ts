import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { MUTATION_ORIGIN_HEADER } from "~/lib/doorbell";
import {
  badgeFreshReadAfter,
  noteBadgeRead,
  noteBadgeWrite,
} from "~/lib/read-consistency";

import { entityRipple } from "./cache-tags";
import { subscribeDatabaseChanges } from "./database-changes";
import { beginLocalWrite, claimLocalWrite } from "./mutation-origin";
import {
  invalidateDatabaseChanges,
  matchesDatabaseChanges,
} from "./operation-cache";
import type { OperationCacheTag } from "./operation-meta";

function cached(
  client: QueryClient,
  operation: string,
  input: unknown,
  tags: OperationCacheTag[],
) {
  const queryKey = ["operation", operation, { input }];
  client.setQueryDefaults(queryKey, { meta: { operation, cacheTags: tags } });
  client.setQueryData(queryKey, { retained: true });
  const query = client.getQueryCache().find({ queryKey });
  if (!query) throw new Error("Missing synthetic query");
  return query;
}

const initial = crypto.randomUUID();
const nextRevision = crypto.randomUUID();
const latest = crypto.randomUUID();

class Socket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static current: Socket;
  static opened: Socket[] = [];
  readyState = Socket.OPEN;
  readonly since: string | null;
  private revision?: string;
  constructor(url: URL) {
    super();
    this.since = url.searchParams.get("since");
    Socket.current = this;
    Socket.opened.push(this);
  }
  close() {}
  send(frame: object) {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(frame) }),
    );
  }
  ring(
    changes: Record<string, string[] | null>,
    origin?: string,
    revision: string = crypto.randomUUID(),
    previous = this.revision,
  ) {
    this.send({
      type: "ring",
      topic: "household.changed",
      changes,
      origin,
      revision,
      previous,
    });
    this.revision = revision;
  }
  greet(revision: string, changes?: Record<string, string[] | null>) {
    this.revision = revision;
    this.send({
      type: "greeting",
      topic: "household.changed",
      revision,
      changes,
    });
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function stubBrowser(visibilityState: DocumentVisibilityState) {
  Socket.opened = [];
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("window", new EventTarget());
  Object.defineProperty(window, "location", {
    value: { origin: "https://example.test" },
  });
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), { visibilityState }),
  );
  vi.stubGlobal("navigator", { onLine: true });
}

describe("household change invalidation", () => {
  it("narrows detail, report and connection reads while retaining lists, counts and null ripples", () => {
    const client = new QueryClient();
    const detailA = cached(
      client,
      "entity.detail",
      { entity: "imageJob", shortcode: "IPR-A3F2" },
      [["imageJob"]],
    );
    const detailB = cached(
      client,
      "entity.detail",
      { entity: "imageJob", shortcode: "IPR-B4G3" },
      [["imageJob"]],
    );
    const reportB = cached(
      client,
      "entityReport.get",
      { slot: "imageJob.attempts", scope: { kind: "record", id: "IPR-B4G3" } },
      [["image"]],
    );
    const reportsB = cached(
      client,
      "entityReport.getMany",
      { slots: ["imageJob.attempts"], id: "IPR-B4G3" },
      [["image"]],
    );
    const connectedB = cached(
      client,
      "entityGraph.connectedRecords",
      {
        source: { entityKind: "imageJob", entityId: "IPR-B4G3" },
        viewKey: "relation:images",
      },
      [["relatedData"]],
    );
    const reportA = cached(
      client,
      "entityReport.get",
      { slot: "imageJob.attempts", scope: { kind: "record", id: "IPR-A3F2" } },
      [["image"]],
    );
    expect(matchesDatabaseChanges({ imageJob: ["IPR-A3F2"] })(reportA)).toBe(
      true,
    );
    expect(matchesDatabaseChanges({ imageJob: ["IPR-A3F2"] })(reportB)).toBe(
      false,
    );
    const calendarRange = cached(
      client,
      "calendar.range",
      { startDate: "2026-12-07", endDateExclusive: "2026-12-15" },
      [["calendar", "range"]],
    );
    expect(matchesDatabaseChanges({ shipment: null })(calendarRange)).toBe(
      true,
    );
    const list = cached(client, "entity.list", {}, [["imageJob"]]);
    const counts = cached(client, "dashboard.counts", {}, [["dashboard"]]);
    const narrowed = matchesDatabaseChanges({
      imageJob: ["IPR-A3F2"],
      image: ["IMG-A3F2"],
      relatedData: null,
    });
    expect(
      [detailA, detailB, reportB, reportsB, connectedB, list, counts].map(
        narrowed,
      ),
    ).toEqual([true, false, false, false, true, true, true]);
    // A whole-category change coalesced into the same ring still reaches B;
    // an id-scoped one does not.
    expect(
      matchesDatabaseChanges({ imageJob: ["IPR-A3F2"], image: null })(reportB),
    ).toBe(true);
    expect(
      matchesDatabaseChanges({ imageJob: ["IPR-A3F2"], image: ["IMG-A3F2"] })(
        reportB,
      ),
    ).toBe(false);
    expect(
      [detailA, detailB].map(matchesDatabaseChanges({ imageJob: null })),
    ).toEqual([true, true]);
    const full = matchesDatabaseChanges({
      imageJob: null,
      image: null,
      relatedData: null,
    });
    expect(
      [detailA, detailB, reportB, reportsB, connectedB, list, counts].map(full),
    ).toEqual([true, true, true, true, true, true, true]);
    client.clear();
  });

  it("refreshes at the leading edge, at most every five seconds, and once after the final ring", async () => {
    vi.useFakeTimers();
    stubBrowser("visible");
    const client = new QueryClient();
    const queryA = cached(
      client,
      "entity.detail",
      { entity: "imageJob", shortcode: "IPR-A3F2" },
      [["imageJob"]],
    );
    const queryB = cached(
      client,
      "entity.detail",
      { entity: "imageJob", shortcode: "IPR-B4G3" },
      [["imageJob"]],
    );
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const stop = subscribeDatabaseChanges(client);
    Socket.current.dispatchEvent(new Event("open"));
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).not.toHaveBeenCalled();
    expect(queryA.state.isInvalidated).toBe(false);
    expect(queryB.state.isInvalidated).toBe(false);
    // The socket can beat the receipt. Only the tags reconciled by this
    // mutation are covered; an extra audit category still reaches the tab.
    const audit = cached(client, "auditLog.list", {}, [["auditLog"]]);
    const headers = new Headers();
    const finishWrite = beginLocalWrite(headers);
    Socket.current.ring(
      { imageJob: ["IPR-A3F2"], auditLog: null },
      headers.get(MUTATION_ORIGIN_HEADER)!,
    );
    const receipt = {};
    finishWrite?.(receipt);
    claimLocalWrite({ result: { receipt } })?.(entityRipple("imageJob"));
    await vi.advanceTimersByTimeAsync(0);
    expect(queryA.state.isInvalidated).toBe(false);
    expect(audit.state.isInvalidated).toBe(true);
    invalidate.mockClear();
    Socket.current.dispatchEvent(new Event("close"));
    await vi.advanceTimersByTimeAsync(1000);
    Socket.current.dispatchEvent(new Event("open"));
    // This tab never learned a revision, so the gap is unknown.
    Socket.current.greet(initial);
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).toHaveBeenCalledTimes(1);
    Socket.current.ring({ imageJob: ["IPR-A3F2"] });
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    Socket.current.ring({ imageJob: ["IPR-B4G3"] });
    await vi.advanceTimersByTimeAsync(1000);
    Socket.current.ring({ imageJob: ["IPR-A3F2"] });
    await vi.advanceTimersByTimeAsync(2999);
    expect(invalidate).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(invalidate).toHaveBeenCalledTimes(3);
    const trailing = invalidate.mock.calls[2]?.[0]?.predicate;
    expect(trailing?.(queryA)).toBe(true);
    expect(trailing?.(queryB)).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    Socket.current.ring({ imageJob: ["IPR-B4G3"] });
    await vi.advanceTimersByTimeAsync(4000);
    expect(invalidate).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(5000);
    expect(invalidate).toHaveBeenCalledTimes(4);
    // A committed change whose notification was lost is recovered on use;
    // an idle tab makes no requests even after the recovery age expires.
    await vi.advanceTimersByTimeAsync(60_000);
    window.dispatchEvent(new Event("pointerdown"));
    await vi.advanceTimersByTimeAsync(240_000);
    expect(invalidate).toHaveBeenCalledTimes(4);
    window.dispatchEvent(new Event("pointerdown"));
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).toHaveBeenCalledTimes(5);
    expect(queryA.state.isInvalidated).toBe(true);
    expect(queryB.state.isInvalidated).toBe(true);
    window.dispatchEvent(new Event("keydown"));
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).toHaveBeenCalledTimes(5);
    Socket.current.ring({ imageJob: ["IPR-A3F2"] });
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).toHaveBeenCalledTimes(6);
    Socket.current.ring({ imageJob: ["IPR-B4G3"] });
    stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(invalidate).toHaveBeenCalledTimes(6);
    client.clear();
  });

  it("spends no reads in a hidden tab and rereads what it shows on return", async () => {
    vi.useFakeTimers();
    stubBrowser("visible");
    const client = new QueryClient();
    const list = cached(client, "entity.list", {}, [["task"]]);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const stop = subscribeDatabaseChanges(client);
    Socket.current.dispatchEvent(new Event("open"));
    Object.assign(document, { visibilityState: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    Socket.current.ring({ task: ["TSK-A3F2"] });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(invalidate).not.toHaveBeenCalled();
    vi.stubGlobal(
      "document",
      Object.assign(document, { visibilityState: "visible" }),
    );
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(list.state.isInvalidated).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    Socket.current.dispatchEvent(new Event("close"));
    window.dispatchEvent(new Event("keydown"));
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).toHaveBeenCalledTimes(2);
    stop();
    client.clear();
  });

  it("reconnects from its revision and rereads only what the greeting names", async () => {
    vi.useFakeTimers();
    stubBrowser("visible");
    const client = new QueryClient();
    const detailA = cached(
      client,
      "entity.detail",
      { entity: "task", shortcode: "TSK-A3F2" },
      [["task"]],
    );
    const detailB = cached(
      client,
      "entity.detail",
      { entity: "task", shortcode: "TSK-B4G3" },
      [["task"]],
    );
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const reread = () =>
      invalidate.mock.calls.at(-1)?.[0]?.predicate as
        | ((query: unknown) => boolean)
        | undefined;
    const stop = subscribeDatabaseChanges(client);
    expect(Socket.current.since).toBe("");
    Socket.current.greet(initial, {});
    Socket.current.ring({ task: ["TSK-A3F2"] }, undefined, nextRevision);
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).toHaveBeenCalledTimes(1);

    // Nothing published while disconnected: no reread at all.
    Socket.current.dispatchEvent(new Event("close"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(Socket.current.since).toBe(nextRevision);
    Socket.current.dispatchEvent(new Event("open"));
    Socket.current.greet(nextRevision, {});
    await vi.advanceTimersByTimeAsync(10_000);
    expect(invalidate).toHaveBeenCalledTimes(1);

    // Missed publications reread only their own records.
    Socket.current.dispatchEvent(new Event("close"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(Socket.current.since).toBe(nextRevision);
    Socket.current.greet(latest, { task: ["TSK-B4G3"] });
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect([detailA, detailB].map((query) => reread()?.(query))).toEqual([
      false,
      true,
    ]);

    // A revision the server cannot account for rereads everything.
    Socket.current.dispatchEvent(new Event("close"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(Socket.current.since).toBe(latest);
    Socket.current.greet(crypto.randomUUID());
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).toHaveBeenCalledTimes(3);
    expect([detailA, detailB].map((query) => reread()?.(query))).toEqual([
      true,
      true,
    ]);

    // A server that sends no greeting cannot say what was missed.
    Socket.current.dispatchEvent(new Event("close"));
    await vi.advanceTimersByTimeAsync(4000);
    Socket.current.dispatchEvent(new Event("open"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(invalidate).toHaveBeenCalledTimes(4);
    expect(reread()?.(detailB)).toBe(true);
    Socket.current.greet(latest, {});
    window.dispatchEvent(new Event("online"));
    expect(Socket.current.since).toBe(latest);
    expect(invalidate).toHaveBeenCalledTimes(4);
    stop();
    client.clear();
  });

  it("allows a reconnect to finish before recovering on interaction", async () => {
    vi.useFakeTimers();
    stubBrowser("visible");
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const stop = subscribeDatabaseChanges(client);
    Socket.current.greet(initial);
    Object.assign(document, { visibilityState: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(65_000);
    Object.assign(document, { visibilityState: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    const connecting = Socket.current;
    connecting.readyState = Socket.CONNECTING;
    window.dispatchEvent(new Event("scroll"));
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).not.toHaveBeenCalled();

    window.dispatchEvent(new Event("online"));
    expect(Socket.current).not.toBe(connecting);
    Socket.current.readyState = Socket.CONNECTING;
    await vi.advanceTimersByTimeAsync(3001);
    window.dispatchEvent(new Event("keydown"));
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).toHaveBeenCalledTimes(1);
    stop();
    client.clear();
  });

  it("recovers the whole view when a live ring skips a revision", async () => {
    vi.useFakeTimers();
    stubBrowser("visible");
    const client = new QueryClient();
    const list = cached(client, "entity.list", {}, [["product"]]);
    const stop = subscribeDatabaseChanges(client);
    Socket.current.greet(nextRevision);
    Socket.current.ring({ task: null }, undefined, latest, initial);
    await vi.advanceTimersByTimeAsync(0);
    expect(list.state.isInvalidated).toBe(true);
    stop();
    client.clear();
  });

  it("catches up an overdue sidebar count once after a hidden timer expires", async () => {
    vi.useFakeTimers();
    stubBrowser("visible");
    const client = new QueryClient();
    const counts = cached(client, "dashboard.counts", {}, [["dashboard"]]);
    const read = vi.fn(async () => {
      noteBadgeRead(counts, Date.now());
      return { retained: true };
    });
    const observer = new QueryObserver(client, {
      queryKey: counts.queryKey,
      staleTime: Infinity,
      queryFn: read,
    });
    const unsubscribe = observer.subscribe(() => undefined);
    const stop = subscribeDatabaseChanges(client);
    Socket.current.greet(initial);
    noteBadgeWrite();
    Object.assign(document, { visibilityState: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(badgeFreshReadAfter() - Date.now() + 100);
    expect(read).not.toHaveBeenCalled();
    Object.assign(document, { visibilityState: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    Socket.current.greet(initial, {});
    await vi.advanceTimersByTimeAsync(200);
    expect(read).toHaveBeenCalledTimes(1);
    stop();
    unsubscribe();
    client.clear();
  });

  it("leaves a disconnected hidden tab idle and reconnects from its revision on return", async () => {
    vi.useFakeTimers();
    stubBrowser("visible");
    const client = new QueryClient();
    const list = cached(client, "entity.list", {}, [["task"]]);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const setVisibility = (state: DocumentVisibilityState) => {
      Object.assign(document, { visibilityState: state });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    const stop = subscribeDatabaseChanges(client);
    Socket.current.greet(initial, {});

    // A brief absence trusts the open socket and rereads nothing.
    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(10_000);
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(0);
    expect(Socket.opened).toHaveLength(1);
    expect(invalidate).not.toHaveBeenCalled();

    // Rings while hidden wait; a closed socket stays closed while hidden.
    setVisibility("hidden");
    Socket.current.ring({ task: ["TSK-A3F2"] }, undefined, nextRevision);
    Socket.current.dispatchEvent(new Event("close"));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(Socket.opened).toHaveLength(1);
    expect(invalidate).not.toHaveBeenCalled();
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(0);
    expect(Socket.opened).toHaveLength(2);
    expect(Socket.current.since).toBe(nextRevision);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(list.state.isInvalidated).toBe(true);
    Socket.current.greet(nextRevision, {});
    await vi.advanceTimersByTimeAsync(10_000);
    expect(invalidate).toHaveBeenCalledTimes(1);

    // A long absence replaces even an open socket; its greeting decides.
    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(60_000);
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(0);
    expect(Socket.opened).toHaveLength(3);
    expect(Socket.current.since).toBe(nextRevision);
    Socket.current.greet(nextRevision, {});
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).toHaveBeenCalledTimes(1);
    stop();
    client.clear();
  });

  it("lets a first load finish, then rereads it once, instead of restarting it", async () => {
    const client = new QueryClient();
    const queryKey = ["operation", "entity.detail", { input: {} }];
    client.setQueryDefaults(queryKey, {
      meta: { operation: "entity.detail", cacheTags: [["task"]] },
    });
    const reads: PromiseWithResolvers<string>[] = [];
    const observer = new QueryObserver(client, {
      queryKey,
      queryFn: () => {
        const read = Promise.withResolvers<string>();
        reads.push(read);
        return read.promise;
      },
    });
    const stop = observer.subscribe(() => undefined);
    const ring = invalidateDatabaseChanges(client, { task: null });
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    reads[0]!.resolve("first");
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    expect(observer.getCurrentResult().data).toBe("first");
    reads[1]!.resolve("second");
    await ring;
    expect(observer.getCurrentResult().data).toBe("second");
    stop();
    client.clear();
  });
});
