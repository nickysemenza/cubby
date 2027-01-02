import type { R2Bucket } from "@cloudflare/workers-types";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  handleR2DownloadRequest,
  handleR2UploadRequest,
  signR2DownloadGrant,
  signR2UploadGrant,
  verifyR2Grant,
} from "./r2-grants";

function memoryBucket() {
  const store = new Map<
    string,
    {
      bytes: Uint8Array<ArrayBuffer>;
      httpMetadata?: { contentType?: string; cacheControl?: string };
      etag: string;
    }
  >();
  const bucket = {
    put: vi.fn(
      async (
        key: string,
        value: Uint8Array | ArrayBuffer | ReadableStream,
        options?: {
          httpMetadata?: { contentType?: string; cacheControl?: string };
        },
      ) => {
        const raw =
          value instanceof Uint8Array
            ? value
            : value instanceof ArrayBuffer
              ? new Uint8Array(value)
              : new Uint8Array(await new Response(value).arrayBuffer());
        const bytes = new Uint8Array(new ArrayBuffer(raw.byteLength));
        bytes.set(raw);
        const etag = `"etag-${key}-${bytes.byteLength}"`;
        store.set(key, {
          bytes,
          httpMetadata: options?.httpMetadata,
          etag,
        });
        return { httpEtag: etag, size: bytes.byteLength };
      },
    ),
    get: vi.fn(async (key: string) => {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        body: new Response(entry.bytes).body,
        size: entry.bytes.byteLength,
        httpEtag: entry.etag,
        httpMetadata: entry.httpMetadata,
      };
    }),
    head: vi.fn(async (key: string) => {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        size: entry.bytes.byteLength,
        httpEtag: entry.etag,
        httpMetadata: entry.httpMetadata,
      };
    }),
  };
  return { bucket: fromPartial<R2Bucket>(bucket), store };
}

const TEST_SECRET = "synthetic-r2-grant-secret";
const TEST_PREFIX = "cubby-dev";

