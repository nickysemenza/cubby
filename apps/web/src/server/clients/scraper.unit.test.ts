import type { BrowserRunCommonOptions } from "@cloudflare/workers-types";
import type { WScrapedRecipe } from "@cubby/recipebridge/html";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  ExternalFetchError,
  type ExternalFetchOptions,
} from "~/server/external-fetch";
import { extractHtmlStructuredMetadata } from "~/server/generic/web-fetch/service/readable-markdown";

import {
  type BrowserRunBinding,
  fetchPageMarkdownWithBrowserFallback,
  fetchRecipePageOrScrape,
} from "./scraper";

const SYNTHETIC_RECIPE_HTML = `<!doctype html>
<html>
  <head>
    <title>Synthetic Pan Bread</title>
    <script type="application/ld+json">
      {
        "@context": "https://schema.org",
        "@type": "Recipe",
        "name": "Synthetic Pan Bread",
        "recipeYield": "4 servings",
        "recipeIngredient": ["2 cups flour", "1 cup water"],
        "recipeInstructions": [
          { "@type": "HowToStep", "text": "Mix flour and water." },
          { "@type": "HowToStep", "text": "Bake until golden." }
        ]
      }
    </script>
  </head>
  <body><h1>Synthetic Pan Bread</h1></body>
</html>`;

const htmlResponse = (body: string, status = 200) =>
  new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });

const browserJsonResponse = (
  payload: unknown,
  options?: { status?: number; browserMsUsed?: number },
) =>
  new Response(JSON.stringify(payload), {
    status: options?.status ?? 200,
    headers: {
      "content-type": "application/json",
      ...(options?.browserMsUsed !== undefined
        ? { "X-Browser-Ms-Used": String(options.browserMsUsed) }
        : {}),
    },
  });

const createBrowserMock = (
  impl: (
    action: string,
    options: BrowserRunCommonOptions,
  ) => Promise<Response> | Response,
) => {
  const quickAction = vi.fn(async (action: string, options: unknown) =>
    impl(action, options as BrowserRunCommonOptions),
  );
  // SAFETY: test double implements the single `quickAction` method used by `BrowserRunBinding`.
  return {
    binding: { quickAction } as unknown as BrowserRunBinding,
    quickAction,
  };
};

