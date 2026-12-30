import type {
  WebFetchAttemptInput,
  WebFetchBudgetDecision,
  WebFetchHostCooldown,
} from "@cubby/schemas/web-fetch";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { WebFetchEgressClient } from "../repo/egress-client";
import type { BrowserRunBinding } from "./browser-run";
import { EphemeralCookieJar } from "./cookie-jar";
import { fetchWebResource, traceRedirects } from "./gateway";
import {
  extractHtmlStructuredMetadata,
  htmlToReadableMarkdown,
} from "./readable-markdown";
import { isUntokenizedUrl, redactPreview, redactWebUrl } from "./redact";

// Synthetic hosts and tokens only.
const READABLE_HTML = `<!doctype html><html><head><title>Synthetic Kettle</title></head>
<body><main><h1>Synthetic Kettle</h1><p>A synthetic stovetop kettle with a whistle, a 1.7 litre body and a stay-cool handle for everyday tea.</p></main></body></html>`;

it("keeps readable text around malformed numeric HTML reference values", () => {
  expect(
    htmlToReadableMarkdown(
      "<title>Kettle &#x110000; &#1114112; &#x1f6b2;</title>",
    ).title,
  ).toBe("Kettle � � 🚲");
});

it("preserves the entire canonical URL in structured metadata", () => {
  const url = `https://example.com/${"a".repeat(550)}?product=blue`;
  expect(
    extractHtmlStructuredMetadata(`<link rel="canonical" href="${url}">`)
      .canonicalUrl,
  ).toBe(url);
});

const html = (body: string, init: ResponseInit = {}) => {
  const headers = new Headers(init.headers);
  if (!headers.has("content-type"))
    headers.set("content-type", "text/html; charset=utf-8");
  return new Response(body, {
    status: 200,
    ...init,
    headers,
  });
};

const browserMock = (content: string, finalUrl: string, status = 200) => {
  const quickAction = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          success: true,
          result: content,
          meta: { status, title: "Rendered", finalUrl },
        }),
        { headers: { "content-type": "application/json" } },
      ),
  );
  // SAFETY: test double implements the single `quickAction` method the gateway calls.
  return {
    binding: { quickAction } as unknown as BrowserRunBinding,
    quickAction,
  };
};

const egressMock = (
  overrides: {
    cooldown?: WebFetchHostCooldown | null;
    budget?: Partial<WebFetchBudgetDecision>;
  } = {},
) => {
  const recorded: WebFetchAttemptInput[] = [];
  const egress = {
    recordAttempt: vi.fn(async (input: WebFetchAttemptInput) => {
      recorded.push(input);
      return {
        id: `attempt-${recorded.length}`,
        createdAt: "2026-01-02T03:04:05.000Z",
      };
    }),
    checkAndReserveBrowserBudget: vi.fn(async () => ({
      day: "2026-01-02",
      calls: 1,
      browserMs: 0,
      callLimit: 150,
      browserMsLimit: 600_000,
      allowed: true,
      bypassed: false,
      ...overrides.budget,
    })),
    getHostCooldown: vi.fn(async () => overrides.cooldown ?? null),
    setHostCooldown: vi.fn(async () => undefined),
    listAttempts: vi.fn(async () => []),
    getAttempt: vi.fn(async () => null),
    getSummary: vi.fn(),
  } satisfies WebFetchEgressClient;
  return { egress, recorded };
};

