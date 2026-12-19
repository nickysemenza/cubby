import type { WebSocket as WorkerSocket } from "@cloudflare/workers-types";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";

import { PINNED_CHROME_EXTENSION_ORIGIN as origin } from "./capture-origin";
import { sessionTokenHash } from "./doorbell-session-cache";

it("exchanges a cached session for a single Capture upgrade and delivers the owner's ring", async () => {
  // This pool is unreachable. A cached subscription needs no database.
  vi.stubEnv("DATABASE_URL", "postgres://unused@127.0.0.1:1/unused");
  // Earlier workers tests (e.g. agent-host alarm) may have cached a rejected
  // `~/server/db` module evaluation without `DATABASE_URL`; reset first so
  // `setCfEnv` and `handleDoorbellUpgrade` share one fresh module graph.
  vi.resetModules();
  const { setCfEnv } = await import("~/server/cf-env");
  setCfEnv(env);
  try {
    const { handleDoorbellUpgrade } = await import("./doorbell");
    const userId = crypto.randomUUID();
    const token = crypto.randomUUID();
    const url = "https://cubby.example/api/doorbell?topic=capture.commands";
    await env.DB_FRESHNESS.getByName("household").putCachedDoorbellSession({
      tokenHash: await sessionTokenHash(token),
      userId,
      sessionId: crypto.randomUUID(),
      expiresAtMs: null,
      cachedUntilMs: Date.now() + 60_000,
    });
    const issued = await handleDoorbellUpgrade(
      new Request(url, {
        method: "POST",
        headers: { origin, cookie: "better-auth.session_token=" + token },
      }),
    );
    expect(issued.status).toBe(200);
    const { ticket } = (await issued.json()) as { ticket: string };
    const protocol = "cubby.capture." + ticket;
    const upgrade = () =>
      handleDoorbellUpgrade(
        new Request(url, {
          headers: {
            origin,
            upgrade: "websocket",
            "sec-websocket-protocol": protocol,
          },
        }),
      );
    const upgraded = await upgrade();
    expect(upgraded.status).toBe(101);
    expect(upgraded.headers.get("sec-websocket-protocol")).toBe(protocol);
    const socket = (upgraded as Response & { webSocket: WorkerSocket })
      .webSocket;
    const next = () =>
      new Promise<unknown>((resolve) =>
        socket.addEventListener(
          "message",
          (event) => resolve(JSON.parse(String(event.data))),
          { once: true },
        ),
      );
    const greeting = next();
    socket.accept();
    try {
      expect(await greeting).toMatchObject({
        type: "ready",
        topic: "capture.commands",
      });
      expect((await upgrade()).status).toBe(401);
      const signal = next();
      await env.DB_FRESHNESS.getByName(
        "capture:" + userId,
      ).notifyCaptureCommands();
      expect(await signal).toMatchObject({
        type: "ring",
        topic: "capture.commands",
      });
    } finally {
      socket.close();
    }
  } finally {
    vi.unstubAllEnvs();
    setCfEnv(undefined);
  }
});
