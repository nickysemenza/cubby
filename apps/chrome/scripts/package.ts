/**
 * Private local archive of the unpacked build, for loading into a dedicated
 * Chrome profile with "Load unpacked". Never uploaded to a store or release.
 */
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const build = spawnSync(process.execPath, [join(root, "scripts/build.ts")], {
  stdio: "inherit",
});
if (build.status !== 0) process.exit(build.status ?? 1);

const { version } = JSON.parse(
  await readFile(join(root, "manifest.json"), "utf8"),
) as { version: string };
const out = join(root, "out");
const archive = join(out, `cubby-capture-${version}.zip`);
await mkdir(out, { recursive: true });
await rm(archive, { force: true });
const zip = spawnSync("zip", ["-r", "-X", "-q", archive, "."], {
  cwd: join(root, "dist"),
  stdio: "inherit",
});
if (zip.status !== 0) process.exit(zip.status ?? 1);
console.log(archive);
