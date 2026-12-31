import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import lockfile from "proper-lockfile";
import { z } from "zod";

import {
  demoHouseholdDirectory,
  readDemoHousehold,
} from "cubby/demo-household";
import { APPLE_APP_IDENTITIES } from "@cubby/schemas/values/apple-app-identity";

const screenshotLabel = "cubby_demo_screenshot";
// Reserved by PhotoAnalysisStore only in Debug simulator builds.
const fixtureVersion = 2147483647;
const referenceDate = Date.UTC(2001, 0, 1);
const simctl = (...args: string[]) =>
  execFileSync("xcrun", ["simctl", ...args], { encoding: "utf8" }).trim();

async function main() {
  const [udid, extra] = process.argv.slice(2);
  if (
    process.platform !== "darwin" ||
    !udid ||
    !z.uuid().safeParse(udid).success ||
    extra
  ) {
    throw new Error(
      "Usage on macOS: pnpm demo:sim <booted-iOS-simulator-UDID>",
    );
  }
  const { devices } = z
    .object({
      devices: z.record(
        z.string(),
        z.array(
          z.object({
            udid: z.string(),
            dataPath: z.string(),
            state: z.string(),
          }),
        ),
      ),
    })
    .parse(JSON.parse(simctl("list", "devices", "booted", "-j")));
  const device = Object.entries(devices)
    .filter(([runtime]) => runtime.includes(".iOS-"))
    .flatMap(([, list]) => list)
    .find(
      (candidate) =>
        candidate.udid.toLowerCase() === udid.toLowerCase() &&
        candidate.state === "Booted",
    );
  if (!device) throw new Error(`No booted iOS simulator with UDID ${udid}.`);

  const overrides = simctl(
    "spawn",
    device.udid,
    "launchctl",
    "print-disabled",
    "system",
  );
  const disabled = [
    "com.apple.assetsd",
    "com.apple.photoanalysisd",
    "com.apple.Maps.mapssyncd",
  ].filter((label) => overrides.includes(`"${label}" => disabled`));
  if (disabled.length) {
    throw new Error(
      `Simulator services are disabled: ${disabled.join(", ")}. Run simslim enable ${device.udid} photos,com.apple.Maps.mapssyncd and retry.`,
    );
  }

  const { bundleIdentifier, productName } = APPLE_APP_IDENTITIES.production;
  const app = simctl("get_app_container", device.udid, bundleIdentifier, "app");
  if (
    ![productName, `${productName}.debug.dylib`].some((name) => {
      const path = join(app, name);
      return existsSync(path) && readFileSync(path).includes(screenshotLabel);
    })
  ) {
    throw new Error(
      "Install a Debug Cubby build from this checkout on the selected simulator.",
    );
  }
  const data = simctl(
    "get_app_container",
    device.udid,
    bundleIdentifier,
    "data",
  );
  const cachePath = join(
    data,
    "Library",
    "Application Support",
    productName,
    "PhotoAnalysis.sqlite",
  );
  if (!existsSync(cachePath)) {
    throw new Error(
      "Open Cubby's Photos picker once to initialize PhotoAnalysis.sqlite, then retry.",
    );
  }

  const { photos } = await readDemoHousehold();
  const libraryPath = join(
    device.dataPath,
    "Media",
    "PhotoData",
    "Photos.sqlite",
  );
  const unlock = await lockfile.lock(libraryPath, { realpath: false });
  try {
    // CoreSimulator imports through addmedia. The Photos database is read-only here and
    // only supplies the PhotoKit UUIDs for the fixture's original filenames.
    const library = new DatabaseSync(libraryPath, { readOnly: true });
    const cache = new DatabaseSync(cachePath);
    try {
      const lookup = library.prepare(`
        SELECT asset.ZUUID AS uuid, asset.ZDATECREATED AS captured,
               asset.ZLATITUDE AS latitude, asset.ZLONGITUDE AS longitude
        FROM ZASSET asset JOIN ZADDITIONALASSETATTRIBUTES attributes
          ON attributes.Z_PK = asset.ZADDITIONALATTRIBUTES
        WHERE attributes.ZORIGINALFILENAME = ? AND asset.ZTRASHEDSTATE = 0
      `);
      const missing = photos.filter(
        ({ file }) => lookup.all(file).length === 0,
      );
      if (missing.length) {
        simctl(
          "addmedia",
          device.udid,
          ...missing.map(({ file }) =>
            fileURLToPath(new URL(`photos/${file}`, demoHouseholdDirectory)),
          ),
        );
      }
      // addmedia can return before assetsd commits the insert.
      for (
        let attempt = 0;
        attempt < 20 && photos.some(({ file }) => !lookup.get(file));
        attempt++
      ) {
        await setTimeout(250);
      }

      const assets = photos.map((photo) => {
        const rows = lookup.all(photo.file);
        if (rows.length !== 1)
          throw new Error(
            `Expected one imported asset for ${photo.file}, found ${rows.length}.`,
          );
        const row = z
          .object({
            uuid: z.uuid(),
            captured: z.number(),
            latitude: z.number().nullable(),
            longitude: z.number().nullable(),
          })
          .parse(rows[0]);
        return { photo, row };
      });

      for (const { photo, row } of assets) {
        const seconds = (Date.parse(photo.capturedAt) - referenceDate) / 1000;
        if (
          Math.abs(row.captured - seconds) > 1 ||
          (photo.gps &&
            (Math.abs((row.latitude ?? Infinity) - photo.gps.latitude) >
              0.00001 ||
              Math.abs((row.longitude ?? Infinity) - photo.gps.longitude) >
                0.00001))
        ) {
          throw new Error(
            `Photos has different capture metadata for ${photo.file}. Remove that fixture photo from Photos and retry.`,
          );
        }
      }

      cache.exec("PRAGMA busy_timeout = 5000");
      const upsert = cache.prepare(`
        INSERT INTO photo_analysis (local_identifier, categories, top_labels, classify_version, classified_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(local_identifier) DO UPDATE SET
          categories = excluded.categories, top_labels = excluded.top_labels,
          classify_version = excluded.classify_version, classified_at = excluded.classified_at
      `);
      cache.exec("BEGIN IMMEDIATE");
      try {
        for (const { photo, row } of assets) {
          const labels = photo.screenshot
            ? [...photo.labels, { identifier: screenshotLabel, confidence: 1 }]
            : photo.labels;
          const categories = photo.labels.some(
            ({ identifier, confidence }) =>
              identifier === "food" && confidence >= 0.3,
          )
            ? ["food"]
            : [];
          upsert.run(
            `${row.uuid}/L0/001`,
            Buffer.from(JSON.stringify(categories)),
            Buffer.from(JSON.stringify(labels)),
            fixtureVersion,
            row.captured,
          );
        }
        cache.exec("COMMIT");
      } catch (error) {
        cache.exec("ROLLBACK");
        throw error;
      }
      console.log(
        `Added ${missing.length} photos and seeded ${assets.length} classifications on ${device.udid}.`,
      );
    } finally {
      library.close();
      cache.close();
    }
  } finally {
    await unlock();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
