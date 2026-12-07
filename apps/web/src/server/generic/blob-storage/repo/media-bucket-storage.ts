import { getMediaBucket } from "~/server/cf-env";
import { registerProductionBlobStorage } from "~/server/generic/blob-storage/repo/blob-storage";

let registered = false;

/** Bind the default R2 `MEDIA_BUCKET` adapter without pulling S3 or entity schemas. */
export function registerMediaBlobStorage(): void {
  if (registered) return;
  registered = true;
  registerProductionBlobStorage({
    put: async (key, bytes, contentType) => {
      const bucket = getMediaBucket();
      if (!bucket) {
        throw new Error("MEDIA_BUCKET binding is required to write blobs");
      }
      await bucket.put(key, bytes, { httpMetadata: { contentType } });
    },
    get: async (key) => {
      const bucket = getMediaBucket();
      if (!bucket) {
        throw new Error("MEDIA_BUCKET binding is required to read blobs");
      }
      const object = await bucket.get(key);
      if (!object) {
        throw new Error(`Failed to read ${key}: 404 Not Found`);
      }
      return new Uint8Array(await object.arrayBuffer());
    },
    delete: async (key) => {
      const bucket = getMediaBucket();
      if (!bucket) {
        throw new Error("MEDIA_BUCKET binding is required to delete blobs");
      }
      await bucket.delete(key);
    },
  });
}