describe("fetchRecipePageOrScrape", () => {
  it("uses fast direct fetch without calling Browser Run when JSON-LD is present", async () => {
    const fetchResponse = vi.fn(async () =>
      htmlResponse(SYNTHETIC_RECIPE_HTML),
    );
    const browser = createBrowserMock(() =>
      browserJsonResponse({ success: true, result: "" }),
    );

    const outcome = await fetchRecipePageOrScrape(
      "https://recipes.example.test/pan-bread",
      { fetchResponse, browser: browser.binding },
    );

    expect(outcome.kind).toBe("scraped");
    if (outcome.kind !== "scraped") return;
    expect(outcome.finalUrl).toBe("https://recipes.example.test/pan-bread");
    expect(outcome.recipe.meta.title).toBe("Synthetic Pan Bread");
    expect(outcome.recipe.sections[0]?.ingredients).toEqual([
      "2 cups flour",
      "1 cup water",
    ]);
    expect(fetchResponse).toHaveBeenCalledTimes(1);
    expect(browser.quickAction).not.toHaveBeenCalled();
  });

  it.each([403, 429])(
    "falls back to Browser Run /content when direct fetch returns HTTP %i",
    async (status) => {
      const fetchResponse = vi.fn(async () => htmlResponse("Blocked", status));
      const browser = createBrowserMock(() =>
        browserJsonResponse(
          {
            success: true,
            result: SYNTHETIC_RECIPE_HTML,
            meta: {
              status: 200,
              title: "Synthetic Pan Bread",
              finalUrl: "https://recipes.example.test/pan-bread",
            },
          },
          { browserMsUsed: 1420 },
        ),
      );

      const outcome = await fetchRecipePageOrScrape(
        "https://recipes.example.test/pan-bread",
        { fetchResponse, browser: browser.binding },
      );

      expect(outcome.kind).toBe("scraped");
      if (outcome.kind !== "scraped") return;
      expect(outcome.recipe.meta.title).toBe("Synthetic Pan Bread");
      expect(browser.quickAction).toHaveBeenCalledTimes(1);
      expect(browser.quickAction).toHaveBeenCalledWith(
        "content",
        expect.objectContaining({
          url: "https://recipes.example.test/pan-bread",
          gotoOptions: expect.objectContaining({ waitUntil: "networkidle2" }),
          rejectResourceTypes: ["image", "media", "font", "stylesheet"],
        }),
      );
    },
  );

  it("falls back to Browser Run when the direct fetch fails at the network layer", async () => {
    const fetchResponse = vi.fn(async () => {
      throw new TypeError("Network connection lost.");
    });
    const browser = createBrowserMock(() =>
      browserJsonResponse({
        success: true,
        result: SYNTHETIC_RECIPE_HTML,
        meta: { status: 200, finalUrl: "https://recipes.example.test/tarpit" },
      }),
    );

    const outcome = await fetchRecipePageOrScrape(
      "https://recipes.example.test/tarpit",
      { fetchResponse, browser: browser.binding },
    );

    expect(outcome.kind).toBe("scraped");
    if (outcome.kind !== "scraped") return;
    expect(outcome.recipe.meta.title).toBe("Synthetic Pan Bread");
    expect(outcome.finalUrl).toBe("https://recipes.example.test/tarpit");
    expect(browser.quickAction).toHaveBeenCalledTimes(1);
  });

  it("falls back to Browser Run when direct fetch returns HTML without recipe JSON-LD", async () => {
    const fetchResponse = vi.fn(async () =>
      htmlResponse("<html><body><div id='app'>Loading...</div></body></html>"),
    );
    const browser = createBrowserMock(() =>
      browserJsonResponse({
        success: true,
        result: SYNTHETIC_RECIPE_HTML,
        meta: {
          status: 200,
          title: "Synthetic Pan Bread",
          finalUrl: "https://recipes.example.test/pan-bread",
        },
      }),
    );

    const outcome = await fetchRecipePageOrScrape(
      "https://recipes.example.test/pan-bread",
      { fetchResponse, browser: browser.binding },
    );

    expect(outcome.kind).toBe("scraped");
    if (outcome.kind !== "scraped") return;
    expect(outcome.recipe.meta.title).toBe("Synthetic Pan Bread");
    expect(browser.quickAction).toHaveBeenCalledTimes(1);
  });

  it("falls back to Browser Run when parsed direct HTML has no usable ingredients or instructions", async () => {
    const emptyScraped: WScrapedRecipe = {
      name: "Shell",
      url: "https://recipes.example.test/pan-bread",
      sections: [{ name: "", ingredients: [], instructions: [] }],
      equipment: [],
    };
    const usableScraped: WScrapedRecipe = {
      name: "Rendered Bread",
      url: "https://recipes.example.test/pan-bread",
      sections: [
        {
          name: "",
          ingredients: ["1 cup flour"],
          instructions: ["Bake it."],
        },
      ],
      equipment: [],
    };
    const parseRecipe = vi
      .fn()
      .mockReturnValueOnce(emptyScraped)
      .mockReturnValueOnce(usableScraped);
    const fetchResponse = vi.fn(async () =>
      htmlResponse("<html><body>Shell</body></html>"),
    );
    const browser = createBrowserMock(() =>
      browserJsonResponse({
        success: true,
        result: "<html><body>Rendered</body></html>",
        meta: { status: 200, title: "Rendered Bread" },
      }),
    );

    const outcome = await fetchRecipePageOrScrape(
      "https://recipes.example.test/pan-bread",
      { fetchResponse, browser: browser.binding, parseRecipe },
    );

    expect(outcome.kind).toBe("scraped");
    if (outcome.kind !== "scraped") return;
    expect(outcome.recipe.meta.title).toBe("Rendered Bread");
    expect(browser.quickAction).toHaveBeenCalledTimes(1);
  });

  it("does not invoke Browser Run on non-bot-block HTTP errors like 404", async () => {
    const fetchResponse = vi.fn(async () => htmlResponse("Not Found", 404));
    const browser = createBrowserMock(() =>
      browserJsonResponse({ success: true, result: SYNTHETIC_RECIPE_HTML }),
    );

    await expect(
      fetchRecipePageOrScrape("https://recipes.example.test/missing", {
        fetchResponse,
        browser: browser.binding,
      }),
    ).rejects.toThrow("Recipe source returned 404");

    expect(browser.quickAction).not.toHaveBeenCalled();
  });

  it.each([
    "http://127.0.0.1/recipe",
    "http://localhost:8787/recipe",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.1/internal",
    "http://[::1]/recipe",
    "file:///etc/passwd",
    "https://user:pass@recipes.example.test/recipe",
  ])("rejects SSRF URL %s before calling fetch or Browser Run", async (url) => {
    const fetchResponse = vi.fn(async () =>
      htmlResponse(SYNTHETIC_RECIPE_HTML),
    );
    const browser = createBrowserMock(() =>
      browserJsonResponse({ success: true, result: SYNTHETIC_RECIPE_HTML }),
    );

    await expect(
      fetchRecipePageOrScrape(url, { fetchResponse, browser: browser.binding }),
    ).rejects.toMatchObject({
      name: ExternalFetchError.name,
      code: "blocked-url",
    });

    expect(fetchResponse).not.toHaveBeenCalled();
    expect(browser.quickAction).not.toHaveBeenCalled();
  });

  it("rejects Browser Run results whose meta.finalUrl redirected to a private host", async () => {
    const fetchResponse = vi.fn(async () => htmlResponse("Blocked", 403));
    const browser = createBrowserMock(() =>
      browserJsonResponse({
        success: true,
        result: SYNTHETIC_RECIPE_HTML,
        meta: {
          status: 200,
          title: "Internal",
          finalUrl: "http://127.0.0.1/internal-recipe",
        },
      }),
    );

    await expect(
      fetchRecipePageOrScrape("https://recipes.example.test/redirect", {
        fetchResponse,
        browser: browser.binding,
      }),
    ).rejects.toMatchObject({
      name: ExternalFetchError.name,
      code: "blocked-url",
    });
  });

  it("surfaces both direct and Browser Run diagnostics and manual HTML paste guidance when both fail", async () => {
    const fetchResponse = vi.fn(async () => htmlResponse("Blocked", 403));
    const browser = createBrowserMock((action) =>
      action === "markdown"
        ? browserJsonResponse({
            success: false,
            errors: [{ message: "Synthetic markdown failure" }],
          })
        : browserJsonResponse(
            {
              success: true,
              result: "<html><body>Access Denied</body></html>",
              meta: { status: 403, title: "Access Denied" },
            },
            { status: 200 },
          ),
    );

    await expect(
      fetchRecipePageOrScrape(
        "https://recipes.example.test/blocked?token=secret",
        {
          fetchResponse,
          browser: browser.binding,
        },
      ),
    ).rejects.toThrow(
      /direct fetch failed \(HTTP 403\); Browser Run fallback failed \(rendered page returned HTTP 403\); markdown fallback failed \(.*Synthetic markdown failure.*\)\. Paste the page HTML manually\./u,
    );
  });

  it("enforces a bounded timeout on Browser Run fallback", async () => {
    const fetchResponse = vi.fn(async () => htmlResponse("Blocked", 403));
    const browser = createBrowserMock(
      () =>
        new Promise<Response>(() => {
          // Intentionally never settles to verify timeout enforcement.
        }),
    );

    await expect(
      fetchRecipePageOrScrape("https://recipes.example.test/slow", {
        fetchResponse,
        browser: browser.binding,
        browserTimeoutMs: 25,
      }),
    ).rejects.toThrow(/Browser Run content timed out after 25ms/u);
  });
});

