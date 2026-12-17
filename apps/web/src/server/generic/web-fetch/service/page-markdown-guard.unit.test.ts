import type { ProductFetchPageMarkdownOut } from "@cubby/schemas/product";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  boundedPageMarkdownFetch,
  createPageMarkdownCache,
} from "./page-markdown-guard";

// Synthetic hosts only.
const okPage = (url: string): ProductFetchPageMarkdownOut => ({
  outcome: "ok",
  url,
  finalUrl: url,
  title: "Synthetic Kettle",
  markdown: "# Synthetic Kettle",
  truncated: false,
  source: "fetch",
  status: 200,
  browserMsUsed: null,
});

const blocked = (url: string): ProductFetchPageMarkdownOut => ({
  outcome: "unavailable",
  reason: "bot_blocked",
  url,
  finalUrl: url,
  status: 403,
  detail: "synthetic block",
  nextAction: "use_signed_in_chrome",
  browserFallbackAttempted: true,
});

type Options = {
  useBrowserFallback?: boolean;
  directTimeoutMs?: number;
  browserTimeoutMs?: number;
};

const setup = () => {
  let clock = 50_000;
  const now = () => clock;
  const cache = createPageMarkdownCache(now);
  return {
    now,
    cache,
    advance: (ms: number) => {
      clock += ms;
    },
  };
};

describe("bounded page-markdown fetch", () => {
  it("shares one fetch between concurrent reads of the same page", async () => {
    const { now, cache } = setup();
    const fetchMarkdown = vi.fn(async (url: string, _options?: Options) =>
      okPage(url),
    );
    const read = () =>
      boundedPageMarkdownFetch(fetchMarkdown, { now, cache })(
        "https://shop.example.com/kettle#reviews",
      );

    const pages = await Promise.all([read(), read(), read()]);

    expect(fetchMarkdown).toHaveBeenCalledTimes(1);
    expect(pages.map((page) => page.outcome)).toEqual(["ok", "ok", "ok"]);
  });

  it("serves a public page from the cache within its TTL, then fetches again", async () => {
    const { now, cache, advance } = setup();
    const fetchMarkdown = vi.fn(async (url: string, _options?: Options) =>
      okPage(url),
    );
    const read = () =>
      boundedPageMarkdownFetch(fetchMarkdown, { now, cache })(
        "https://shop.example.com/kettle",
      );

    await read();
    advance(9 * 60_000);
    await read();
    expect(fetchMarkdown).toHaveBeenCalledTimes(1);

    advance(60_000);
    await read();
    expect(fetchMarkdown).toHaveBeenCalledTimes(2);
  });

  it("keys the cache by the options that shape the answer", async () => {
    const { now, cache } = setup();
    const fetchMarkdown = vi.fn(async (url: string, _options?: Options) =>
      okPage(url),
    );
    const fetcher = boundedPageMarkdownFetch(fetchMarkdown, { now, cache });
    await fetcher("https://shop.example.com/kettle");
    await fetcher("https://shop.example.com/kettle", {
      useBrowserFallback: false,
    });
    expect(fetchMarkdown).toHaveBeenCalledTimes(2);
  });

  it.each([
    "https://shop.example.com/kettle?token=synthetic-value",
    "https://shop.example.com/kettle?session=abc",
    "https://shop.example.com/kettle?utm_source=synthetic",
    "https://shop.example.com/orders/a1b2c3d4e5f6a7b8c9d0e1f2",
  ])("never caches a tokenized address (%s)", async (url) => {
    const { now, cache } = setup();
    const fetchMarkdown = vi.fn(async (page: string, _options?: Options) =>
      okPage(page),
    );
    await boundedPageMarkdownFetch(fetchMarkdown, { now, cache })(url);
    await boundedPageMarkdownFetch(fetchMarkdown, { now, cache })(url);
    expect(fetchMarkdown).toHaveBeenCalledTimes(2);
  });

  it("refuses a credentialed address before any fetch", async () => {
    const { now, cache } = setup();
    const fetchMarkdown = vi.fn(async (page: string, _options?: Options) =>
      okPage(page),
    );
    await expect(
      boundedPageMarkdownFetch(fetchMarkdown, { now, cache })(
        "https://member:pass@shop.example.com/kettle",
      ),
    ).rejects.toMatchObject({ code: "blocked-url" });
    expect(fetchMarkdown).not.toHaveBeenCalled();
  });

  it("never caches an unavailable page", async () => {
    const { now, cache } = setup();
    const fetchMarkdown = vi.fn(async (url: string, _options?: Options) =>
      blocked(url),
    );
    const url = "https://shop.example.com/kettle";
    await boundedPageMarkdownFetch(fetchMarkdown, { now, cache })(url);
    await boundedPageMarkdownFetch(fetchMarkdown, { now, cache })(url);
    expect(fetchMarkdown).toHaveBeenCalledTimes(2);
  });

  it("splits what is left between the tiers for a later candidate and skips once it is spent", async () => {
    const { now, cache, advance } = setup();
    const seen: (Options | undefined)[] = [];
    const fetchMarkdown = vi.fn(async (url: string, options?: Options) => {
      seen.push(options);
      advance(4_200);
      return blocked(url);
    });
    const fetcher = boundedPageMarkdownFetch(fetchMarkdown, {
      now,
      cache,
      wallMs: 9_500,
    });

    await fetcher("https://a.example.com/kettle", { useBrowserFallback: true });
    await fetcher("https://b.example.com/kettle", { useBrowserFallback: true });
    const skipped = await fetcher("https://c.example.com/kettle");

    // The first candidate runs on the gateway's own shared budget.
    expect(seen[0]).toEqual({
      useBrowserFallback: true,
      signal: expect.any(AbortSignal),
    });
    // 5.3s left: direct keeps the browser's 3s minimum, the browser gets the rest.
    expect(seen[1]).toEqual({
      useBrowserFallback: true,
      directTimeoutMs: 2_300,
      browserTimeoutMs: 3_000,
      signal: expect.any(AbortSignal),
    });
    expect(fetchMarkdown).toHaveBeenCalledTimes(2);
    expect(skipped).toMatchObject({
      outcome: "unavailable",
      reason: "timeout",
      nextAction: "retry_later",
    });
  });
});