describe("cookie jar", () => {
  it("replays cookies within one registrable domain only", () => {
    const jar = new EphemeralCookieJar();
    jar.store(new URL("https://auth.example.test/login"), [
      "sid=s1; Path=/; HttpOnly",
      "leak=1; Domain=other.example",
    ]);
    expect(jar.header(new URL("https://shop.example.test/orders"))).toBe(
      "sid=s1",
    );
    expect(jar.header(new URL("https://example.org/"))).toBeNull();
    jar.store(new URL("https://shop.example.test/"), ["sid=; Max-Age=0"]);
    expect(jar.header(new URL("https://shop.example.test/"))).toBeNull();
  });

  it("carries a session cookie across a same-site redirect and records every hop", async () => {
    const seenCookies: (string | null)[] = [];
    const fetcher = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        seenCookies.push(new Headers(init?.headers).get("cookie"));
        if (url.pathname === "/orders/authenticate")
          return new Response(null, {
            status: 302,
            headers: {
              location: "https://status.example.test/orders/view",
              "set-cookie": "session=synthetic-1; Path=/",
            },
          });
        if (url.hostname === "status.example.test")
          return new Response(null, {
            status: 302,
            headers: { location: "https://cdn.example.org/page" },
          });
        return html(READABLE_HTML);
      },
    );
    const { egress, recorded } = egressMock();

    const result = await fetchWebResource(
      {
        url: "https://shop.example.test/orders/authenticate?key=synthetic-key",
        caller: "tracking_page",
        useBrowser: false,
      },
      { fetcher, egress, browser: null },
    );

    expect(result.outcome).toBe("ok");
    expect(seenCookies).toEqual([null, "session=synthetic-1", null]);
    expect(result.redirects).toEqual([
      { host: "shop.example.test", status: 302, setCookie: true },
      { host: "status.example.test", status: 302, setCookie: false },
      { host: "cdn.example.org", status: 200, setCookie: false },
    ]);
    expect(recorded[0]?.requestedUrl).toBe(
      "https://shop.example.test/orders/authenticate?key=%E2%80%A6",
    );
    // A tokenized URL is never kept as a replay target.
    expect(recorded[0]?.replayTarget).toBeNull();
    expect(result.attempt?.id).toBe("attempt-1");
  });
});

