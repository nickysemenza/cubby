import { deflateSync } from "node:zlib";

import type { R2ObjectBody } from "@cloudflare/workers-types";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import { inspectImageFile } from "~/domains/image/server/repo/image-integrity";

import {
  fetchAnalysisRendition,
  MAX_IMAGES_BINDING_INPUT_BYTES,
} from "./analysis-rendition";

const SOURCE_URL = "https://images.example.com/a.png";
const RENDITION_URL =
  "https://images.example.com/cdn-cgi/image/width=2048,format=jpeg/a.png";

const respondWith = (response: Response) => async () => response;

const fetchRendition = (fetcher: typeof fetch, maxBytes = 4 * 1024 * 1024) =>
  fetchAnalysisRendition({
    sourceUrl: SOURCE_URL,
    renditionUrl: RENDITION_URL,
    maxEdge: 2048,
    maxBytes,
    fetcher,
  });

const crc32 = (bytes: Uint8Array) => {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
};

const pngChunk = (type: string, data: Uint8Array, crc?: number) => {
  const body = new Uint8Array([...new TextEncoder().encode(type), ...data]);
  const chunk = new DataView(new ArrayBuffer(body.length + 8));
  chunk.setUint32(0, data.length);
  new Uint8Array(chunk.buffer).set(body, 4);
  chunk.setUint32(body.length + 4, crc ?? crc32(body));
  return new Uint8Array(chunk.buffer);
};

/**
 * Synthetic white RGB PNG with intact pixels behind an iTXt chunk whose CRC
 * is wrong: the shape the image edge refused with HTTP 422 / ERROR 9516.
 */
const damagedMetadataPng = (width: number, height: number) => {
  const header = new DataView(new ArrayBuffer(13));
  header.setUint32(0, width);
  header.setUint32(4, height);
  header.setUint8(8, 8);
  header.setUint8(9, 2);
  const rows = new Uint8Array(height * (width * 3 + 1)).fill(255);
  for (let y = 0; y < height; y++) rows[y * (width * 3 + 1)] = 0;
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...pngChunk("IHDR", new Uint8Array(header.buffer)),
    ...pngChunk(
      "iTXt",
      new TextEncoder().encode("XML:com.adobe.xmp\0\0\0\0\0<x/>"),
      0xdeadbeef,
    ),
    ...pngChunk("IDAT", deflateSync(rows)),
    ...pngChunk("IEND", new Uint8Array()),
  ]);
};

const EDGE_DECODE_REFUSAL =
  "ERROR 9516: Could not resize the image: error during decoding: Error while decoding the PNG image. The file may be incomplete or damaged";

