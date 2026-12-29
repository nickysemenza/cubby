import { deflateSync } from "node:zlib";

import { describe, expect, it } from "vite-plus/test";

import { captureContent } from "./blank-capture";

const encode = (text: string) => new TextEncoder().encode(text);

/** One-page PDF with a classic cross-reference table and a Flate content stream. */
function pdf(content: string) {
  const stream = deflateSync(encode(content));
  const bytes = [...encode("%PDF-1.4\n")];
  const offsets = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << >> >>",
  ].map((dict, index) => {
    const offset = bytes.length;
    bytes.push(...encode(`${index + 1} 0 obj\n${dict}\nendobj\n`));
    return offset;
  });
  offsets.push(bytes.length);
  bytes.push(
    ...encode(
      `4 0 obj\n<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`,
    ),
    ...stream,
    ...encode("\nendstream\nendobj\n"),
  );
  const xref = bytes.length;
  bytes.push(
    ...encode("xref\n0 5\n0000000000 65535 f \n"),
    ...encode(
      offsets
        .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
        .join(""),
    ),
    ...encode(
      `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
    ),
  );
  return Uint8Array.from(bytes);
}

const u32 = (value: number) =>
  Uint8Array.of(
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  );

function chunk(type: string, data: Uint8Array) {
  return Uint8Array.from([
    ...u32(data.length),
    ...encode(type),
    ...data,
    0,
    0,
    0,
    0,
  ]);
}

/** An 8-bit RGB PNG, every row unfiltered. */
function rgbPng(width: number, height: number, ink: (x: number) => boolean) {
  const header = Uint8Array.from([
    ...u32(width),
    ...u32(height),
    8,
    2,
    0,
    0,
    0,
  ]);
  const rows: number[] = [];
  for (let y = 0; y < height; y += 1) {
    rows.push(0);
    for (let x = 0; x < width; x += 1)
      rows.push(...(ink(x + y * width) ? [0, 0, 0] : [255, 255, 255]));
  }
  return Uint8Array.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk("IHDR", header),
    ...chunk("IDAT", new Uint8Array(deflateSync(Uint8Array.from(rows)))),
    ...chunk("IEND", new Uint8Array()),
  ]);
}

describe("blank browser capture detection", () => {
  it("keeps blank and painted PDF pages eligible as documents", async () => {
    await expect(
      captureContent(pdf("1 1 1 rg 0 0 612 792 re f\n"), "application/pdf"),
    ).resolves.toBe("unknown");
    await expect(
      captureContent(pdf("0 0 100 100 re f\n"), "application/pdf"),
    ).resolves.toBe("unknown");
  });

  it("reads a uniform screenshot as blank and an inked one as content", async () => {
    await expect(
      captureContent(
        rgbPng(40, 40, () => false),
        "image/png",
      ),
    ).resolves.toBe("blank");
    await expect(
      captureContent(
        rgbPng(40, 40, (pixel) => pixel % 7 === 0),
        "image/png",
      ),
    ).resolves.toBe("content");
  });

  it("leaves formats it cannot read counting as documents", async () => {
    await expect(
      captureContent(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0), "image/jpeg"),
    ).resolves.toBe("unknown");
  });
});