describe("fetchPageMarkdownWithBrowserFallback", () => {
  it("converts direct HTML to Markdown without calling Browser Run when readable content is present", async () => {
    const productHtml = `<!doctype html>
      <html>
        <head><title>Synthetic Brass Funnel &amp; Strainer</title></head>
        <body>
          <script>window.__DATA__ = {};</script>
          <main>
            <h1>Synthetic Brass Funnel</h1>
            <p>Heavy-duty kitchen funnel with removable stainless mesh strainer for pantry refills and oil decanting.</p>
            <ul>
              <li>SKU: SYN-FUNNEL-42</li>
              <li>Capacity: 250 ml</li>
              <li>Material: Brushed 304 stainless steel and brass collar</li>
            </ul>
            <a href="https://shop.example.test/specs/funnel">Full specifications</a>
          </main>
        </body>
      </html>`;
    const fetchResponse = vi.fn(
      async (_url: string | URL, init?: ExternalFetchOptions) => {
        init?.onRedirect?.(new URL("https://shop.example.test/p/funnel"));
        return htmlResponse(productHtml);
      },
    );
    const browser = createBrowserMock(() =>
      browserJsonResponse({ success: true, result: "# Browser" }),
    );

    const result = await fetchPageMarkdownWithBrowserFallback(
      "https://shop.example.test/funnel",
      { fetchResponse, browser: browser.binding },
    );

    expect(result).toMatchObject({
      outcome: "ok",
      url: "https://shop.example.test/funnel",
      finalUrl: "https://shop.example.test/p/funnel",
      title: "Synthetic Brass Funnel & Strainer",
      source: "fetch",
      status: 200,
      truncated: false,
      browserMsUsed: null,
    });
    if (result.outcome !== "ok") return;
    expect(result.markdown).toContain("# Synthetic Brass Funnel");
    expect(result.markdown).toContain("- SKU: SYN-FUNNEL-42");
    expect(result.markdown).toContain(
      "[Full specifications](https://shop.example.test/specs/funnel)",
    );
    expect(browser.quickAction).not.toHaveBeenCalled();
  });

  it("returns direct text/markdown responses without invoking Browser Run", async () => {
    const fetchResponse = vi.fn(
      async () =>
        new Response("# Synthetic Product\n\nModel: SYN-100", {
          status: 200,
          headers: { "content-type": "text/markdown; charset=utf-8" },
        }),
    );
    const browser = createBrowserMock(() =>
      browserJsonResponse({ success: true, result: "# Browser" }),
    );

    const result = await fetchPageMarkdownWithBrowserFallback(
      "https://shop.example.test/p/syn-100",
      { fetchResponse, browser: browser.binding },
    );

    expect(result.outcome).toBe("ok");
    if (result.outcome !== "ok") return;
    expect(result.source).toBe("fetch");
    expect(result.markdown).toBe("# Synthetic Product\n\nModel: SYN-100");
    expect(browser.quickAction).not.toHaveBeenCalled();
  });

  it("falls back to Browser Run /markdown when direct fetch is blocked (403) or returns a JS-only shell", async () => {
    const fetchResponse = vi
      .fn()
      .mockResolvedValueOnce(htmlResponse("Forbidden", 403))
      .mockResolvedValueOnce(
        htmlResponse(
          "<html><head><title>Just a moment...</title></head><body><script src='/app.js'></script><p>Please enable JavaScript to view this page.</p></body></html>",
        ),
      );
    const browser = createBrowserMock(() =>
      browserJsonResponse(
        {
          success: true,
          result: "# Synthetic Mixer\n\nModel: MIX-900",
          meta: {
            status: 200,
            title: "Synthetic Mixer",
            finalUrl: "https://shop.example.test/p/mix-900",
          },
        },
        { browserMsUsed: 980 },
      ),
    );

    const blockedResult = await fetchPageMarkdownWithBrowserFallback(
      "https://shop.example.test/mix-900",
      { fetchResponse, browser: browser.binding },
    );
    const shellResult = await fetchPageMarkdownWithBrowserFallback(
      "https://shop.example.test/mix-900",
      { fetchResponse, browser: browser.binding },
    );

    expect(blockedResult).toEqual({
      outcome: "ok",
      url: "https://shop.example.test/mix-900",
      finalUrl: "https://shop.example.test/p/mix-900",
      title: "Synthetic Mixer",
      markdown: "# Synthetic Mixer\n\nModel: MIX-900",
      truncated: false,
      source: "browser_run",
      status: 200,
      browserMsUsed: 980,
    });
    expect(shellResult.outcome).toBe("ok");
    if (shellResult.outcome !== "ok") return;
    expect(shellResult.source).toBe("browser_run");
    expect(browser.quickAction).toHaveBeenCalledTimes(2);
    expect(browser.quickAction).toHaveBeenCalledWith(
      "markdown",
      expect.objectContaining({
        url: "https://shop.example.test/mix-900",
      }),
    );
  });

  it("returns typed unavailable outcomes for bot blocks, JS shells, HTTP errors, and timeouts without throwing", async () => {
    const fetchResponse = vi.fn(async () => htmlResponse("Too Many", 429));
    const browser = createBrowserMock(() =>
      browserJsonResponse(
        {
          success: false,
          errors: [{ message: "Navigation timeout", code: 2001 }],
        },
        { status: 422 },
      ),
    );

    const disabledFallback = await fetchPageMarkdownWithBrowserFallback(
      "https://shop.example.test/item",
      {
        fetchResponse,
        browser: browser.binding,
        useBrowserFallback: false,
      },
    );
    expect(disabledFallback).toMatchObject({
      outcome: "unavailable",
      reason: "bot_blocked",
      status: 429,
      nextAction: "use_signed_in_chrome",
      browserFallbackAttempted: false,
      detail: expect.stringMatching(/Browser Run fallback is disabled/u),
    });
    expect(browser.quickAction).not.toHaveBeenCalled();

    const timedOutFallback = await fetchPageMarkdownWithBrowserFallback(
      "https://shop.example.test/item",
      {
        fetchResponse,
        browser: browser.binding,
      },
    );
    expect(timedOutFallback).toMatchObject({
      outcome: "unavailable",
      reason: "timeout",
      status: 429,
      nextAction: "retry_later",
      browserFallbackAttempted: true,
      detail: expect.stringMatching(
        /direct fetch failed \(HTTP 429\); Browser Run fallback failed \(Browser Run markdown failed \(Navigation timeout\)\)/u,
      ),
    });

    const notFound = await fetchPageMarkdownWithBrowserFallback(
      "https://shop.example.test/missing",
      {
        fetchResponse: async () => htmlResponse("Not Found", 404),
        browser: browser.binding,
      },
    );
    expect(notFound).toMatchObject({
      outcome: "unavailable",
      reason: "http_error",
      status: 404,
      nextAction: "verify_url",
      browserFallbackAttempted: false,
    });

    const jsShell = await fetchPageMarkdownWithBrowserFallback(
      "https://shop.example.test/shell",
      {
        fetchResponse: async () =>
          htmlResponse(
            "<html><body><script src='/bundle.js'></script></body></html>",
          ),
        browser: null,
      },
    );
    expect(jsShell).toMatchObject({
      outcome: "unavailable",
      reason: "js_shell_or_empty",
      nextAction: "use_signed_in_chrome",
      browserFallbackAttempted: false,
    });
  });

  it("rejects SSRF URLs before calling fetch or Browser Run", async () => {
    const fetchResponse = vi.fn(async () => htmlResponse("ok"));
    const browser = createBrowserMock(() =>
      browserJsonResponse({ success: true, result: "# ok" }),
    );

    await expect(
      fetchPageMarkdownWithBrowserFallback("http://192.168.1.10/admin", {
        fetchResponse,
        browser: browser.binding,
      }),
    ).rejects.toMatchObject({
      name: ExternalFetchError.name,
      code: "blocked-url",
    });

    expect(fetchResponse).not.toHaveBeenCalled();
    expect(browser.quickAction).not.toHaveBeenCalled();
  });
});

