import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { expect, it, vi } from "vite-plus/test";

import { createVendorLogoService } from "./vendor-logo.service";

type LogoPorts = Parameters<
  typeof createVendorLogoService<null, null, string, string>
>[0];

function fixture(replace: LogoPorts["replaceVendorLogo"]) {
  const read = vi.fn(async () => {
    throw new Error("synthetic response read failure");
  });
  const removeNew = vi.fn(async () => {});
  const removeOld = vi.fn(async () => {});
  const service = createVendorLogoService({
    contentTypeToExtension: () => "png",
    generateImageKey: () => "synthetic-new-key",
    deleteUploadedObject: removeNew,
    deleteDetachedObjects: removeOld,
    filenameForContentType: () => "synthetic.png",
    getVendor: async () => ({ website: "https://example.com" }),
    readVendorById: read,
    replaceVendorLogo: replace,
    fetchResponse: async () =>
      new Response(new Uint8Array([1]), {
        headers: { "content-type": "image/png" },
      }),
    inspect: async () => ({
      contentType: "image/png",
      detectedContentType: "image/png",
      width: 64,
      height: 64,
      sha256: "a".repeat(64),
      renderStatus: "verified",
      storageStatus: "available",
      verifiedAt: new Date("2026-09-01T19:00:00Z"),
    }),
    upload: async () => {},
  } satisfies LogoPorts);
  return {
    attach: () =>
      service.fetchAndAttachVendorLogo(
        null,
        parseShortcodeFor("vendor", "VEN-TST2"),
        null,
      ),
    read,
    removeNew,
    removeOld,
  };
}

it("keeps the new object when response hydration fails after the attachment commits", async () => {
  const { attach, removeNew, removeOld } = fixture(
    async (_db, _input, _actor, storage) => {
      storage.onReadyToCommit();
      await storage.deleteDetachedObjects(["synthetic-old-key"]);
      return "synthetic-vendor";
    },
  );
  await expect(attach()).rejects.toThrow("synthetic response read failure");
  expect(removeOld).toHaveBeenCalledWith(["synthetic-old-key"]);
  expect(removeNew).not.toHaveBeenCalled();
});

it("cleans up the new object when the replacement is rejected before commit", async () => {
  const { attach, read, removeNew, removeOld } = fixture(async () => {
    throw new Error("synthetic stale website");
  });
  await expect(attach()).rejects.toThrow("synthetic stale website");
  expect(removeNew).toHaveBeenCalledWith("synthetic-new-key");
  expect(removeOld).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it("keeps the new object after a lost commit acknowledgment", async () => {
  const { attach, removeNew, removeOld } = fixture(
    async (_db, _input, _actor, storage) => {
      storage.onReadyToCommit();
      throw new Error("synthetic connection loss during commit");
    },
  );
  await expect(attach()).rejects.toThrow(
    "synthetic connection loss during commit",
  );
  expect(removeNew).not.toHaveBeenCalled();
  expect(removeOld).not.toHaveBeenCalled();
});
