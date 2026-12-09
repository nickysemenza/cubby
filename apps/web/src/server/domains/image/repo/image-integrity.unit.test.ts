import { deflateSync } from "node:zlib";

import { describe, expect, it } from "vitest";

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
    await expect(
      inspectImageFile(webpHeader(300, 200), "image/webp"),
    ).resolves.toMatchObject({
      width: 300,
      height: 200,
      detectedContentType: "image/webp",
      renderStatus: "unverified",
    });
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
