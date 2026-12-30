import { describe, expect, it } from "vite-plus/test";

import {
  withHtmlNoCache,
  withRequestId,
  withResponseDiagnostics,
} from "./response-headers";

describe("withHtmlNoCache", () => {
  it("decorates HTML while preserving the streamed response metadata", async () => {
    const response = new Response("<html>healthy</html>", {
      status: 202,
      statusText: "Rendered",
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Set-Cookie": "session=abc; HttpOnly",
        "X-Cubby": "preserved",
      },
    });

    const decorated = withHtmlNoCache(response);

    expect(decorated.status).toBe(202);
    expect(decorated.statusText).toBe("Rendered");
    expect(decorated.headers.get("cache-control")).toBe(
      "private, no-cache, must-revalidate",
    );
    expect(decorated.headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
    expect(decorated.headers.get("set-cookie")).toBe("session=abc; HttpOnly");
    expect(decorated.headers.get("x-cubby")).toBe("preserved");
    expect(await decorated.text()).toBe("<html>healthy</html>");
  });

  it("returns non-HTML responses unchanged", () => {
    const response = Response.json({ ok: true }, { status: 201 });
    expect(withHtmlNoCache(response)).toBe(response);
    expect(response.headers.get("cache-control")).toBeNull();
  });

  it("adds a correlation id to a non-HTML server-function response", async () => {
    const response = Response.json({ ok: true }, { status: 201 });
    const decorated = withRequestId(response, "ray-start-test");

    expect(decorated).not.toBe(response);
    expect(decorated.headers.get("x-request-id")).toBe("ray-start-test");
    expect(await decorated.json()).toEqual({ ok: true });
  });

  it("adds canary correlation, worker identity, and schema diagnostics without reading the body", async () => {
    const response = Response.json({ ok: true });
    const decorated = withResponseDiagnostics(response, {
      requestId: "ray-canary-test",
      workerName: "cubby",
      workerVersion: "worker-version-test",
    });

    expect(decorated.headers.get("x-request-id")).toBe("ray-canary-test");
    expect(decorated.headers.get("x-cubby-worker")).toBe("cubby");
    expect(decorated.headers.get("x-cubby-worker-version")).toBe(
      "worker-version-test",
    );
    expect(decorated.headers.get("x-cubby-telemetry-schema")).toBe("1");
    expect(await decorated.json()).toEqual({ ok: true });
  });

  it("preserves upstream worker identity and version on forwarded responses", async () => {
    const upstream = Response.json(
      { ok: true },
      {
        headers: {
          "x-cubby-worker": "cubby-upstream",
          "x-cubby-worker-version": "upstream-version-1",
        },
      },
    );
    const decorated = withResponseDiagnostics(upstream, {
      requestId: "ray-forward-test",
      workerName: "cubby",
      workerVersion: "web-version-2",
    });

    expect(decorated.headers.get("x-cubby-worker")).toBe("cubby-upstream");
    expect(decorated.headers.get("x-cubby-worker-version")).toBe(
      "upstream-version-1",
    );
    expect(decorated.headers.get("x-request-id")).toBe("ray-forward-test");
    expect(await decorated.json()).toEqual({ ok: true });
  });

  it("preserves Cloudflare WebSocket upgrade responses verbatim", () => {
    const upgrade = new Response();
    Object.defineProperties(upgrade, {
      status: { value: 101 },
      webSocket: { value: {} },
    });
    expect(
      withResponseDiagnostics(upgrade, {
        requestId: "ray-upgrade-test",
        workerVersion: "worker-version-test",
      }),
    ).toBe(upgrade);
  });
});
