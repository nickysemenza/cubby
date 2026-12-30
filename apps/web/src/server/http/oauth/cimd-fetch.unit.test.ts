import { describe, expect, it, vi } from "vite-plus/test";

import { createWorkersCimdClientDiscovery } from "./cimd-discovery";
import {
  MAX_CIMD_RESOURCE_BYTES,
  createCimdResourceFetcher,
  validateCimdResourceUrl,
} from "./cimd-fetch";

describe("SEP-991 CIMD SSRF & transport guards", () => {
  it("enforces HTTPS public domain hostnames without credentials, fragments, or IP literals", () => {
    expect(
      validateCimdResourceUrl("https://client.example.com/oauth/client.json")
        .href,
    ).toBe("https://client.example.com/oauth/client.json");

    const invalidUrls = [
      "http://client.example.com/client.json",
      "https://user:pass@client.example.com/client.json",
      "https://client.example.com/client.json#frag",
      "https://localhost/client.json",
      "https://app.localhost/client.json",
      "https://service.internal/client.json",
      "https://printer.local/client.json",
      "https://127.0.0.1/client.json",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/client.json",
      "https://[::ffff:1.1.1.1]/client.json",
      "https://[2001:db8::1]/client.json",
      "https://ip6-localhost/client.json",
      "https://ip6-loopback/client.json",
      "https://metadata.google.internal/client.json",
      "https://metadata.goog/client.json",
      "https://1.1.1.1/client.json",
      "https://intranet/client.json",
      "not-a-url",
    ];
    for (const candidate of invalidUrls) {
      expect(() => validateCimdResourceUrl(candidate)).toThrow(TypeError);
    }
  });

  it("refuses HTTP redirects and enforces the 64 KiB response size cap", async () => {
    const redirectFetch = createCimdResourceFetcher({
      fetcher: vi.fn(
        async () =>
          new Response(null, {
            status: 302,
            headers: { Location: "https://other.example.com/client.json" },
          }),
      ),
    });
    await expect(
      redirectFetch("https://client.example.com/client.json"),
    ).rejects.toThrow("redirects");

    const followedRedirectFetch = createCimdResourceFetcher({
      fetcher: vi.fn(async () => {
        const res = new Response("{}", { status: 200 });
        Object.defineProperty(res, "redirected", { value: true });
        return res;
      }),
    });
    await expect(
      followedRedirectFetch("https://client.example.com/client.json"),
    ).rejects.toThrow("redirects");

    const notModifiedFetch = createCimdResourceFetcher({
      fetcher: vi.fn(
        async () =>
          new Response(null, {
            status: 304,
            headers: { ETag: '"v1"' },
          }),
      ),
    });
    const notModifiedRes = await notModifiedFetch(
      "https://client.example.com/client.json",
    );
    expect(notModifiedRes.status).toBe(304);
    expect(notModifiedRes.headers.get("etag")).toBe('"v1"');

    const oversizeBody = "x".repeat(MAX_CIMD_RESOURCE_BYTES + 1);
    const oversizeFetch = createCimdResourceFetcher({
      fetcher: vi.fn(async () => new Response(oversizeBody, { status: 200 })),
    });
    await expect(
      oversizeFetch("https://client.example.com/client.json"),
    ).rejects.toThrow("byte limit");

    const okFetch = createCimdResourceFetcher({
      fetcher: vi.fn(async (_input, init) => {
        expect(init?.redirect).toBe("manual");
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    });
    const okRes = await okFetch("https://client.example.com/client.json");
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true });
  });

  it("advertises client_id_metadata_document_supported and matches HTTPS client IDs", () => {
    const discovery = createWorkersCimdClientDiscovery();

    expect(discovery.id).toBe("cimd");
    expect(discovery.discoveryMetadata).toMatchObject({
      client_id_metadata_document_supported: true,
    });
    expect(
      discovery.matches("https://client.example.com/oauth/client.json"),
    ).toBe(true);
    expect(discovery.matches("plain-client-id")).toBe(false);
    expect(discovery.matches("http://insecure.example.com/client.json")).toBe(
      false,
    );
  });
});
