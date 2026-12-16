import { deflateSync } from "node:zlib";

import { describe, expect, it } from "vite-plus/test";

import { examineImageFile, inspectImageFile } from "./image-integrity";

const crc32 = (bytes: Uint8Array) => {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
};

const chunk = (type: string, data: Uint8Array) => {
  const body = new Uint8Array([...new TextEncoder().encode(type), ...data]);
  const view = new DataView(new ArrayBuffer(body.length + 8));
  view.setUint32(0, data.length);
  new Uint8Array(view.buffer).set(body, 4);
  view.setUint32(body.length + 4, crc32(body));
  return new Uint8Array(view.buffer);
};

/** Synthetic 8-bit RGBA PNG filled with one pixel value. */
const rgbaPng = (
  width: number,
  height: number,
  pixel: readonly [number, number, number, number],
) => {
  const header = new DataView(new ArrayBuffer(13));
  header.setUint32(0, width);
  header.setUint32(4, height);
  header.setUint8(8, 8);
  header.setUint8(9, 6);
  const stride = width * 4 + 1;
  const rows = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) rows.set(pixel, y * stride + 1 + x * 4);
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk("IHDR", new Uint8Array(header.buffer)),
    ...chunk("IDAT", deflateSync(rows)),
    ...chunk("IEND", new Uint8Array()),
  ]);
};

/** Header-only WebP (VP8X canvas); dimensions read, pixels never decoded. */
const webpHeader = (width: number, height: number) => {
  const bytes = new Uint8Array(30);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("RIFF"), 0);
  view.setUint32(4, 22, true);
  bytes.set(new TextEncoder().encode("WEBPVP8X"), 8);
  view.setUint32(16, 10, true);
  for (const [offset, value] of [
    [24, width - 1],
    [27, height - 1],
  ] as const) {
    bytes[offset] = value & 0xff;
    bytes[offset + 1] = (value >> 8) & 0xff;
    bytes[offset + 2] = (value >> 16) & 0xff;
  }
  return bytes;
};

const hex = (value: string) => Uint8Array.from(Buffer.from(value, "hex"));

/** A 1×1 lossy (VP8) WebP. */
const LOSSY_WEBP = Uint8Array.from(
  Buffer.from(
    "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA",
    "base64",
  ),
);
/** Synthetic 4×4 lossless WebPs: every pixel transparent, then opaque blue. */
const TRANSPARENT_WEBP = hex(
  "524946466e000000574542505650384c610000002f03c00010cd552022021e480000000000800000000000000000000000000000000000000000000000000000000000000000400080080f240000000000e0fc0700000000000000000000000000000000000000000000000000000000000000520600",
);
const OPAQUE_WEBP = hex(
  "5249464698000000574542505650384c8b0000002f03c00010cd552022021e8804000000008001000000000000000000000000000003000000000000000000000000000000000001007820010000000000e71f00000000000000000000000000000000000000000400000000000000000000e0810400000000009c7f0000000000000000004000000000000000000000000000000000000000000040e4870000",
);

// Synthetic 2 × 3 white image encoded as AVIF.
const AVIF = Uint8Array.from(
  Buffer.from(
    "AAAAHGZ0eXBhdmlmAAAAAG1pZjFhdmlmbWlhZgAAANZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAAA+gABAAAAAAAAACEAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABhdjAxAAAAAA5waXRtAAAAAAABAAAAVmlwcnAAAAA4aXBjbwAAAAxhdjFDgUBsAAAAABRpc3BlAAAAAAAAAAIAAAADAAAAEHBpeGkAAAAAAwwMDAAAABZpcG1hAAAAAAAAAAEAAQOBAgMAAAApbWRhdBIACghYAHNaAhoNwjITGUeHhiGJpppmgAAAkD+bDGCKZg==",
    "base64",
  ),
);

/**
 * Synthetic grayscale baseline JPEG of flat mid-grey blocks. One-bit Huffman
 * codes for "DC unchanged" and end-of-block keep a multi-megapixel frame to a
 * few kilobytes of all-zero scan data.
 */
