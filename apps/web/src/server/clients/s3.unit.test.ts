import { describe, expect, it } from "vite-plus/test";

import { generatePresignedUploadUrl } from "./s3";

describe("generatePresignedUploadUrl", () => {
  it("mints distinct query-signed Worker upload grants for different Content-Types", async () => {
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
    expect(jpeg.searchParams.get("token")).toBeTruthy();
    expect(jpeg.searchParams.get("token")).not.toBe(
      png.searchParams.get("token"),
    );
  });
});
