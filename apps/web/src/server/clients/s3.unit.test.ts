import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { generatePresignedUploadUrl } from "./s3";

describe("generatePresignedUploadUrl", () => {
  afterEach(() => vi.useRealTimers());
  it("mints distinct query-signed Worker upload grants for different Content-Types", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const [jpegUrl, pngUrl] = await Promise.all([
      generatePresignedUploadUrl({
        key: "cubby-dev/images/item.jpg",
        contentType: "image/jpeg",
      }),
      generatePresignedUploadUrl({
        key: "cubby-dev/images/item.jpg",
        contentType: "image/png",
      }),
    ]);
    const jpeg = new URL(jpegUrl);
    const png = new URL(pngUrl);

    expect(jpeg.pathname).toBe("/api/uploads");
    expect(jpeg.searchParams.get("exp")).toMatch(/^\d+$/u);
    expect(png.searchParams.get("exp")).toBe(jpeg.searchParams.get("exp"));
    expect(jpeg.searchParams.get("token")).toBeTruthy();
    expect(png.searchParams.get("token")).toBeTruthy();
    expect(jpeg.searchParams.get("token")).not.toBe(
      png.searchParams.get("token"),
    );
  });
});
