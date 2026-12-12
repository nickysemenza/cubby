import { vi } from "vite-plus/test";

import type { Database } from "~/server/db";
import { createPendingImageRecord } from "~/server/domains/image/repo/image";
import { productionImageStoragePorts } from "~/server/domains/image/repo/image-storage";

/** A 1×1 opaque PNG: renders, so staged-upload binding accepts it. */
export const ONE_PIXEL_PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  ),
  (character) => character.charCodeAt(0),
);

/**
 * Serve the image storage port from memory for an integration test that binds
 * client-staged uploads: Postgres is real, R2 is a map. `restore` puts the
 * production port back.
 */
export function stubStagedUploadStorage() {
  const objects = new Map<string, Uint8Array>();
  const storage = productionImageStoragePorts.objectStorage;
  const spies = [
    vi.spyOn(storage, "getObject").mockImplementation(async (key: string) => {
      const bytes = objects.get(key);
      return bytes
        ? new Response(new Uint8Array(bytes))
        : new Response(null, { status: 404 });
    }),
    vi.spyOn(storage, "upload").mockImplementation(async ({ key, body }) => {
      objects.set(key, new Uint8Array(body));
    }),
    vi.spyOn(storage, "deleteObject").mockImplementation(async (key) => {
      objects.delete(key);
    }),
  ];
  return {
    objects,
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

/**
 * A client-staged upload: the PENDING row `image.uploadImage` mints, plus the
 * bytes its presigned PUT left at the staged key (none when `bytes` is null,
 * as if the PUT never completed).
 */
export async function createStagedUpload(
  db: Database,
  objects: Map<string, Uint8Array>,
  name: string,
  bytes: Uint8Array | null = ONE_PIXEL_PNG,
  contentType = "image/png",
) {
  const key = `staged/${name}-${crypto.randomUUID()}.png`;
  const row = await createPendingImageRecord(db, {
    key,
    filename: `${name}.png`,
    contentType,
    size: bytes?.byteLength ?? ONE_PIXEL_PNG.byteLength,
  });
  if (bytes) objects.set(key, bytes);
  return { ...row, key };
}