describe("semantic escalation", () => {
  it("records pre-cancelled requests without an upstream tier", async () => {
    const { egress, recorded } = egressMock();
    const fetcher = vi.fn(async () => html(READABLE_HTML));
    await fetchWebResource(
      {
        url: "https://shop.example.test/kettle",
        caller: "product_enrichment",
        useBrowser: false,
        signal: AbortSignal.abort(),
      },
      { fetcher, egress, browser: null },
    );

    expect(fetcher).not.toHaveBeenCalled();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ httpStatus: null, tiers: [] });
  });

  it.each([
    "challenge",
    "iframe",
    "forbidden",
    "missing budget",
    "spent budget",
  ])("does not render a citation on %s", async (reason) => {
    const url = "https://shop.example.test/kettle";
    const browser = browserMock(READABLE_HTML, url);
    const { egress } = egressMock({
      budget: { allowed: reason !== "spent budget" },
    });
    const fetchResponse = vi.fn(async () =>
      html(
        `<title>${reason === "challenge" ? "Verify you are human" : "Shop"}</title>${reason === "iframe" ? '<iframe src="/challenge"></iframe>' : ""}<script src="/store.js"></script>`,
        { status: reason === "forbidden" ? 403 : 200 },
      ),
    );
    await fetchWebResource(
      { url, caller: "product_enrichment", useBrowser: "js_shell" },
      {
        fetchResponse,
        browser: browser.binding,
        egress: reason === "missing budget" ? null : egress,
      },
    );
    expect(browser.quickAction).not.toHaveBeenCalled();
  });
  it.each([
    {},
    { finalUrl: "https://shop.example.test/account" },
    { finalUrl: "https://shop.example.test/kettle", redirectChain: [] },
  ])(
    "discards unconfirmed navigation before logging rendered content",
    async (meta) => {
      const url = "https://shop.example.test/kettle";
      const { egress, recorded } = egressMock();
      const browser = browserMock("", url);
      browser.quickAction.mockResolvedValue(
        Response.json({
          success: true,
          meta: { status: 200, ...meta },
          result: {
            accessibilityTree: { role: "StaticText", name: "UNRELATED_TEXT" },
          },
        }),
      );
      await fetchWebResource(
        { url, caller: "product_enrichment", useBrowser: "js_shell" },
        {
          fetchResponse: async () =>
            html('<title>Kettle</title><script src="/store.js"></script>'),
          browser: browser.binding,
          egress,
        },
      );
      expect(browser.quickAction).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(recorded)).not.toContain("UNRELATED_TEXT");
      expect(recorded[0]?.outcome).not.toBe("ok");
    },
  );
  it("escalates readable direct HTML that fails the caller's check to Browser Run", async () => {
    const fetchResponse = vi.fn(async () => html(READABLE_HTML));
    const browser = browserMock(
      "# Synthetic Kettle\n\nStatus: Delivered",
      "https://shop.example.test/kettle",
    );
    const { egress, recorded } = egressMock();

    const result = await fetchWebResource(
      {
        url: "https://shop.example.test/kettle",
        caller: "product_enrichment",
        accept: (document) =>
          /Status:/u.test(document.markdown)
            ? { accepted: true }
            : { accepted: false, reason: "no status line" },
      },
      { fetchResponse, browser: browser.binding, egress },
    );

    expect(result.outcome).toBe("ok");
    expect(result.document?.tier).toBe("browser_run");
    expect(browser.quickAction).toHaveBeenCalledTimes(1);
    expect(
      recorded[0]?.tiers.map((tier) => [tier.tier, tier.rejectReason]),
    ).toEqual([
      ["direct_http", "no status line"],
      ["browser_run", null],
    ]);
    expect(egress.checkAndReserveBrowserBudget).toHaveBeenCalledWith({
      bypassBudget: false,
    });
  });

  it("stops without the browser when the check refuses escalation", async () => {
    const fetchResponse = vi.fn(async () =>
      html('<form><input type="password" name="p"></form>'),
    );
    const browser = browserMock("", "https://shop.example.test/");
    const result = await fetchWebResource(
      {
        url: "https://shop.example.test/account",
        caller: "tracking_page",
        accept: () => ({
          accepted: false,
          escalate: false,
          outcome: "auth_wall",
          reason: "shows a sign-in form",
        }),
      },
      { fetchResponse, browser: browser.binding, egress: null },
    );
    expect(result.outcome).toBe("auth_wall");
    expect(browser.quickAction).not.toHaveBeenCalled();
  });

  it("starts browser-first SPA portals in the browser", async () => {
    const fetchResponse = vi.fn(async () => html(READABLE_HTML));
    const browser = browserMock(
      "# Package arriving\n\nArriving Tuesday",
      "https://track.amazon.com/tracking/SYNTHETIC0000000001",
    );
    const result = await fetchWebResource(
      {
        url: "https://track.amazon.com/tracking/SYNTHETIC0000000001",
        caller: "tracking_page",
      },
      { fetchResponse, browser: browser.binding, egress: null },
    );
    expect(result.outcome).toBe("ok");
    expect(fetchResponse).not.toHaveBeenCalled();
    expect(result.tiers.map((tier) => tier.tier)).toEqual(["browser_run"]);
  });

  it("records the rendered HTTP status for a browser-first refusal", async () => {
    const url = "https://track.amazon.com/tracking/SYNTHETIC0000000001";
    const browser = browserMock("Missing package", url, 404);
    const { egress, recorded } = egressMock();

    const result = await fetchWebResource(
      { url, caller: "tracking_page" },
      { browser: browser.binding, egress },
    );

    expect(result.httpStatus).toBe(404);
    expect(recorded[0]?.httpStatus).toBe(404);
  });

  it("never sends a refusing carrier site to Browser Run", async () => {
    const fetchResponse = vi.fn(async () =>
      html("Access Denied", { status: 403 }),
    );
    const browser = browserMock("# ok", "https://www.ups.com/track");
    const result = await fetchWebResource(
      { url: "https://www.ups.com/track?tracknum=1", caller: "tracking_page" },
      { fetchResponse, browser: browser.binding, egress: null },
    );
    expect(result.outcome).toBe("bot_blocked");
    expect(browser.quickAction).not.toHaveBeenCalled();
  });

  it("answers budget_exceeded once the daily browser budget is spent", async () => {
    const fetchResponse = vi.fn(async () => html("Blocked", { status: 403 }));
    const browser = browserMock("# ok", "https://shop.example.test/");
    const { egress } = egressMock({ budget: { allowed: false, calls: 150 } });
    const result = await fetchWebResource(
      { url: "https://shop.example.test/item", caller: "product_enrichment" },
      { fetchResponse, browser: browser.binding, egress },
    );
    expect(result.outcome).toBe("budget_exceeded");
    expect(browser.quickAction).not.toHaveBeenCalled();
  });

  it("cools a host down after a 429 and skips it while cooling", async () => {
    const fetchResponse = vi.fn(async () => html("Slow down", { status: 429 }));
    const { egress } = egressMock();
    await fetchWebResource(
      { url: "https://shop.example.test/a", caller: "product_enrichment" },
      { fetchResponse, browser: null, egress },
    );
    expect(egress.setHostCooldown).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "shop.example.test",
        reason: "HTTP 429",
      }),
    );

    const cooling = egressMock({
      cooldown: {
        host: "shop.example.test",
        untilMs: Date.now() + 60_000,
        reason: "HTTP 429",
      },
    });
    const skipped = await fetchWebResource(
      { url: "https://shop.example.test/b", caller: "product_enrichment" },
      { fetchResponse, browser: null, egress: cooling.egress },
    );
    expect(skipped.outcome).toBe("bot_blocked");
    expect(fetchResponse).toHaveBeenCalledTimes(1);

    // An admin probe ignores the cooldown.
    const probe = await fetchWebResource(
      {
        url: "https://shop.example.test/b",
        caller: "admin_test",
        bypassBudget: true,
      },
      {
        fetchResponse: vi.fn(async () => html(READABLE_HTML)),
        browser: null,
        egress: cooling.egress,
      },
    );
    expect(probe.outcome).toBe("ok");
  });
});

