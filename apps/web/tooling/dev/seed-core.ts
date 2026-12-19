import { Buffer } from "node:buffer";
import type { R2Bucket } from "@cloudflare/workers-types";
import { seedUpcLookupFixture } from "./upc-fixture";
import { assertDevDatabaseUrl } from "./state";

import boots from "../../tests/e2e/fixtures/synthetic-wardrobe-boots.png?inline";
import label from "../../tests/e2e/fixtures/synthetic-wardrobe-label.png?inline";
import shirt from "../../tests/e2e/fixtures/synthetic-wardrobe-shirt.png?inline";
import type { FixtureImageReader } from "../scenarios/corpus";
import { seedFixturePack, type AuthPost } from "./fixture-pack";

const images = { boots, label, shirt };

// workerd has no checkout files; Vite inlines the PNGs as data URLs.
const readBundledImage: FixtureImageReader = async (name) => {
  const dataUrl = images[name];
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
};

async function ensureFixtureImages(options: {
  origin: string;
  bucket: string;
  keyPrefix: string;
  mediaBucket?: Pick<R2Bucket, "head" | "put">;
}): Promise<void> {
  // R2 can be cleared independently of PostgreSQL. Check and restore all three
  // synthetic fixture images concurrently, preferring the direct R2 binding
  // inside the dev Worker to skip loopback HTTP overhead.
  await Promise.all(
    (["shirt", "boots", "label"] as const).map(async (name) => {
      const key = `${options.keyPrefix}/household/${name}.png`;
      if (options.mediaBucket) {
        const present = await options.mediaBucket.head(key);
        if (!present) {
          await options.mediaBucket.put(
            key,
            new Uint8Array(await readBundledImage(name)),
            { httpMetadata: { contentType: "image/png" } },
          );
        }
        return;
      }
      const url = `${options.origin}/__local-storage/s3/${options.bucket}/${key}`;
      const present = await fetch(url, { method: "HEAD" });
      if (present.status === 404) {
        const restored = await fetch(url, {
          method: "PUT",
          headers: { "Content-Type": "image/png" },
          body: new Uint8Array(await readBundledImage(name)),
        });
        if (!restored.ok)
          throw new Error(
            `Restoring fixture image failed: ${restored.status} ${await restored.text()}`,
          );
      } else if (!present.ok)
        throw new Error(
          `Reading fixture image failed: ${present.status} ${await present.text()}`,
        );
    }),
  );
}

/** Seed directly into the local Worker and repair missing R2 bytes on restart. */
export async function seedCoreFixtures(options: {
  databaseUrl: string;
  origin: string;
  bucket: string;
  keyPrefix: string;
  post: AuthPost;
  mediaBucket?: Pick<R2Bucket, "head" | "put">;
}): Promise<void> {
  assertDevDatabaseUrl(options.databaseUrl);
  await ensureFixtureImages(options);
  await seedFixturePack(options.databaseUrl, "core", options.post, async () => {
    const { seedCorpus } = await import("../scenarios/corpus");
    return async (pool, userId) => {
      await Promise.all([
        seedCorpus(
          pool,
          userId,
          {
            storageOrigin: `${options.origin}/__local-storage/s3`,
            bucket: options.bucket,
            keyPrefix: options.keyPrefix,
          },
          readBundledImage,
        ),
        seedUpcLookupFixture(pool),
      ]);
    };
  });
}