const SYNTHETIC_HYDRATED_PRODUCT_HTML = `<!doctype html>
<html>
  <head>
    <title>Synthetic Trail Mug</title>
    <link rel="canonical" href="/products/trail-mug" />
    <meta property="og:title" content="Synthetic Trail Mug &amp; Lid" />
    <meta property="og:image" content="https://cdn.example.test/mug.jpg" />
    <meta name="og:description" content="A synthetic enamel mug." />
    <script type="application/ld+json">{ this is not json</script>
    <script type="application/ld+json">
      {
        "@context": "https://schema.org",
        "@graph": [
          { "@type": "BreadcrumbList", "itemListElement": [] },
          {
            "@type": "ProductGroup",
            "name": "Synthetic Trail Mug",
            "brand": { "@type": "Brand", "name": "Example Outfitters" },
            "productGroupID": "SYN-MUG",
            "image": ["/img/mug-main.jpg"],
            "hasVariant": [
              {
                "@type": "Product",
                "name": "Synthetic Trail Mug - Blue",
                "sku": "SYN-MUG-BLU",
                "gtin13": "0000000000017",
                "image": { "@type": "ImageObject", "url": "https://cdn.example.test/mug-blue.jpg" },
                "offers": {
                  "@type": "Offer",
                  "price": "18.50",
                  "priceCurrency": "USD",
                  "availability": "https://schema.org/InStock",
                  "url": "https://shop.example.test/products/trail-mug?variant=1"
                }
              },
              {
                "@type": "Product",
                "sku": "SYN-MUG-RED",
                "offers": [{ "@type": "Offer", "price": 19, "priceCurrency": "USD" }]
              }
            ]
          }
        ]
      }
    </script>
    <script type="application/ld+json">
      [{ "@type": "WebPage", "mainEntity": { "@type": "Product", "name": "Synthetic Spare Lid", "mpn": "LID-2", "offers": { "@type": "AggregateOffer", "lowPrice": "4.00", "priceCurrency": "USD" } } }]
    </script>
    <script src="/app.js"></script>
  </head>
  <body><div id="root"></div></body>
</html>`;