describe("wall-clock budget", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives Browser Run only what the direct tier left of the shared budget", async () => {
    vi.useFakeTimers();
    const fetchResponse = vi.fn(async () => {
      vi.advanceTimersByTime(2_000);
      return html("Blocked", { status: 403 });
    });
    const browser = browserMock(
      "# Synthetic Kettle\n\nA rendered synthetic page.",
      "https://shop.example.test/kettle",
    );

    const result = await fetchWebResource(
      { url: "https://shop.example.test/kettle", caller: "product_enrichment" },
      { fetchResponse, browser: browser.binding, egress: null },
    );

    expect(result.outcome).toBe("ok");
    // 9s budget, 3s held back for the browser.
    expect(fetchResponse).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        timeoutMs: 6_000,
        signal: expect.any(AbortSignal),
      }),
    );
    expect(browser.quickAction).toHaveBeenCalledWith(
      "markdown",
      expect.objectContaining({
        gotoOptions: expect.objectContaining({ timeout: 7_000 }),
        actionTimeout: 7_000,
      }),
    );
  });

  it("skips Browser Run when too little of the budget remains", async () => {
    vi.useFakeTimers();
    const fetchResponse = vi.fn(async () => {
      vi.advanceTimersByTime(6_500);
      throw new Error("The operation timed out");
    });
    const browser = browserMock("# ok", "https://shop.example.test/slow");

    const result = await fetchWebResource(
      { url: "https://shop.example.test/slow", caller: "product_enrichment" },
      { fetchResponse, browser: browser.binding, egress: null },
    );

    expect(result.outcome).toBe("timeout");
    expect(browser.quickAction).not.toHaveBeenCalled();
    expect(result.browser.attempted).toBe(false);
    expect(result.tiers.map((tier) => [tier.tier, tier.rejectReason])).toEqual([
      ["direct_http", "direct fetch failed: The operation timed out"],
      [
        "browser_run",
        "Browser Run skipped: 2500ms of the wall-clock budget left",
      ],
    ]);
  });

  it("aborts the in-flight direct request when the budget runs out", async () => {
    vi.useFakeTimers();
    let seen: AbortSignal | undefined;
    const fetchResponse = vi.fn(
      (_url: string | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          seen = init?.signal ?? undefined;
          // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- relays the abort reason unchanged
          seen?.addEventListener("abort", () => reject(seen?.reason), {
            once: true,
          });
        }),
    );
    const browser = browserMock("# ok", "https://shop.example.test/hang");

    const pending = fetchWebResource(
      {
        url: "https://shop.example.test/hang",
        caller: "product_enrichment",
        wallTimeoutMs: 4_000,
      },
      { fetchResponse, browser: browser.binding, egress: null },
    );
    await vi.advanceTimersByTimeAsync(4_000);
    const result = await pending;

    expect(seen?.aborted).toBe(true);
    expect(result.outcome).toBe("timeout");
    expect(browser.quickAction).not.toHaveBeenCalled();
  });

  it("cuts Browser Run short at the deadline", async () => {
    vi.useFakeTimers();
    const fetchResponse = vi.fn(async () => html("Blocked", { status: 403 }));
    const quickAction = vi.fn(() => new Promise<Response>(() => undefined));
    // SAFETY: test double implements the single `quickAction` method the gateway calls.
    const binding = { quickAction } as unknown as BrowserRunBinding;

    const pending = fetchWebResource(
      { url: "https://shop.example.test/stuck", caller: "product_enrichment" },
      { fetchResponse, browser: binding, egress: null },
    );
    await vi.advanceTimersByTimeAsync(9_000);
    const result = await pending;

    expect(quickAction).toHaveBeenCalledTimes(1);
    expect(result.outcome).toBe("timeout");
    expect(result.durationMs).toBeLessThanOrEqual(9_000);
  });

  it("leaves callers without a budget on their per-tier timeouts", async () => {
    const fetchResponse = vi.fn(async () => html(READABLE_HTML));
    await fetchWebResource(
      { url: "https://shop.example.test/page", caller: "tracking_page" },
      { fetchResponse, browser: null, egress: null },
    );
    expect(fetchResponse).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ timeoutMs: 10_000 }),
    );
  });
});

