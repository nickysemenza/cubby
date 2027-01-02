import { deflateSync } from "node:zlib";

function crc32(bytes: Uint8Array): number {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return ~crc >>> 0;
}

export function pngChunk(
  type: string,
  data: Uint8Array,
  options?: { crc?: number; zeroCrc?: boolean },
): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array([...new TextEncoder().encode(type), ...data]);
  const view = new DataView(new ArrayBuffer(body.length + 8));
  view.setUint32(0, data.length);
  new Uint8Array(view.buffer).set(body, 4);
  const crc = options?.zeroCrc ? 0 : (options?.crc ?? crc32(body));
  view.setUint32(body.length + 4, crc);
  return new Uint8Array(view.buffer);
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function buildPng(
  width: number,
  height: number,
  colorType: 2 | 6,
  rows: Uint8Array,
  options?: { extraChunks?: Uint8Array[]; zeroCrc?: boolean },
): Uint8Array<ArrayBuffer> {
  const header = new DataView(new ArrayBuffer(13));
  header.setUint32(0, width);
  header.setUint32(4, height);
  header.setUint8(8, 8);
  header.setUint8(9, colorType);
  const chunkOpts = options?.zeroCrc ? { zeroCrc: true } : undefined;
  const chunks = [
    new Uint8Array(PNG_SIGNATURE),
    pngChunk("IHDR", new Uint8Array(header.buffer), chunkOpts),
    ...(options?.extraChunks ?? []),
    pngChunk("IDAT", new Uint8Array(deflateSync(rows)), chunkOpts),
    pngChunk("IEND", new Uint8Array(), chunkOpts),
  ];
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