describe("fetchAnalysisRendition", () => {
  it("rejects oversized advertised renditions before buffering, preserving the original source", async () => {
    const pull = vi.fn();
    const cancel = vi.fn();
    const response = new Response(
      new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
      { headers: { "content-length": String(4 * 1024 * 1024 + 1) } },
    );
    await expect(fetchRendition(respondWith(response))).rejects.toThrow(
      "exceeds 4194304 bytes",
    );
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("bounds streamed renditions without a content-length header", async () => {
    const response = new Response(new Uint8Array(4 * 1024 * 1024 + 1));
    await expect(fetchRendition(respondWith(response))).rejects.toThrow(
      "exceeds 4194304 bytes",
    );
  });

  it("applies identification's smaller budget before buffering", async () => {
    const pull = vi.fn();
    const cancel = vi.fn();
    const response = new Response(
      new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
      { headers: { "content-length": String(2 * 1024 * 1024 + 1) } },
    );
    await expect(
      fetchRendition(respondWith(response), 2 * 1024 * 1024),
    ).rejects.toThrow("exceeds 2097152 bytes");
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("cancels an oversized error page before buffering it", async () => {
    const cancel = vi.fn();
    const response = new Response(
      new ReadableStream({ cancel }, { highWaterMark: 0 }),
      { status: 502, headers: { "content-length": "1000000" } },
    );
    await expect(fetchRendition(respondWith(response))).rejects.toThrow(
      "HTTP 502",
    );
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("reports the raw status and body snippet of a failed rendition", async () => {
    const body = `Error 9401: rendition unavailable ${"x".repeat(2_000)}`;
    const failure = () =>
      fetchRendition(respondWith(new Response(body, { status: 502 })));

    await expect(failure()).rejects.toThrow(
      /HTTP 502.*Error 9401: rendition unavailable/,
    );
    // A snippet, not the whole error page.
    await expect(failure()).rejects.not.toThrow("x".repeat(600));
  });

  it("returns the body bytes of a successful rendition", async () => {
    const bytes = await fetchRendition(
      respondWith(new Response(new Uint8Array([1, 2, 3]), { status: 200 })),
    );
    expect([...bytes]).toEqual([1, 2, 3]);
  });

  it("normalizes a PNG the edge cannot decode in-process, bounded on both axes", async () => {
    const fetcher = vi.fn(async (url: string | URL | Request) =>
      String(url) === RENDITION_URL
        ? new Response(EDGE_DECODE_REFUSAL, { status: 422 })
        : new Response(damagedMetadataPng(1500, 3000)),
    );
    const bytes = await fetchRendition(fetcher);
    const inspected = await inspectImageFile(bytes, "image/jpeg");
    expect(inspected).toMatchObject({
      detectedContentType: "image/jpeg",
      width: 1024,
      height: 2048,
    });
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      RENDITION_URL,
      SOURCE_URL,
    ]);
  });

  it("keeps the edge refusal for a 422 source it cannot normalize", async () => {
    const fetcher = async (url: string | URL | Request) =>
      String(url) === RENDITION_URL
        ? new Response(EDGE_DECODE_REFUSAL, { status: 422 })
        : new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]));
    await expect(fetchRendition(fetcher)).rejects.toThrow(
      /HTTP 422.*ERROR 9516/,
    );
  });

  it("streams MEDIA_BUCKET directly into env.IMAGES without an outbound HTTP fetch", async () => {
    const outputBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const output = vi.fn(async () => ({
      response: () => new Response(outputBytes, { status: 200 }),
    }));
    const transform = vi.fn(() => ({ output }));
    const input = vi.fn(() => ({ transform }));
    const images = fromPartial<Env["IMAGES"]>({ input });
    const readMediaObject = vi.fn(async () =>
      fromPartial<R2ObjectBody>({
        size: 128,
        body: new Response(new Uint8Array([1, 2, 3])).body!,
      }),
    );
    const fetcher = vi.fn();

    const bytes = await fetchAnalysisRendition({
      sourceUrl: SOURCE_URL,
      renditionUrl: RENDITION_URL,
      sourceKey: "cubby/images/sample.avif",
      maxEdge: 2048,
      maxBytes: 4 * 1024 * 1024,
      images,
      readMediaObject,
      fetcher: fetcher as typeof fetch,
    });

    expect([...bytes]).toEqual([...outputBytes]);
    expect(readMediaObject).toHaveBeenCalledWith("cubby/images/sample.avif");
    expect(transform).toHaveBeenCalledWith({
      width: 2048,
      height: 2048,
      fit: "scale-down",
    });
    expect(output).toHaveBeenCalledWith({ format: "image/jpeg", quality: 85 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("falls back to in-process Rust PNG normalization when env.IMAGES refuses a damaged PNG", async () => {
    const damaged = damagedMetadataPng(1500, 3000);
    const images = fromPartial<Env["IMAGES"]>({
      input: () => ({
        transform: () => ({
          output: async () => {
            throw Object.assign(new Error("ERROR 9516: decode failed"), {
              code: 9516,
            });
          },
        }),
      }),
    });
    const bytes = await fetchAnalysisRendition({
      sourceUrl: SOURCE_URL,
      renditionUrl: RENDITION_URL,
      sourceKey: "cubby/images/damaged.png",
      maxEdge: 2048,
      maxBytes: 4 * 1024 * 1024,
      images,
      readMediaObject: async () =>
        fromPartial<R2ObjectBody>({
          size: damaged.byteLength,
          body: new Response(damaged).body!,
        }),
      readStoredObject: async () => new Response(damaged, { status: 200 }),
    });
    const inspected = await inspectImageFile(bytes, "image/jpeg");
    expect(inspected).toMatchObject({
      detectedContentType: "image/jpeg",
      width: 1024,
      height: 2048,
    });
  });

  it.each([
    ["IMAGES binding temporarily unavailable", 1],
    ["The Images Binding is not available using legacy billing", 0],
  ] as const)("uses the edge after %s", async (message, originalReads) => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
    const readStoredObject = vi.fn(async () => new Response(jpeg));
    const images = fromPartial<Env["IMAGES"]>({
      input: () => ({
        transform: () => ({
          output: async () => {
            throw new Error(message);
          },
        }),
      }),
    });
    const fetcher = vi.fn(
      async (_url: string | URL | Request) =>
        new Response(new Uint8Array([4, 5, 6]), { status: 200 }),
    );
    const bytes = await fetchAnalysisRendition({
      sourceUrl: SOURCE_URL,
      renditionUrl: RENDITION_URL,
      sourceKey: "cubby/images/sample.jpg",
      maxEdge: 2048,
      maxBytes: 4 * 1024 * 1024,
      images,
      readMediaObject: async () =>
        fromPartial<R2ObjectBody>({
          size: jpeg.byteLength,
          body: new Response(jpeg).body!,
        }),
      readStoredObject,
      fetcher: fetcher,
    });

    expect(readStoredObject).toHaveBeenCalledTimes(originalReads);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(String(fetcher.mock.calls[0]?.[0])).toBe(RENDITION_URL);
    expect([...bytes]).toEqual([4, 5, 6]);
  });

  it("falls back to the HTTP rendition path when an original exceeds the 20 MB IMAGES binding ceiling", async () => {
    const cancel = vi.fn(async () => undefined);
    const images = fromPartial<Env["IMAGES"]>({
      input: vi.fn(),
    });
    const fetcher = vi.fn(
      async () => new Response(new Uint8Array([9, 8, 7]), { status: 200 }),
    );
    const bytes = await fetchAnalysisRendition({
      sourceUrl: SOURCE_URL,
      renditionUrl: RENDITION_URL,
      sourceKey: "cubby/images/huge.jpg",
      maxEdge: 2048,
      maxBytes: 4 * 1024 * 1024,
      images,
      readMediaObject: async () =>
        fromPartial<R2ObjectBody>({
          size: MAX_IMAGES_BINDING_INPUT_BYTES + 1,
          body: { cancel },
        }),
      fetcher: fetcher,
    });

    expect(cancel).toHaveBeenCalledOnce();
    expect(images.input).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledOnce();
    expect([...bytes]).toEqual([9, 8, 7]);
  });

  it("logs structured error details for non-Error refusals, trips a per-binding circuit breaker on legacy billing, and retries after cooldown", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
      const inputSpy = vi.fn(() => ({
        transform: () => ({
          output: async () => {
            // Simulate a plain workerd RPC error object (not an Error instance).
            // oxlint-disable-next-line typescript/only-throw-error -- intentionally throwing a non-Error RPC object
            throw {
              code: 9432,
              message:
                "The Images Binding is not available using legacy billing",
            };
          },
        }),
      }));
      const images = fromPartial<Env["IMAGES"]>({ input: inputSpy });
      const readMediaObject = vi.fn(async () =>
        fromPartial<R2ObjectBody>({
          size: jpeg.byteLength,
          body: new Response(jpeg).body!,
        }),
      );
      const readStoredObject = vi.fn(async () => new Response(jpeg));
      const fetcher = vi.fn(
        async () => new Response(new Uint8Array([7, 7, 7]), { status: 200 }),
      );

      const call = () =>
        fetchAnalysisRendition({
          sourceUrl: SOURCE_URL,
          renditionUrl: RENDITION_URL,
          sourceKey: "cubby/images/billing-test.jpg",
          maxEdge: 2048,
          maxBytes: 4 * 1024 * 1024,
          images,
          readMediaObject,
          readStoredObject,
          fetcher,
        });

      expect([...(await call())]).toEqual([7, 7, 7]);
      expect(readMediaObject).toHaveBeenCalledTimes(1);
      expect(inputSpy).toHaveBeenCalledTimes(1);
      expect(readStoredObject).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toMatchObject({
        scope: "image-analysis-rendition",
        sourceKey: "cubby/images/billing-test.jpg",
        errorCode: 9432,
        errorDetail:
          "code 9432: The Images Binding is not available using legacy billing",
        error: expect.objectContaining({
          name: "Error",
          message: expect.stringContaining(
            "code 9432: The Images Binding is not available using legacy billing",
          ),
        }),
      });

      // Second call within cooldown bypasses R2, IMAGES binding, and warning log.
      expect([...(await call())]).toEqual([7, 7, 7]);
      expect(readMediaObject).toHaveBeenCalledTimes(1);
      expect(inputSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(fetcher).toHaveBeenCalledTimes(2);

      // After the 15-minute cooldown expires, the isolate probes IMAGES again.
      vi.advanceTimersByTime(15 * 60_000);
      expect([...(await call())]).toEqual([7, 7, 7]);
      expect(readMediaObject).toHaveBeenCalledTimes(2);
      expect(inputSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