const flatGreyJpeg = (width: number, height: number) => {
  const segment = (marker: number, body: readonly number[]) => [
    0xff,
    marker,
    (body.length + 2) >> 8,
    (body.length + 2) & 0xff,
    ...body,
  ];
  // One code of length 1, for symbol 0 (DC category 0 / AC end-of-block).
  const oneCode = [1, ...Array<number>(15).fill(0), 0];
  const bits = Math.ceil(width / 8) * Math.ceil(height / 8) * 2;
  const scan = new Uint8Array(Math.ceil(bits / 8));
  // Pad the final byte with 1-bits, as encoders do.
  if (bits % 8) scan[scan.length - 1] = (1 << (8 - (bits % 8))) - 1;
  return new Uint8Array([
    0xff,
    0xd8,
    ...segment(0xdb, [0, ...Array<number>(64).fill(1)]),
    ...segment(0xc0, [
      8,
      height >> 8,
      height & 0xff,
      width >> 8,
      width & 0xff,
      1,
      1,
      0x11,
      0,
    ]),
    ...segment(0xc4, [0x00, ...oneCode]),
    ...segment(0xc4, [0x10, ...oneCode]),
    ...segment(0xda, [1, 1, 0x00, 0, 63, 0]),
    ...scan,
    0xff,
    0xd9,
  ]);
};

describe("image byte inspection", () => {
  it("verifies an image only after every row decodes with a visible pixel", async () => {
    await expect(
      inspectImageFile(rgbaPng(6, 4, [10, 20, 30, 255]), "image/png"),
    ).resolves.toMatchObject({
      width: 6,
      height: 4,
      renderStatus: "verified",
    });
  });

  it("refuses a fully transparent image at the attach boundary and records it on re-verification", async () => {
    const blank = rgbaPng(6, 4, [255, 255, 255, 0]);
    await expect(inspectImageFile(blank, "image/png")).rejects.toMatchObject({
      reason: "IMAGE_ATTACH_FAILED",
      message: expect.stringContaining("no visible pixel"),
    });
    await expect(examineImageFile(blank, "image/png")).resolves.toMatchObject({
      file: { width: 6, height: 4, renderStatus: "failed" },
      renderFailure: expect.stringContaining("no visible pixel"),
    });
  });

  it("fails a truncated image whose header still reports dimensions", async () => {
    const png = rgbaPng(64, 64, [200, 0, 0, 255]);
    // Keep IHDR and part of IDAT: header-only checks pass, rows never arrive.
    const truncated = png.slice(0, 33 + 8 + 20);
    const examined = await examineImageFile(truncated, "image/png");
    expect(examined.file).toMatchObject({
      width: 64,
      height: 64,
      renderStatus: "failed",
    });
    expect(examined.renderFailure).not.toBeNull();
    await expect(
      inspectImageFile(truncated, "image/png"),
    ).rejects.toMatchObject({ reason: "IMAGE_ATTACH_FAILED" });
  });

  it("reports formats outside the bounded decoders as unverified, not verified", async () => {
    await expect(inspectImageFile(AVIF, "image/avif")).resolves.toMatchObject({
      width: 2,
      height: 3,
      detectedContentType: "image/avif",
      renderStatus: "unverified",
    });
  });

  it("decodes lossy and lossless WebP pixels", async () => {
    await expect(
      inspectImageFile(LOSSY_WEBP, "image/webp"),
    ).resolves.toMatchObject({ width: 1, height: 1, renderStatus: "verified" });
    await expect(
      inspectImageFile(OPAQUE_WEBP, "image/webp"),
    ).resolves.toMatchObject({ width: 4, height: 4, renderStatus: "verified" });
  });

  it("fails transparent, truncated, and pixel-less WebP", async () => {
    await expect(
      examineImageFile(TRANSPARENT_WEBP, "image/webp"),
    ).resolves.toMatchObject({
      file: { width: 4, height: 4, renderStatus: "failed" },
      renderFailure: expect.stringContaining("no visible pixel"),
    });
    for (const bytes of [LOSSY_WEBP.slice(0, 32), webpHeader(300, 200)])
      await expect(inspectImageFile(bytes, "image/webp")).rejects.toMatchObject(
        { reason: "IMAGE_ATTACH_FAILED" },
      );
  });

  it("rasterizes a JPEG past the full-resolution budget at reduced scale", async () => {
    // 6.3 MP: more than the full-frame JPEG decode allows.
    const large = flatGreyJpeg(3000, 2100);
    await expect(inspectImageFile(large, "image/jpeg")).resolves.toMatchObject({
      width: 3000,
      height: 2100,
      renderStatus: "verified",
    });
    const truncated = await examineImageFile(
      large.slice(0, large.length / 2),
      "image/jpeg",
    );
    expect(truncated.file.renderStatus).toBe("failed");
  });

  it("keeps PDFs verified by signature", async () => {
    await expect(
      inspectImageFile(
        new TextEncoder().encode("%PDF-1.7\n%%EOF"),
        "application/pdf",
      ),
    ).resolves.toMatchObject({ renderStatus: "verified", width: null });
  });
});