describe("extractHtmlStructuredMetadata", () => {
  it.each([
    {
      claims: { gtin14: "00036000291452", gtin12: "036000291452" },
      expected: { gtin: "00036000291452" },
    },
    {
      claims: { gtin: ["036000291452", "00036000291452"] },
      expected: { gtin: "036000291452" },
    },
    {
      claims: { gtin14: "00036000291452", gtin12: "012345678905" },
      expected: { gtinConflict: true },
    },
    {
      claims: { gtin: ["036000291452", "012345678905"] },
      expected: { gtinConflict: true },
    },
    {
      claims: { gtin14: "00036000291452", gtin13: "invalid" },
      expected: { gtinConflict: true },
    },
  ])(
    "requires a single normalized identity for $claims",
    ({ claims, expected }) => {
      const node = { "@type": "Product", name: "Synthetic Kettle", ...claims };
      const metadata = extractHtmlStructuredMetadata(
        `<script type="application/ld+json">${JSON.stringify(node)}</script>`,
        "https://shop.example.test/kettle",
        true,
      );
      expect(metadata.jsonLdProducts).toEqual([
        { name: node.name, ...expected },
      ]);
    },
  );

  it("reads canonical, Open Graph and JSON-LD products before scripts are stripped", () => {
    const metadata = extractHtmlStructuredMetadata(
      SYNTHETIC_HYDRATED_PRODUCT_HTML,
      "https://shop.example.test/p/mug",
    );

    expect(metadata).toEqual({
      canonicalUrl: "https://shop.example.test/products/trail-mug",
      ogTitle: "Synthetic Trail Mug & Lid",
      ogImage: "https://cdn.example.test/mug.jpg",
      ogDescription: "A synthetic enamel mug.",
      jsonLdProducts: [
        {
          name: "Synthetic Trail Mug - Blue",
          brand: "Example Outfitters",
          sku: "SYN-MUG-BLU",
          gtin: "0000000000017",
          price: "18.50",
          currency: "USD",
          availability: "InStock",
          images: ["https://cdn.example.test/mug-blue.jpg"],
          url: "https://shop.example.test/products/trail-mug?variant=1",
        },
        {
          name: "Synthetic Trail Mug",
          brand: "Example Outfitters",
          sku: "SYN-MUG-RED",
          price: "19",
          currency: "USD",
          images: ["https://shop.example.test/img/mug-main.jpg"],
        },
        {
          name: "Synthetic Spare Lid",
          mpn: "LID-2",
          price: "4.00",
          currency: "USD",
        },
      ],
    });
  });

  it("never throws on malformed or missing metadata", () => {
    expect(
      extractHtmlStructuredMetadata(
        `<html><head><script type="application/ld+json">{"@type":"Product",</script><link rel="canonical" href="javascript:alert(1)"></head></html>`,
      ),
    ).toEqual({
      canonicalUrl: null,
      ogTitle: null,
      ogImage: null,
      ogDescription: null,
      jsonLdProducts: [],
    });
  });
});

