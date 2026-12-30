import { afterEach, expect, it, vi } from "vite-plus/test";

import { prepareImageForTriage, triageImagePayload } from "./triage-image";

afterEach(() => vi.unstubAllGlobals());

it("rejects unsupported and oversized images before sending vision bytes", async () => {
  const bytes = new Uint8Array([1]);
  const oversized = new Uint8Array(4 * 1024 * 1024);
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn().mockRejectedValue(new Error("decoder failure")),
  );
  expect(triageImagePayload(oversized, "image/jpeg")).toBeNull();
  expect(await prepareImageForTriage(bytes, "image/gif")).toBeNull();
  expect(await prepareImageForTriage(oversized, "image/jpeg")).toBeNull();
  expect(await prepareImageForTriage(bytes, "IMAGE/JPG")).toEqual({
    bytes,
    mime: "image/jpeg",
  });
});