describe("redirect trace", () => {
  it("reports a body read failure without mistaking it for a missing redirect", async () => {
    const step = vi.fn(() => ({ kind: "stop" as const }));
    const trace = await traceRedirects(
      {
        url: new URL("https://wrapper.example.test/"),
        caller: "link_unwrap",
        maxHops: 1,
        timeoutMs: 1_000,
        step,
      },
      {
        egress: null,
        fetcher: async () =>
          html("", { headers: { "content-length": "65537" } }),
      },
    );
    expect(trace).toMatchObject({
      outcome: "failed",
      failedStatus: 200,
      failure: "External response exceeds 65536 bytes",
    });
    expect(step).not.toHaveBeenCalled();
  });

  it("stops on the first hop that leaves the wrapper and records it", async () => {
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input);
      return url.hostname === "click.example.test"
        ? new Response(null, {
            status: 302,
            headers: { location: "https://track.example.org/p/synthetic" },
          })
        : html(READABLE_HTML);
    });
    const { egress, recorded } = egressMock();
    const trace = await traceRedirects(
      {
        url: new URL(
          "https://click.example.test/ls/click?upn=SyntheticToken0000000001",
        ),
        caller: "link_unwrap",
        maxHops: 5,
        timeoutMs: 1_000,
        step: (next) =>
          next.hostname === "click.example.test"
            ? { kind: "follow" }
            : { kind: "stop" },
      },
      { fetcher, egress },
    );
    expect(trace.outcome).toBe("resolved");
    expect(trace.target?.toString()).toBe(
      "https://track.example.org/p/synthetic",
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(recorded[0]?.caller).toBe("link_unwrap");
    expect(recorded[0]?.requestedUrl).not.toContain("SyntheticToken0000000001");
  });
});

describe("redaction", () => {
  it("masks secret query values and opaque path tokens", () => {
    expect(
      redactWebUrl(
        "https://user:pw@shop.example.test/orders/a1b2c3d4e5f6a7b8c9d0e1f2/status?key=abc&page=2#frag",
      ),
    ).toBe(
      "https://shop.example.test/orders/%E2%80%A6e1f2/status?key=%E2%80%A6&page=2",
    );
    expect(
      isUntokenizedUrl("https://shop.example.test/products/synthetic-kettle"),
    ).toBe(true);
    expect(isUntokenizedUrl("https://shop.example.test/orders?token=abc")).toBe(
      false,
    );
    expect(
      redactPreview(
        "See https://shop.example.test/o?sig=xyz and 0123456789abcdef0123456789abcdef.",
        200,
      ),
    ).toBe("See https://shop.example.test/o?sig=%E2%80%A6 and …cdef.");
  });
});