describe("r2-grants", () => {
  it("binds Content-Type, key, purpose, and expiry in the query-string HMAC token", async () => {
    const [jpegUrl, pngUrl] = await Promise.all([
      signR2UploadGrant({
        key: `${TEST_PREFIX}/images/item.jpg`,
        contentType: "image/jpeg",
        expiresIn: 300,
        origin: "https://cubby.example",
        secret: TEST_SECRET,
        nowSeconds: 1_700_000_000,
      }),
      signR2UploadGrant({
        key: `${TEST_PREFIX}/images/item.jpg`,
        contentType: "image/png",
        expiresIn: 300,
        origin: "https://cubby.example",
        secret: TEST_SECRET,
        nowSeconds: 1_700_000_000,
      }),
    ]);

    const jpeg = new URL(jpegUrl);
    const png = new URL(pngUrl);
    expect(jpeg.pathname).toBe("/api/uploads");
    expect(jpeg.searchParams.get("exp")).toBe("1700000300");
    expect(jpeg.searchParams.get("token")).not.toBe(
      png.searchParams.get("token"),
    );

    const verified = await verifyR2Grant(
      jpeg.searchParams.get("token")!,
      "upload",
      {
        secret: TEST_SECRET,
        keyPrefix: TEST_PREFIX,
        nowSeconds: 1_700_000_100,
      },
    );
    expect(verified).toEqual({
      ok: true,
      payload: {
        v: 1,
        purpose: "upload",
        key: `${TEST_PREFIX}/images/item.jpg`,
        contentType: "image/jpeg",
        maxBytes: 50 * 1024 * 1024,
        exp: 1_700_000_300,
      },
    });
  });

  it("rejects wrong purpose, tampered tokens, expired grants, and path traversal", async () => {
    const uploadUrl = new URL(
      await signR2UploadGrant({
        key: `${TEST_PREFIX}/images/item.jpg`,
        contentType: "image/jpeg",
        expiresIn: 60,
        origin: "https://cubby.example",
        secret: TEST_SECRET,
        nowSeconds: 1_700_000_000,
      }),
    );
    const token = uploadUrl.searchParams.get("token")!;

    expect(
      await verifyR2Grant(token, "download", {
        secret: TEST_SECRET,
        keyPrefix: TEST_PREFIX,
        nowSeconds: 1_700_000_010,
      }),
    ).toEqual({ ok: false, reason: "invalid" });

    expect(
      await verifyR2Grant(`${token}x`, "upload", {
        secret: TEST_SECRET,
        keyPrefix: TEST_PREFIX,
        nowSeconds: 1_700_000_010,
      }),
    ).toEqual({ ok: false, reason: "invalid" });

    expect(
      await verifyR2Grant(token, "upload", {
        secret: TEST_SECRET,
        keyPrefix: TEST_PREFIX,
        nowSeconds: 1_700_000_060,
      }),
    ).toEqual({ ok: false, reason: "expired" });

    const traversalUrl = new URL(
      await signR2UploadGrant({
        key: `${TEST_PREFIX}/../escape.jpg`,
        contentType: "image/jpeg",
        expiresIn: 60,
        origin: "https://cubby.example",
        secret: TEST_SECRET,
        nowSeconds: 1_700_000_000,
      }),
    );
    expect(
      await verifyR2Grant(traversalUrl.searchParams.get("token")!, "upload", {
        secret: TEST_SECRET,
        keyPrefix: TEST_PREFIX,
        nowSeconds: 1_700_000_010,
      }),
    ).toEqual({ ok: false, reason: "invalid" });
  });

  it("stores PUT uploads, enforces the grant limits, and serves signed downloads", async () => {
    const { bucket, store } = memoryBucket();
    const env = {
      MEDIA_BUCKET: bucket,
      BETTER_AUTH_SECRET: TEST_SECRET,
      R2_KEY_PREFIX: TEST_PREFIX,
    };
    const key = `${TEST_PREFIX}/images/photo-1.jpg`;
    const uploadUrl = await signR2UploadGrant({
      key,
      contentType: "image/jpeg",
      maxBytes: 16,
      expiresIn: 300,
      origin: "https://cubby.example",
      secret: TEST_SECRET,
      nowSeconds: 1_700_000_000,
    });

    // Wrong Content-Type is rejected before writing.
    const wrongType = await handleR2UploadRequest(
      new Request(uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": "text/html" },
        body: "<h1>nope</h1>",
      }),
      env,
      1_700_000_010,
    );
    expect(wrongType.status).toBe(400);
    expect(store.size).toBe(0);

    // Oversized body is rejected with 413.
    const tooLarge = await handleR2UploadRequest(
      new Request(uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": "image/jpeg" },
        body: new Uint8Array(32),
      }),
      env,
      1_700_000_010,
    );
    expect(tooLarge.status).toBe(413);
    expect(store.size).toBe(0);

    const mismatchedLength = await handleR2UploadRequest(
      new Request(uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": "image/jpeg", "Content-Length": "0" },
        body: new Uint8Array([1]),
      }),
      env,
      1_700_000_010,
    );
    expect(mismatchedLength.status).toBe(400);
    expect(store.size).toBe(0);

    // Valid PUT succeeds with immutable Cache-Control on image keys.
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const okPut = await handleR2UploadRequest(
      new Request(uploadUrl, {
        method: "PUT",
        headers: {
          "Content-Type": "image/jpeg",
          "Content-Length": String(bytes.byteLength),
        },
        body: bytes,
      }),
      env,
      1_700_000_010,
    );
    expect(okPut.status).toBe(200);
    expect(okPut.headers.get("cache-control")).toBe("private, no-store");
    expect(store.get(key)?.httpMetadata).toEqual({
      contentType: "image/jpeg",
      cacheControl: "public, max-age=31536000, immutable",
    });

    // Signed download serves the stored bytes with private, no-store caching.
    const downloadUrl = await signR2DownloadGrant({
      key,
      expiresIn: 60,
      origin: "https://cubby.example",
      secret: TEST_SECRET,
      nowSeconds: 1_700_000_010,
    });
    const okGet = await handleR2DownloadRequest(
      new Request(downloadUrl, { method: "GET" }),
      env,
      1_700_000_020,
    );
    expect(okGet.status).toBe(200);
    expect(okGet.headers.get("cache-control")).toBe("private, no-store");
    expect(new Uint8Array(await okGet.arrayBuffer())).toEqual(bytes);

    const head = await handleR2DownloadRequest(
      new Request(downloadUrl, { method: "HEAD" }),
      env,
      1_700_000_020,
    );
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(bytes.byteLength));
    expect(head.headers.get("content-type")).toBe("image/jpeg");
    expect(await head.text()).toBe("");
  });

  it("returns 400/413 on FixedLengthStream byte-length mismatch while rethrowing R2 storage errors", async () => {
    class FakeFixedLengthStream extends TransformStream<
      Uint8Array,
      Uint8Array
    > {
      constructor(expectedLength: number) {
        let written = 0;
        super({
          transform(chunk, controller) {
            written += chunk.byteLength;
            if (written > expectedLength) {
              throw new TypeError(
                "Attempt to write too many bytes through a FixedLengthStream",
              );
            }
            controller.enqueue(chunk);
          },
          flush() {
            if (written !== expectedLength) {
              throw new TypeError(
                "FixedLengthStream did not receive expected number of bytes",
              );
            }
          },
        });
      }
    }

    vi.stubGlobal("FixedLengthStream", FakeFixedLengthStream);
    try {
      const { bucket, store } = memoryBucket();
      const env = {
        MEDIA_BUCKET: bucket,
        BETTER_AUTH_SECRET: TEST_SECRET,
        R2_KEY_PREFIX: TEST_PREFIX,
      };
      const key = `${TEST_PREFIX}/images/streamed.jpg`;
      const uploadUrl = await signR2UploadGrant({
        key,
        contentType: "image/jpeg",
        maxBytes: 16,
        expiresIn: 300,
        origin: "https://cubby.example",
        secret: TEST_SECRET,
        nowSeconds: 1_700_000_000,
      });

      const streamRequest = (contentLength: number, bytes: Uint8Array) =>
        new Request(uploadUrl, {
          method: "PUT",
          headers: {
            "Content-Type": "image/jpeg",
            "Content-Length": String(contentLength),
          },
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
          // @ts-expect-error -- Node fetch Request requires duplex for stream bodies
          duplex: "half",
        });

      const shortBody = await handleR2UploadRequest(
        streamRequest(10, new Uint8Array(5)),
        env,
        1_700_000_010,
      );
      expect(shortBody.status).toBe(400);
      expect(store.size).toBe(0);

      const longBodyWithinLimit = await handleR2UploadRequest(
        streamRequest(8, new Uint8Array(12)),
        env,
        1_700_000_010,
      );
      expect(longBodyWithinLimit.status).toBe(400);
      expect(store.size).toBe(0);

      const longBodyOverMax = await handleR2UploadRequest(
        streamRequest(8, new Uint8Array(24)),
        env,
        1_700_000_010,
      );
      expect(longBodyOverMax.status).toBe(413);
      expect(store.size).toBe(0);

      const failingBucket = fromPartial<R2Bucket>({
        put: vi.fn(async () => {
          throw new Error("R2 storage unavailable");
        }),
      });
      await expect(
        handleR2UploadRequest(
          streamRequest(5, new Uint8Array(5)),
          { ...env, MEDIA_BUCKET: failingBucket },
          1_700_000_010,
        ),
      ).rejects.toThrow("R2 storage unavailable");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
