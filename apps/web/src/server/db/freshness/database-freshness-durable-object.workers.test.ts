import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vite-plus/test";

import { doorbellFrame } from "~/lib/doorbell";
import {
  CAPTURE_DOORBELL_TICKET_TTL_MS,
  captureDoorbellTicketHash,
  sessionTokenHash,
} from "~/server/http/doorbell-session-cache";

describe("database notification Durable Object", () => {
  it("rings only the command owner's socket and catches up a missed command", async () => {
    const owner = env.DB_FRESHNESS.getByName("capture:" + crypto.randomUUID());
    const other = env.DB_FRESHNESS.getByName("capture:" + crypto.randomUUID());
    async function subscribe(since = "") {
      const response = await owner.fetch(
        new Request(
          "https://example.test/api/doorbell?topic=capture.commands&since=" +
            since,
          { headers: { Upgrade: "websocket" } },
        ),
      );
      const socket = response.webSocket;
      if (!socket) throw new Error("Missing socket");
      const next = () =>
        new Promise<string>((resolve) =>
          socket.addEventListener(
            "message",
            (event: MessageEvent) => resolve(String(event.data)),
            { once: true },
          ),
        );
      const first = next();
      socket.accept();
      return {
        socket,
        next,
        greeting: doorbellFrame.parse(JSON.parse(await first)),
      };
    }
    const { socket, next, greeting } = await subscribe();
    expect(greeting).toMatchObject({
      type: "ready",
      topic: "capture.commands",
    });
    await evictDurableObject(owner);
    const pong = next();
    await owner.warmCaptureCommands();
    const check = await subscribe(greeting.revision);
    expect(check.greeting).toEqual(greeting);
    check.socket.close();
    socket.send("ping");
    expect(await pong).toBe("pong");
    await evictDurableObject(owner);
    const received = next();
    expect(await other.notifyCaptureCommands()).toBe(0);
    expect(await owner.notifyCaptureCommands()).toBe(1);
    const ring = JSON.parse(await received);
    expect(ring).toEqual({
      type: "ring",
      topic: "capture.commands",
      revision: expect.any(String),
    });
    socket.close();
    const resumed = await subscribe(ring.revision);
    expect(resumed.greeting).toEqual({ ...ring, type: "ready" });
    resumed.socket.close();
    await owner.notifyCaptureCommands();
    const missed = await subscribe(ring.revision);
    expect(missed.greeting.type).toBe("ring");
    expect(missed.greeting.revision).not.toEqual(ring.revision);
    missed.socket.close();
  });

  it("rings household.changed over a hibernating socket without a household freshness gate", async () => {
    const stub = env.DB_FRESHNESS.getByName(crypto.randomUUID());
    const response = await stub.fetch(
      new Request("https://example.test/socket", {
        headers: { Upgrade: "websocket" },
      }),
    );
    const socket = response.webSocket;
    if (!socket) throw new Error("Missing subscription socket");
    socket.accept();
    const received = new Promise<string>((resolve) =>
      socket.addEventListener(
        "message",
        (event: MessageEvent) => resolve(String(event.data)),
        { once: true },
      ),
    );
    await evictDurableObject(stub);
    await stub.publishChanges({ task: ["TSK-A3F2"] });
    expect(JSON.parse(await received)).toMatchObject({
      type: "ring",
      topic: "household.changed",
      changes: { task: ["TSK-A3F2"] },
    });
    socket.close();
  });

  it("distinguishes unchanged, one missed change and an unknown gap after eviction", async () => {
    const stub = env.DB_FRESHNESS.getByName(crypto.randomUUID());
    async function resume(since: string) {
      const response = await stub.fetch(
        new Request("https://example.test/socket?since=" + since, {
          headers: { Upgrade: "websocket" },
        }),
      );
      const socket = response.webSocket;
      if (!socket) throw new Error("Missing subscription socket");
      const received = new Promise<string>((resolve) =>
        socket.addEventListener(
          "message",
          (event: MessageEvent) => resolve(String(event.data)),
          { once: true },
        ),
      );
      socket.accept();
      const frame = doorbellFrame.parse(JSON.parse(await received));
      socket.close();
      if (frame.type !== "greeting") throw new Error("Missing greeting");
      return frame;
    }
    const first = await resume("");
    expect((await resume(first.revision)).changes).toEqual({});
    await stub.publishChanges({ task: ["TSK-A3F2"] });
    await evictDurableObject(stub);
    const second = await resume(first.revision);
    expect(second.changes).toEqual({ task: ["TSK-A3F2"] });
    await stub.publishChanges({ vendor: null });
    expect((await resume(first.revision)).changes).toBeUndefined();
    expect((await resume(second.revision)).changes).toEqual({ vendor: null });
  });

  it("admits a verified doorbell session until expiry or revocation", async () => {
    const stub = env.DB_FRESHNESS.getByName(crypto.randomUUID());
    const now = Date.now();
    const [phone, browser, laptop] = ["a", "b", "c"].map((digit) =>
      digit.repeat(64),
    );
    const entry = (tokenHash: string, sessionId: string) => ({
      tokenHash,
      userId: "synthetic-member",
      sessionId,
      expiresAtMs: now + 60 * 60_000,
      cachedUntilMs: now + 24 * 60 * 60_000,
    });
    await stub.putCachedDoorbellSession(entry(phone!, "session-phone"));
    await stub.putCachedDoorbellSession({
      ...entry(browser!, "session-browser"),
      expiresAtMs: null,
    });
    expect(await stub.getCachedDoorbellSession(phone!)).toEqual({
      userId: "synthetic-member",
      sessionId: "session-phone",
      expiresAtMs: now + 60 * 60_000,
    });
    // Capped at the session's expiry, and at 12 hours without one.
    expect(
      await stub.getCachedDoorbellSession(phone!, now + 60 * 60_000),
    ).toBeNull();
    // The Durable Object's clock caps it, a moment after this test's.
    expect(
      await stub.getCachedDoorbellSession(
        browser!,
        now + 12 * 60 * 60_000 + 60_000,
      ),
    ).toBeNull();

    await stub.putCachedDoorbellSession(entry(phone!, "session-phone"));
    await stub.putCachedDoorbellSession(entry(laptop!, "session-laptop"));
    await stub.invalidateDoorbellSessions({ sessionId: "session-phone" });
    expect(await stub.getCachedDoorbellSession(phone!)).toBeNull();
    expect(await stub.getCachedDoorbellSession(laptop!)).not.toBeNull();
    // A verification that read the session before its deletion cannot re-admit it.
    await stub.putCachedDoorbellSession(entry(phone!, "session-phone"));
    expect(await stub.getCachedDoorbellSession(phone!)).toBeNull();
    await stub.invalidateDoorbellSessions({ userId: "synthetic-member" });
    expect(await stub.getCachedDoorbellSession(laptop!)).toBeNull();
  });

  it("caps Capture doorbell tickets at 30s, isolates their hash namespace, consumes once and honors revocation", async () => {
    const stub = env.DB_FRESHNESS.getByName(crypto.randomUUID());
    const now = Date.now();
    const ticketA = crypto.randomUUID();
    const ticketB = crypto.randomUUID();
    const ticketC = crypto.randomUUID();
    const hashA = await captureDoorbellTicketHash(ticketA);
    const hashB = await captureDoorbellTicketHash(ticketB);
    const hashC = await captureDoorbellTicketHash(ticketC);

    await stub.putCachedDoorbellSession({
      tokenHash: hashA,
      userId: "synthetic-member",
      sessionId: "session-a",
      expiresAtMs: null,
      cachedUntilMs: now + 60 * 60_000,
    });
    // Distinct namespace: raw session hashes cannot read a Capture ticket.
    expect(
      await stub.getCachedDoorbellSession(await sessionTokenHash(ticketA)),
    ).toBeNull();
    expect(
      await stub.getCachedDoorbellSession(
        await sessionTokenHash(`capture-ticket:${ticketA}`),
      ),
    ).toBeNull();
    // DO caps Capture tickets at 30s regardless of a longer caller TTL.
    expect(
      await stub.getCachedDoorbellSession(
        hashA,
        now + CAPTURE_DOORBELL_TICKET_TTL_MS + 60_000,
      ),
    ).toBeNull();

    // Ticket expiry is also capped at the underlying session expiry.
    await stub.putCachedDoorbellSession({
      tokenHash: hashB,
      userId: "synthetic-member",
      sessionId: "session-b",
      expiresAtMs: now + 10_000,
      cachedUntilMs: now + CAPTURE_DOORBELL_TICKET_TTL_MS,
    });
    expect(await stub.getCachedDoorbellSession(hashB, now + 10_000)).toBeNull();

    // Consume-once: first read returns the session, second read returns null.
    await stub.putCachedDoorbellSession({
      tokenHash: hashA,
      userId: "synthetic-member",
      sessionId: "session-a",
      expiresAtMs: now + 60_000,
      cachedUntilMs: now + CAPTURE_DOORBELL_TICKET_TTL_MS,
    });
    expect(await stub.getCachedDoorbellSession(hashA)).toEqual({
      userId: "synthetic-member",
      sessionId: "session-a",
      expiresAtMs: now + 60_000,
    });
    expect(await stub.getCachedDoorbellSession(hashA)).toBeNull();

    // Session and user invalidation revoke unconsumed tickets and block writes.
    await stub.putCachedDoorbellSession({
      tokenHash: hashB,
      userId: "synthetic-member",
      sessionId: "session-b",
      expiresAtMs: null,
      cachedUntilMs: now + CAPTURE_DOORBELL_TICKET_TTL_MS,
    });
    await stub.putCachedDoorbellSession({
      tokenHash: hashC,
      userId: "synthetic-member",
      sessionId: "session-c",
      expiresAtMs: null,
      cachedUntilMs: now + CAPTURE_DOORBELL_TICKET_TTL_MS,
    });
    await stub.invalidateDoorbellSessions({ sessionId: "session-b" });
    expect(await stub.getCachedDoorbellSession(hashB)).toBeNull();
    await stub.putCachedDoorbellSession({
      tokenHash: hashB,
      userId: "synthetic-member",
      sessionId: "session-b",
      expiresAtMs: null,
      cachedUntilMs: now + CAPTURE_DOORBELL_TICKET_TTL_MS,
    });
    expect(await stub.getCachedDoorbellSession(hashB)).toBeNull();
    await stub.invalidateDoorbellSessions({ userId: "synthetic-member" });
    expect(await stub.getCachedDoorbellSession(hashC)).toBeNull();
  });

  it("reads retained snapshots without creating a table or registering a missing key", async () => {
    const port = env.DB_FRESHNESS.getByName(crypto.randomUUID());
    const getTables = () =>
      runInDurableObject(port, (_instance, { storage }) =>
        storage.sql
          .exec(
            "SELECT name FROM sqlite_schema WHERE name = 'observability_snapshots'",
          )
          .toArray(),
      );
    expect(await port.readObservabilitySnapshot("missing", true)).toBeNull();
    expect(await getTables()).toEqual([]);

    const computedAt = "2026-12-03T18:00:00.000Z";
    await port.writeObservabilitySnapshot("sources", 1, "{}", computedAt);
    await evictDurableObject(port);
    expect(await port.readObservabilitySnapshot("sources", true)).toEqual({
      version: 1,
      computedAt,
      payload: "{}",
      dirty: 0,
    });
    expect(await port.readObservabilitySnapshot("missing", true)).toBeNull();
    const keys = await runInDurableObject(port, (_instance, { storage }) =>
      storage.sql.exec("SELECT key FROM observability_snapshots").toArray(),
    );
    expect(keys).toEqual([{ key: "sources" }]);
  });

  it("retains snapshots through eviction, dirty marking and out-of-order writers", async () => {
    const port = env.DB_FRESHNESS.getByName(crypto.randomUUID());
    expect(await port.readObservabilitySnapshot("sources")).toBeNull();
    const now = "2026-12-03T18:00:00.000Z";
    await port.writeObservabilitySnapshot("sources", 1, "{}", now);
    await port.writeObservabilitySnapshot("quality", 1, "{}", now);
    await evictDurableObject(port);
    await port.markObservabilitySnapshotDirty(["sources"]);
    expect(await port.readObservabilitySnapshot("sources")).toEqual({
      version: 1,
      computedAt: now,
      payload: "{}",
      dirty: 1,
    });
    expect((await port.readObservabilitySnapshot("quality"))?.dirty).toBe(0);
    await port.writeObservabilitySnapshot(
      "sources",
      1,
      "older",
      "2026-12-02T12:00:00.000Z",
    );
    expect((await port.readObservabilitySnapshot("sources"))?.payload).toBe(
      "{}",
    );
    await port.markObservabilitySnapshotDirty();
    expect((await port.readObservabilitySnapshot("quality"))?.dirty).toBe(1);
    await port.writeObservabilitySnapshot(
      "quality",
      1,
      "{}",
      new Date(Date.now() - 2000).toISOString(),
    );
    expect((await port.readObservabilitySnapshot("quality"))?.dirty).toBe(1);
  });

  it("dirties dashboard counts for counted entities, past a cooldown, never for background churn", async () => {
    const port = env.DB_FRESHNESS.getByName(crypto.randomUUID());
    const dirty = async () =>
      (await port.readObservabilitySnapshot("dashboard-counts"))?.dirty;
    const stale = new Date(Date.now() - 120_000).toISOString();
    await port.writeObservabilitySnapshot("dashboard-counts", 1, "{}", stale);
    await port.publishChanges({ run: ["RUN-A3F2"], machinery: ["pass"] });
    expect(await dirty()).toBe(0);
    await port.publishChanges({ product: ["PRD-A3F2"] });
    expect(await dirty()).toBeGreaterThan(0);

    // A snapshot computed inside the cooldown keeps serving.
    await port.writeObservabilitySnapshot(
      "dashboard-counts",
      1,
      "{}",
      new Date(Date.now() + 1_000).toISOString(),
    );
    expect(await dirty()).toBe(0);
    await port.publishChanges({ product: ["PRD-A3F2"] });
    expect(await dirty()).toBe(0);
  });

  it("dirties every snapshot that reads image work, including job counts", async () => {
    const port = env.DB_FRESHNESS.getByName(crypto.randomUUID());
    const stale = new Date(Date.now() - 120_000).toISOString();
    const keys = ["quality", "sources", "pulse:day", "dashboard-counts"];
    for (const key of keys)
      await port.writeObservabilitySnapshot(key, 1, "{}", stale);
    await port.publishChanges({
      imageJob: ["IPR-A3F2"],
      imageStatus: ["IMG-A3F2"],
    });
    const dirty = await Promise.all(
      keys.map(
        async (key) => (await port.readObservabilitySnapshot(key))?.dirty,
      ),
    );
    expect(dirty).toEqual([1, 1, 1, 1]);
  });

  it("immediately marks source and pulse snapshots dirty on foreground changes", async () => {
    const port = env.DB_FRESHNESS.getByName(crypto.randomUUID());
    const computedAt = new Date().toISOString();
    for (const key of ["sources", "pulse:day"])
      await port.writeObservabilitySnapshot(key, 1, "{}", computedAt);

    await port.publishChanges({ run: ["RUN-A3F2"] });
    expect(await port.readObservabilitySnapshot("sources")).toHaveProperty(
      "dirty",
      0,
    );
    expect(await port.readObservabilitySnapshot("pulse:day")).toHaveProperty(
      "dirty",
      0,
    );

    await port.publishChanges({ email: ["EML-A3F2"] });
    expect(await port.readObservabilitySnapshot("sources")).toHaveProperty(
      "dirty",
      1,
    );
    expect(await port.readObservabilitySnapshot("pulse:day")).toHaveProperty(
      "dirty",
      1,
    );
  });

  it("defers, never drops, quality and count marks written inside the cooldown", async () => {
    const port = env.DB_FRESHNESS.getByName(crypto.randomUUID());
    await runInDurableObject(port, async (instance) => {
      let now = 1_800_000_000_000;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        const dirtyOf = async (key: string) =>
          (await instance.readObservabilitySnapshot(key))?.dirty;
        const nearlyCool = new Date(now - 59_700).toISOString();
        await instance.writeObservabilitySnapshot(
          "quality",
          1,
          "{}",
          nearlyCool,
        );
        await instance.writeObservabilitySnapshot(
          "dashboard-counts",
          1,
          "{}",
          nearlyCool,
        );
        await instance.publishChanges({ product: ["PRD-A3F2"] });
        expect(await dirtyOf("quality")).toBe(0);
        expect(await dirtyOf("dashboard-counts")).toBe(0);
        now += 600;
        expect(await dirtyOf("quality")).toBe(1);
        expect(await dirtyOf("dashboard-counts")).toBe(1);
      } finally {
        nowSpy.mockRestore();
      }
    });
  });
});