describe("fetchPageMarkdownWithBrowserFallback structured metadata", () => {
  it("accepts a JS-hydrated product page by its JSON-LD without spending Browser Run", async () => {
    const fetchResponse = vi.fn(async () =>
      htmlResponse(SYNTHETIC_HYDRATED_PRODUCT_HTML),
    );
    const browser = createBrowserMock(() =>
      browserJsonResponse({ success: true, result: "# Browser" }),
    );

    const result = await fetchPageMarkdownWithBrowserFallback(
      "https://shop.example.test/products/trail-mug",
      { fetchResponse, browser: browser.binding },
    );

    expect(browser.quickAction).not.toHaveBeenCalled();
    expect(result.outcome).toBe("ok");
    if (result.outcome !== "ok") return;
    expect(result.source).toBe("fetch");
    expect(result.structured?.canonicalUrl).toBe(
      "https://shop.example.test/products/trail-mug",
    );
    expect(result.structured?.jsonLdProducts[0]).toMatchObject({
      sku: "SYN-MUG-BLU",
      price: "18.50",
    });
  });

  it("still escalates a challenge shell and keeps its direct Open Graph metadata", async () => {
    const fetchResponse = vi.fn(async () =>
      htmlResponse(
        `<html><head><title>Just a moment...</title><meta property="og:image" content="https://cdn.example.test/kettle.jpg"><script src="/c.js"></script></head><body><p>Please enable JavaScript to continue.</p></body></html>`,
      ),
    );
    const browser = createBrowserMock(() =>
      browserJsonResponse({
        success: true,
        result: "# Synthetic Kettle\n\nModel: KET-1",
        meta: { status: 200, title: "Synthetic Kettle" },
      }),
    );

    const result = await fetchPageMarkdownWithBrowserFallback(
      "https://shop.example.test/kettle",
      { fetchResponse, browser: browser.binding },
    );

    expect(browser.quickAction).toHaveBeenCalledTimes(1);
    expect(result.outcome).toBe("ok");
    if (result.outcome !== "ok") return;
    expect(result.source).toBe("browser_run");
    expect(result.structured).toMatchObject({
      ogImage: "https://cdn.example.test/kettle.jpg",
      jsonLdProducts: [],
    });
  });
});

