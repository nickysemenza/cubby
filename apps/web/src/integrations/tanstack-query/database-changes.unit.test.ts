import { testShortcode } from "@cubby/schemas/testing";
import {
  type WorkLedgerOutput,
  workLedgerRow,
} from "@cubby/schemas/work-ledger";
import {
  InfiniteQueryObserver,
  QueryClient,
  QueryObserver,
  type Query,
} from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { ENTITY_ROOT_TAGS } from "~/contracts/cache-policy";
import { MUTATION_ORIGIN_HEADER, type DatabaseChanges } from "~/lib/doorbell";

import { entityRipple } from "./cache-tags";
import { subscribeDatabaseChanges } from "./database-changes";
import { beginLocalWrite, claimLocalWrite } from "./mutation-origin";
import {
  databaseChangeUrgency,
  invalidateDatabaseChanges,
  invalidateOperationTags,
  matchesDatabaseChanges,
} from "./operation-cache";
import { overrideOperationDispatch } from "./operation-call";
import type { OperationCacheTag } from "./operation-meta";

function cached(
  client: QueryClient,
  operation: string,
  input: unknown,
  tags: OperationCacheTag[],
  options?: { data?: unknown; entity?: string; infinite?: boolean },
) {
  const queryKey = options?.infinite
    ? ["operation", operation, "infinite", { input }]
    : ["operation", operation, { input }];
  client.setQueryDefaults(queryKey, {
    meta: {
      operation,
      ...(options?.entity ? { entity: options.entity } : {}),
      cacheTags: tags,
    },
  });
  client.setQueryData(queryKey, options?.data ?? { retained: true });
  const query = client.getQueryCache().find({ queryKey });
  if (!query) throw new Error("Missing synthetic query");
  return query;
}