describe("fetchPageMarkdownWithBrowserFallback shared wall-clock budget", () => {
  it("shares a 14s wall-clock budget across direct fetch (5s) and Browser Run for non-enrichment callers", async () => {
    vi.useFakeTimers();
    try {
      const fetchResponse = vi.fn(
        async (_url: string | URL, init?: ExternalFetchOptions) =>
          new Promise<Response>((_resolve, reject) => {
            const onAbort = () =>
              reject(new DOMException("Aborted", "AbortError"));
            if (init?.timeoutMs) {
              setTimeout(onAbort, init.timeoutMs);
            }
            init?.signal?.addEventListener("abort", onAbort, { once: true });
          }),
      );
      const browser = createBrowserMock(() => new Promise<Response>(() => {}));

      const startedAt = Date.now();
      let settledAt: number | undefined;
      const promise = fetchPageMarkdownWithBrowserFallback(
        "https://receipts.example.test/slow",
        {
          caller: "receipt_page",
          fetchResponse,
          browser: browser.binding,
        },
      ).then((value) => {
        settledAt = Date.now();
        return value;
      });

      // Direct fetch caps at 5s, leaving 9s of the 14s budget for Browser Run.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetchResponse).toHaveBeenCalledWith(
        "https://receipts.example.test/slow",
        expect.objectContaining({ timeoutMs: 5_000 }),
      );
      expect(browser.quickAction).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(9_000);
      const result = await promise;
      expect(settledAt).toBe(startedAt + 14_000);
      expect(result).toMatchObject({
        outcome: "unavailable",
        reason: "timeout",
        nextAction: "retry_later",
        browserFallbackAttempted: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps direct fetch at 5s inside product_enrichment's 9s wall budget and returns typed unavailable", async () => {
    vi.useFakeTimers();
    try {
      const fetchResponse = vi.fn(
        async (_url: string | URL, init?: ExternalFetchOptions) =>
          new Promise<Response>((_resolve, reject) => {
            const onAbort = () =>
              reject(new DOMException("Aborted", "AbortError"));
            if (init?.timeoutMs) {
              setTimeout(onAbort, init.timeoutMs);
            }
            init?.signal?.addEventListener("abort", onAbort, { once: true });
          }),
      );
      const browser = createBrowserMock(() => new Promise<Response>(() => {}));

      const startedAt = Date.now();
      let settledAt: number | undefined;
      const promise = fetchPageMarkdownWithBrowserFallback(
        "https://shop.example.test/slow",
        { fetchResponse, browser: browser.binding },
      ).then((value) => {
        settledAt = Date.now();
        return value;
      });

      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetchResponse).toHaveBeenCalledWith(
        "https://shop.example.test/slow",
        expect.objectContaining({ timeoutMs: 5_000 }),
      );
      expect(browser.quickAction).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(4_000);
      const result = await promise;
      expect(settledAt).toBe(startedAt + 9_000);
      expect(result).toMatchObject({
        outcome: "unavailable",
        reason: "timeout",
        nextAction: "retry_later",
        browserFallbackAttempted: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