function observeCached<T>(
  client: QueryClient,
  operation: string,
  input: unknown,
  tags: OperationCacheTag[],
  data: T,
  options?: { entity?: string; infinite?: boolean },
) {
  const query = cached(client, operation, input, tags, { ...options, data });
  const read = vi.fn(async () => data);
  const observer = new QueryObserver(client, {
    queryKey: query.queryKey,
    staleTime: Infinity,
    queryFn: read,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  return { query, read, unsubscribe };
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
  it("reads only changed loaded Work records, preserves cursor boundaries and recovers unknown gaps", async () => {
    vi.useFakeTimers();
    stubBrowser("visible");
    const client = new QueryClient();
    const row = (seed: string, score: number) => {
      const id = testShortcode("task", seed);
      const row = workLedgerRow.parse({
        id,
        key: `${id}:synthetic-check`,
        entity: "task",
        name: seed,
        family: "problem",
        executor: "agent",
        reason: "Synthetic test reason",
        reasonKeys: [],
        gaps: [],
        dataQuality: null,
        owners: [],
        shared: true,
        amount: null,
        date: null,
        link: { kind: "record" },
        actions: [],
        displayImages: [],
        check: "synthetic-check",
        priority: null,
        rankReason: "Synthetic rank",
        rank: { tier: 1, score },
        resource: "Record review",
        scoreAfter: null,
      });
      return { ...row, id };
    };
    const changed = row("Changed", 20);
    const other = row("Other", 30);
    const unseen = row("Unseen", 1);
    const page = (
      item: typeof changed,
      cursor: string | null,
    ): WorkLedgerOutput => ({
      items: [item],
      nextCursor: cursor,
      boundary:
        cursor && item.rank ? { ...item.rank, key: item.key } : undefined,
      observedAt: "2026-12-31T20:00:00.000Z",
      partial: [],
    });
    const ranked = cached(
      client,
      "workQueue.ledger",
      { query: "task" },
      [["task"]],
      {
        data: {
          pages: [page(other, "first"), page(changed, "second")],
          pageParams: [undefined, "first"],
        },
        infinite: true,
      },
    );
    const demoted = { ...changed, rank: { tier: 1, score: 10 } };
    const readPage = vi.fn(async (cursor: string | undefined) => {
      if (cursor === "second") return page(demoted, null);
      return page(other, null);
    });
    const observer = new InfiniteQueryObserver(client, {
      queryKey: ranked.queryKey,
      staleTime: Infinity,
      initialPageParam: undefined as string | undefined,
      getNextPageParam: (last: WorkLedgerOutput) =>
        last.nextCursor ?? undefined,
      queryFn: ({ pageParam }) => readPage(pageParam),
    });
    const unsubscribe = observer.subscribe(() => undefined);
    const scoped = observeCached(
      client,
      "workQueue.ledger",
      { id: other.id },
      [["task"]],
      page(other, "unused"),
    );
    const readScoped = vi.fn();
    let returned = [
      { ...changed, name: "Updated", rank: { tier: 1, score: 40 } },
    ];
    let partial: string[] = [];
    const restore = overrideOperationDispatch(async (operation, input) => {
      readScoped(operation, input);
      return {
        ok: true,
        data: {
          items: returned,
          nextCursor: null,
          observedAt: "2026-12-31T20:00:00.000Z",
          partial,
        },
      };
    });
    const stop = subscribeDatabaseChanges(client);
    const flatten = () =>
      client
        .getQueryData<{ pages: WorkLedgerOutput[] }>(ranked.queryKey)
        ?.pages.flatMap(({ items }) => items);
    const ring = async (changes: DatabaseChanges, origin?: string) => {
      Socket.current.ring(changes, origin);
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(0);
    };
    try {
      Socket.current.greet(initial, {});
      const headers = new Headers();
      const accept = beginLocalWrite(headers);
      const receipt = {};
      accept?.(receipt);
      const tags = entityRipple("task");
      await invalidateOperationTags(client, tags, { removeInactive: true });
      claimLocalWrite(receipt)?.(tags);
      expect(readPage).not.toHaveBeenCalled();
      await ring(
        { task: [changed.id, unseen.id] },
        headers.get(MUTATION_ORIGIN_HEADER) ?? undefined,
      );
      expect(readScoped.mock.calls).toEqual([
        ["workQueue.ledger", { id: changed.id, query: "task" }],
      ]);
      expect(flatten()).toEqual([returned[0], other]);
      expect(readPage).not.toHaveBeenCalled();
      expect(scoped.read).not.toHaveBeenCalled();
      expect(client.getQueryData(ranked.queryKey)).toMatchObject({
        pages: [{ nextCursor: "first" }, { nextCursor: "second" }],
        pageParams: [undefined, "first"],
      });

      returned = [];
      partial = ["Synthetic source unavailable."];
      await ring({ task: [changed.id] });
      expect(flatten()?.map(({ name }) => name)).toEqual(["Updated", "Other"]);

      returned = [demoted];
      partial = [];
      await ring({ task: [changed.id] });
      expect(flatten()).toEqual([other]);
      expect(readPage).not.toHaveBeenCalled();
      await observer.fetchNextPage();
      expect(readPage.mock.calls).toEqual([["second"]]);
      expect(flatten()).toEqual([other, demoted]);

      await ring({ task: null });
      expect(readPage.mock.calls).toEqual([["second"], [undefined]]);
      Socket.current.ring({ task: [changed.id] }, undefined, latest, initial);
      await vi.advanceTimersByTimeAsync(0);
      expect(readPage.mock.calls).toEqual([
        ["second"],
        [undefined],
        [undefined],
      ]);
    } finally {
      stop();
      restore();
      unsubscribe();
      scoped.unsubscribe();
      client.clear();
    }
  });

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

  it("keeps one reread in flight and produces one trailing read for rings arriving meanwhile", async () => {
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
    const readsA: PromiseWithResolvers<{ retained: boolean }>[] = [];
    const readA = vi.fn(() => {
      const deferred = Promise.withResolvers<{ retained: boolean }>();
      readsA.push(deferred);
      return deferred.promise;
    });
    const readsB: PromiseWithResolvers<{ retained: boolean }>[] = [];
    const readB = vi.fn(() => {
      const deferred = Promise.withResolvers<{ retained: boolean }>();
      readsB.push(deferred);
      return deferred.promise;
    });
    const obsA = new QueryObserver(client, {
      queryKey: queryA.queryKey,
      staleTime: Infinity,
      queryFn: readA,
    });
    const obsB = new QueryObserver(client, {
      queryKey: queryB.queryKey,
      staleTime: Infinity,
      queryFn: readB,
    });
    const unsubA = obsA.subscribe(() => undefined);
    const unsubB = obsB.subscribe(() => undefined);

    const invalidate = vi.spyOn(client, "invalidateQueries");
    const stop = subscribeDatabaseChanges(client);
    Socket.current.dispatchEvent(new Event("open"));
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).not.toHaveBeenCalled();
    expect(readA).not.toHaveBeenCalled();
    expect(readB).not.toHaveBeenCalled();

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
    expect(readA).not.toHaveBeenCalled();
    expect(audit.state.isInvalidated).toBe(true);
    invalidate.mockClear();

    // Reconnect with unknown gap triggers one full resync immediately.
    Socket.current.dispatchEvent(new Event("close"));
    await vi.advanceTimersByTimeAsync(1000);
    Socket.current.dispatchEvent(new Event("open"));
    Socket.current.greet(initial);
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).toHaveBeenCalledTimes(1);
    readsA.shift()?.resolve({ retained: true });
    readsB.shift()?.resolve({ retained: true });
    await vi.advanceTimersByTimeAsync(0);
    readA.mockClear();
    readB.mockClear();
    invalidate.mockClear();

    // Ring 1 starts immediately (no 5s throttle). Multiple rings arriving while
    // read #1 is in flight coalesce into exactly one trailing read.
    Socket.current.ring({ imageJob: ["IPR-A3F2"] });
    await vi.advanceTimersByTimeAsync(0);
    expect(readA).toHaveBeenCalledTimes(1);
    expect(readB).toHaveBeenCalledTimes(0);

    Socket.current.ring({ imageJob: ["IPR-B4G3"] });
    Socket.current.ring({ imageJob: ["IPR-A3F2"] });
    Socket.current.ring({ imageJob: ["IPR-B4G3"] });
    await vi.advanceTimersByTimeAsync(0);
    // Still single-flight: no second read started while read #1 is in flight.
    expect(readA).toHaveBeenCalledTimes(1);
    expect(readB).toHaveBeenCalledTimes(0);

    readsA.shift()?.resolve({ retained: true });
    await vi.advanceTimersByTimeAsync(0);
    // Exactly one trailing pass holding both A and B from all queued rings.
    expect(readA).toHaveBeenCalledTimes(2);
    expect(readB).toHaveBeenCalledTimes(1);
    readsA.shift()?.resolve({ retained: true });
    readsB.shift()?.resolve({ retained: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(readA).toHaveBeenCalledTimes(2);
    expect(readB).toHaveBeenCalledTimes(1);

    // Next ring starts immediately once idle (no 5s cooldown).
    Socket.current.ring({ imageJob: ["IPR-B4G3"] });
    await vi.advanceTimersByTimeAsync(0);
    expect(readB).toHaveBeenCalledTimes(2);
    readsB.shift()?.resolve({ retained: true });
    await vi.advanceTimersByTimeAsync(0);

    // A committed change whose notification was lost is recovered on use;
    // an idle tab makes no requests even after the recovery age expires.
    invalidate.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    window.dispatchEvent(new Event("pointerdown"));
    await vi.advanceTimersByTimeAsync(240_000);
    expect(invalidate).not.toHaveBeenCalled();
    window.dispatchEvent(new Event("pointerdown"));
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).toHaveBeenCalledTimes(1);
    readsA.shift()?.resolve({ retained: true });
    readsB.shift()?.resolve({ retained: true });
    await vi.advanceTimersByTimeAsync(0);
    window.dispatchEvent(new Event("keydown"));
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidate).toHaveBeenCalledTimes(1);

    // Stopping the subscription prevents any trailing pass from running.
    Socket.current.ring({ imageJob: ["IPR-A3F2"] });
    await vi.advanceTimersByTimeAsync(0);
    expect(readA).toHaveBeenCalledTimes(4);
    Socket.current.ring({ imageJob: ["IPR-B4G3"] });
    stop();
    readsA.shift()?.resolve({ retained: true });
    await vi.advanceTimersByTimeAsync(5000);
    expect(readB).toHaveBeenCalledTimes(3);
    unsubA();
    unsubB();
    client.clear();
  });

  it("keeps other lists and badges quiet on describe completions and claims", async () => {
    vi.useFakeTimers();
    stubBrowser("visible");
    const client = new QueryClient();
    const productList = observeCached(
      client,
      "entity.list",
      { entity: "product" },
      [["entity", "list"], ["product"]],
      {
        data: [
          {
            id: "PRD-A3F2",
            displayCover: {
              image: { id: "IMG-A3F2", url: "https://example.test/a.jpg" },
              count: 1,
            },
          },
        ],
      },
      { entity: "product" },
    );
    const displayMedia = observeCached(
      client,
      "entityMedia.displayImages",
      { refs: [{ entity: "product", id: "PRD-A3F2" }] },
      [["relatedData"], ...ENTITY_ROOT_TAGS],
      { "product:PRD-A3F2": { url: "https://example.test/a.jpg" } },
    );
    const statusA = observeCached(
      client,
      "imageProcessing.status",
      { id: "IMG-A3F2" },
      [["image"]],
      { id: "IMG-A3F2" },
    );
    const statusB = observeCached(
      client,
      "imageProcessing.status",
      { id: "IMG-B4G3" },
      [["image"]],
      { id: "IMG-B4G3" },
    );
    const analysesA = observeCached(
      client,
      "imageProcessing.analyses",
      { id: "IMG-A3F2", limit: 20 },
      [["image"]],
      { pages: [{ items: [] }], pageParams: [null] },
      { infinite: true },
    );
    const imageDetailA = observeCached(
      client,
      "entity.detail",
      { entity: "image", shortcode: "IMG-A3F2" },
      [["entity", "detail"], ["image"]],
      { id: "IMG-A3F2" },
      { entity: "image" },
    );
    const imageDetailB = observeCached(
      client,
      "entity.detail",
      { entity: "image", shortcode: "IMG-B4G3" },
      [["entity", "detail"], ["image"]],
      { id: "IMG-B4G3" },
      { entity: "image" },
    );
    const operatorReportA = observeCached(
      client,
      "entityReport.get",
      { slot: "image.operator", scope: { kind: "record", id: "IMG-A3F2" } },
      [["image"]],
      { blocks: [] },
    );
    const photoRunMatch = observeCached(
      client,
      "photoImport.review",
      { runId: "RUN-A3F2" },
      [["run"]],
      { images: [{ id: "IMG-A3F2" }] },
    );
    const jobDetailA = observeCached(
      client,
      "entity.detail",
      { entity: "imageJob", shortcode: "IPR-A3F2" },
      [["entity", "detail"], ["imageJob"]],
      { id: "IPR-A3F2" },
      { entity: "imageJob" },
    );

    const stop = subscribeDatabaseChanges(client);
    Socket.current.greet(initial, {});

    // Claim or describe completion rings imageJob + imageStatus only.
    Socket.current.ring({
      imageJob: ["IPR-A3F2"],
      imageStatus: ["IMG-A3F2"],
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(productList.read).not.toHaveBeenCalled();
    expect(displayMedia.read).not.toHaveBeenCalled();
    expect(statusB.read).not.toHaveBeenCalled();
    expect(imageDetailB.read).not.toHaveBeenCalled();

    expect(statusA.read).toHaveBeenCalledTimes(1);
    expect(analysesA.read).toHaveBeenCalledTimes(1);
    expect(imageDetailA.read).toHaveBeenCalledTimes(1);
    expect(operatorReportA.read).toHaveBeenCalledTimes(1);
    expect(photoRunMatch.read).toHaveBeenCalledTimes(1);
    expect(jobDetailA.read).toHaveBeenCalledTimes(1);

    stop();
    for (const sub of [
      productList,
      displayMedia,
      statusA,
      statusB,
      analysesA,
      imageDetailA,
      imageDetailB,
      operatorReportA,
      photoRunMatch,
      jobDetailA,
    ])
      sub.unsubscribe();
    client.clear();
  });

  it("refetches active lists showing a completed cutout, skips unrelated lists, and marks inactive ones stale", async () => {
    vi.useFakeTimers();
    stubBrowser("visible");
    const client = new QueryClient();
    const listWithCover = observeCached(
      client,
      "entity.list",
      { entity: "product", page: 1 },
      [["entity", "list"], ["product"]],
      {
        data: [
          {
            id: "PRD-A3F2",
            displayCover: {
              image: { id: "IMG-A3F2", url: "https://example.test/a.jpg" },
              count: 1,
            },
          },
        ],
      },
      { entity: "product" },
    );
    const listWithoutImage = observeCached(
      client,
      "entity.list",
      { entity: "product", page: 2 },
      [["entity", "list"], ["product"]],
      {
        data: [
          {
            id: "PRD-B4G3",
            fields: {
              displayImages: {
                value: [{ id: "IMG-B4G3", url: "https://example.test/b.jpg" }],
              },
            },
          },
        ],
      },
      { entity: "product" },
    );
    const productDetailWithImage = observeCached(
      client,
      "entity.detail",
      { entity: "product", shortcode: "PRD-A3F2" },
      [["entity", "detail"], ["product"]],
      {
        id: "PRD-A3F2",
        fields: {
          displayImages: {
            value: [{ id: "IMG-A3F2", url: "https://example.test/a.jpg" }],
          },
        },
      },
      { entity: "product" },
    );
    const inactiveWithImage = observeCached(
      client,
      "entity.list",
      { entity: "inventory", page: 1 },
      [["entity", "list"], ["inventory"]],
      {
        data: [
          {
            id: "INV-A3F2",
            displayImages: [
              { id: "IMG-A3F2", url: "https://example.test/a.jpg" },
            ],
          },
        ],
      },
      { entity: "inventory" },
    );
    // Unmount observer so the inventory list is cached but inactive.
    inactiveWithImage.unsubscribe();

    const stop = subscribeDatabaseChanges(client);
    Socket.current.greet(initial, {});

    Socket.current.ring({
      imageJob: ["IPR-A3F2"],
      imageStatus: ["IMG-A3F2"],
      imagePicture: ["IMG-A3F2"],
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(listWithCover.read).toHaveBeenCalledTimes(1);
    expect(productDetailWithImage.read).toHaveBeenCalledTimes(1);
    expect(listWithoutImage.read).not.toHaveBeenCalled();
    // Inactive query showing the image is marked stale without fetching.
    expect(inactiveWithImage.query.state.isInvalidated).toBe(true);
    expect(inactiveWithImage.read).not.toHaveBeenCalled();

    stop();
    listWithCover.unsubscribe();
    listWithoutImage.unsubscribe();
    productDetailWithImage.unsubscribe();
    client.clear();
  });

  it("rereads thumbnails that name no image when any picture changes", async () => {
    vi.useFakeTimers();
    stubBrowser("visible");
    const client = new QueryClient();
    const url = "https://example.test/a.jpg";
    const thumbnails = observeCached(
      client,
      "entityMedia.displayImages",
      { refs: [{ entity: "product", id: "PRD-A3F2" }] },
      [["relatedData"], ...ENTITY_ROOT_TAGS],
      {
        "product:PRD-A3F2": {
          url,
          representations: {
            original: url,
            transparent: null,
            preferred: url,
            preferredKind: "original",
          },
        },
      },
    );
    const stop = subscribeDatabaseChanges(client);
    Socket.current.greet(initial, {});
    Socket.current.ring({ imageStatus: ["IMG-A3F2"] });
    await vi.advanceTimersByTimeAsync(0);
    expect(thumbnails.read).not.toHaveBeenCalled();
    Socket.current.ring({ imagePicture: ["IMG-A3F2"] });
    await vi.advanceTimersByTimeAsync(0);
    expect(thumbnails.read).toHaveBeenCalledTimes(1);

    stop();
    thumbnails.unsubscribe();
    client.clear();
  });

  it("rereads work views at once, then at most every five seconds, without losing the last ring", async () => {
    vi.useFakeTimers();
    stubBrowser("visible");
    const client = new QueryClient();
    const jobs = observeCached(
      client,
      "entity.list",
      { entity: "imageJob" },
      [["entity", "list"], ["imageJob"]],
      { data: [] },
      { entity: "imageJob" },
    );
    const work = observeCached(
      client,
      "machinery.backgroundWork",
      {},
      [...ENTITY_ROOT_TAGS],
      { groups: [] },
    );
    const stop = subscribeDatabaseChanges(client);
    Socket.current.greet(initial, {});
    const ring = (n: number) =>
      Socket.current.ring({
        imageJob: [`IPR-00${n + 20}`],
        imageStatus: [`IMG-00${n + 20}`],
      });
    // Rings that never go quiet still reach both views on a fixed bound.
    for (let n = 0; n < 11; n += 1) {
      ring(n);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(jobs.read).toHaveBeenCalledTimes(3);
    expect(work.read).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(jobs.read).toHaveBeenCalledTimes(4);

    // A read already in flight when the ring lands may be too old, so it rereads.
    ring(12);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(jobs.read).toHaveBeenCalledTimes(5);
    void client.refetchQueries({ queryKey: jobs.query.queryKey });
    ring(13);
    await vi.advanceTimersByTimeAsync(0);
    expect(jobs.read).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(jobs.read).toHaveBeenCalledTimes(7);

    // An ordinary write never waits for the image queue.
    ring(14);
    Socket.current.ring({ run: null });
    const before = work.read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(0);
    expect(work.read.mock.calls.length).toBeGreaterThan(before);

    stop();
    jobs.unsubscribe();
    work.unsubscribe();
    client.clear();
  });

  it("keeps every reader of image work reachable while other lists stay quiet", () => {
    const client = new QueryClient();
    const roots = [...ENTITY_ROOT_TAGS];
    const work = { imageJob: ["IPR-A3F2"], imageStatus: ["IMG-A3F2"] };
    const picture = { ...work, imagePicture: ["IMG-A3F2"] };
    const read = (
      operation: string,
      input: unknown,
      tags: OperationCacheTag[],
      data: unknown = { data: [] },
    ) => cached(client, operation, input, tags, { data });
    const urgency = (changes: DatabaseChanges, query: Query) =>
      databaseChangeUrgency(changes)(query);

    // Membership and counts can change without the image being on screen yet.
    for (const query of [
      read("entity.list", { entity: "image" }, [["image"]]),
      read("entity.list", { entity: "run" }, roots),
      read("machinery.backgroundWork", {}, roots),
      read("dashboard.counts", {}, [["dashboard"]]),
      read(
        "entityGraph.connectedRecordsPreview",
        { source: { entityKind: "device", entityId: "DEV-A3F2" } },
        [["relatedData"], ...roots],
      ),
    ])
      expect(urgency(work, query)).toBe("soon");

    // A label report names the image it describes.
    const labels = read(
      "entityReport.get",
      { slot: "product.labels", scope: { kind: "record", id: "PRD-A3F2" } },
      [["product"]],
      { rows: [{ image: { id: "IMG-A3F2" } }] },
    );
    expect(urgency(work, labels)).toBe("now");

    const products = read("entity.list", { entity: "product" }, [["product"]]);
    expect(urgency(work, products)).toBeUndefined();
    expect(urgency(picture, products)).toBeUndefined();
    // A refetch that started before the cutout may land with the old picture.
    products.setState({ fetchStatus: "fetching" });
    expect(urgency(picture, products)).toBe("landing");
    expect(urgency(work, products)).toBeUndefined();
    client.clear();
  });

  it("rereads a read in flight only when it lands with the changed image", async () => {
    vi.useFakeTimers();
    stubBrowser("visible");
    const client = new QueryClient();
    const { query, read, unsubscribe } = observeCached<unknown>(
      client,
      "entity.list",
      { entity: "product" },
      [["product"]],
      { data: [] },
      { entity: "product" },
    );
    const reads: PromiseWithResolvers<unknown>[] = [];
    read.mockImplementation(() => {
      const next = Promise.withResolvers<unknown>();
      reads.push(next);
      return next.promise;
    });
    const stop = subscribeDatabaseChanges(client);
    Socket.current.greet(initial, {});
    const land = async (ids: string[]) => {
      reads.shift()?.resolve({ data: ids.map((id) => ({ image: { id } })) });
      await vi.advanceTimersByTimeAsync(0);
    };

    Socket.current.ring({ product: null });
    await vi.advanceTimersByTimeAsync(0);
    for (const id of ["IMG-B4G3", "IMG-C5H4"])
      Socket.current.ring({ imagePicture: [id] });
    await vi.advanceTimersByTimeAsync(0);
    await land(["IMG-A3F2"]);
    expect(read).toHaveBeenCalledTimes(1);

    Socket.current.ring({ product: null });
    await vi.advanceTimersByTimeAsync(0);
    for (let ring = 0; ring < 3; ring += 1)
      Socket.current.ring({ imagePicture: ["IMG-D6J5"] });
    await vi.advanceTimersByTimeAsync(0);
    await land(["IMG-D6J5"]);
    expect(read).toHaveBeenCalledTimes(3);
    await land(["IMG-D6J5"]);
    expect(read).toHaveBeenCalledTimes(3);
    expect(query.state.fetchStatus).toBe("idle");

    stop();
    unsubscribe();
    client.clear();
  });

  it("drops a delayed reread that an immediate one already covers", async () => {
    vi.useFakeTimers();
    stubBrowser("visible");
    const client = new QueryClient();
    const images = observeCached(
      client,
      "entity.list",
      { entity: "image" },
      [["image"]],
      { data: [{ id: "IMG-A3F2" }] },
      { entity: "image" },
    );
    const siblingJob = observeCached(
      client,
      "entity.detail",
      { entity: "imageJob", shortcode: "IPR-B4G3" },
      [["imageJob"]],
      { image: { id: "IMG-A3F2" } },
    );
    const stop = subscribeDatabaseChanges(client);
    Socket.current.greet(initial, {});
    Socket.current.ring({ imageStatus: ["IMG-B4G3"] });
    await vi.advanceTimersByTimeAsync(0);
    Socket.current.ring({ imageStatus: ["IMG-B4G3"] });
    await vi.advanceTimersByTimeAsync(0);
    expect(images.read).toHaveBeenCalledTimes(1);
    expect(siblingJob.read).not.toHaveBeenCalled();
    Socket.current.ring({
      imageJob: ["IPR-A3F2"],
      imagePicture: ["IMG-A3F2"],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(images.read).toHaveBeenCalledTimes(2);
    // Another job's cutout changed the picture this job's page shows.
    expect(siblingJob.read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(images.read).toHaveBeenCalledTimes(2);

    stop();
    images.unsubscribe();
    siblingJob.unsubscribe();
    client.clear();
  });

  it("preserves ordinary refetches and badge resets on mixed rings and null overflows", async () => {
    vi.useFakeTimers();
    stubBrowser("visible");
    const client = new QueryClient();
    const productList = observeCached(
      client,
      "entity.list",
      { entity: "product" },
      [["entity", "list"], ["product"]],
      { data: [{ id: "PRD-A3F2", displayImages: [] }] },
      { entity: "product" },
    );
    const statusA = observeCached(
      client,
      "imageProcessing.status",
      { id: "IMG-A3F2" },
      [["image"]],
      { id: "IMG-A3F2" },
    );
    const dashboard = observeCached(
      client,
      "dashboard.counts",
      undefined,
      [["dashboard"]],
      { product: 1 },
    );

    const stop = subscribeDatabaseChanges(client);
    Socket.current.greet(initial, {});

    // Mixed ring carrying both ordinary and processing categories.
    Socket.current.ring({
      product: ["PRD-A3F2"],
      imageStatus: ["IMG-A3F2"],
      imageJob: ["IPR-A3F2"],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(productList.read).toHaveBeenCalledTimes(1);
    expect(statusA.read).toHaveBeenCalledTimes(1);
    expect(dashboard.read).toHaveBeenCalledTimes(1);

    // Null overflow on imageStatus still skips unrelated lists.
    productList.read.mockClear();
    statusA.read.mockClear();
    Socket.current.ring({ imageStatus: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(productList.read).not.toHaveBeenCalled();
    expect(statusA.read).toHaveBeenCalledTimes(1);

    // Null overflow on imagePicture rereads active image-bearing lists.
    Socket.current.ring({ imagePicture: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(productList.read).toHaveBeenCalledTimes(1);
    expect(statusA.read).toHaveBeenCalledTimes(2);

    stop();
    productList.unsubscribe();
    statusA.unsubscribe();
    dashboard.unsubscribe();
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
    Object.assign(document, { visibilityState: "visible" });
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

  it("still reconciles another ranked work-ledger query when a sibling ranked query is queued", async () => {
    vi.useFakeTimers();
    stubBrowser("visible");
    const client = new QueryClient();
    const row = (seed: string, entity: "plant" | "task", score: number) => {
      const id = testShortcode(entity, seed);
      const parsed = workLedgerRow.parse({
        id,
        key: `${id}:synthetic-check`,
        entity,
        name: seed,
        family: "problem",
        executor: "agent",
        reason: "Synthetic test reason",
        reasonKeys: [],
        gaps: [],
        dataQuality: null,
        owners: [],
        shared: true,
        amount: null,
        date: null,
        link: { kind: "record" },
        actions: [],
        displayImages: [],
        check: "synthetic-check",
        priority: null,
        rankReason: "Synthetic rank",
        rank: { tier: 1, score },
        resource: "Record review",
        scoreAfter: null,
      });
      return { ...parsed, id };
    };
    const plantRow = row("PlantA", "plant", 20);
    const taskRow = row("TaskB", "task", 30);
    const page = (item: ReturnType<typeof row>): WorkLedgerOutput => ({
      items: [item],
      nextCursor: null,
      observedAt: "2026-12-31T20:00:00.000Z",
      partial: [],
    });
    const plantRanked = cached(
      client,
      "workQueue.ledger",
      { query: "plant" },
      [["plant"]],
      {
        data: { pages: [page(plantRow)], pageParams: [undefined] },
        infinite: true,
      },
    );
    const taskRanked = cached(
      client,
      "workQueue.ledger",
      { query: "task" },
      [["task"]],
      {
        data: { pages: [page(taskRow)], pageParams: [undefined] },
        infinite: true,
      },
    );
    const readPlantPage = vi.fn(async () => page(plantRow));
    const readTaskPage = vi.fn(async () => page(taskRow));
    const plantObs = new InfiniteQueryObserver(client, {
      queryKey: plantRanked.queryKey,
      staleTime: Infinity,
      initialPageParam: undefined as string | undefined,
      getNextPageParam: () => undefined,
      queryFn: readPlantPage,
    });
    const taskObs = new InfiniteQueryObserver(client, {
      queryKey: taskRanked.queryKey,
      staleTime: Infinity,
      initialPageParam: undefined as string | undefined,
      getNextPageParam: () => undefined,
      queryFn: readTaskPage,
    });
    const unsubPlant = plantObs.subscribe(() => undefined);
    const unsubTask = taskObs.subscribe(() => undefined);

    const scopedCalls: unknown[] = [];
    const restore = overrideOperationDispatch(async (operation, input) => {
      scopedCalls.push([operation, input]);
      return {
        ok: true,
        data: {
          items: [{ ...taskRow, name: "TaskB Updated" }],
          nextCursor: null,
          observedAt: "2026-12-31T20:00:00.000Z",
          partial: [],
        },
      };
    });
    const stop = subscribeDatabaseChanges(client);
    try {
      Socket.current.greet(initial, {});
      // Plant query gets whole-category ring (queued), while task query gets an ID-scoped ring.
      Socket.current.ring({ plant: null, task: [taskRow.id] });
      await vi.advanceTimersByTimeAsync(0);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(0);

      expect(readPlantPage).toHaveBeenCalledTimes(1);
      expect(scopedCalls).toContainEqual([
        "workQueue.ledger",
        { id: taskRow.id, query: "task" },
      ]);
      const taskItems = client
        .getQueryData<{ pages: WorkLedgerOutput[] }>(taskRanked.queryKey)
        ?.pages.flatMap(({ items }) => items);
      expect(taskItems?.[0]?.name).toBe("TaskB Updated");
    } finally {
      stop();
      restore();
      unsubPlant();
      unsubTask();
      client.clear();
    }
  });
});
