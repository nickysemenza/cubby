/**
 * Builds the unpacked extension into `dist/` with no bundler and no installed
 * dependency (Node 24+ only).
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(root, "../..");
const src = join(root, "src");
const dist = join(root, "dist");
const toJs = async (file: string) =>
  stripTypeScriptTypes(await readFile(file, "utf8"), {
    mode: "strip",
  })
    .replaceAll("@cubby/schemas/retailer-registry", "./retailer-registry.js")
    .replaceAll(/(from\s+["']\.\/[^"']+)\.ts(["'])/gu, "$1.js$2");

function gitBuildLabel() {
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  try {
    const hash = git("rev-parse", "--short=8", "HEAD");
    const dirty = git("status", "--porcelain", "--untracked-files=normal");
    return hash + (dirty ? " · dirty" : "");
  } catch {
    return "source archive";
  }
}

const manifestPath = join(root, "manifest.json");
const { version } = JSON.parse(await readFile(manifestPath, "utf8")) as {
  version: string;
};
const buildLabel = `v${version} · ${gitBuildLabel()}`;

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await writeFile(
  join(dist, "retailer-registry.js"),
  await toJs(join(repo, "packages/schemas/src/retailer-registry.ts")),
);
for (const name of await readdir(src)) {
  const from = join(src, name);
  if (name.endsWith(".d.ts")) continue;
  if (name.endsWith(".ts"))
    await writeFile(
      join(dist, name.replace(/\.ts$/u, ".js")),
      await toJs(from),
    );
  else if (name === "options.html")
    await writeFile(
      join(dist, name),
      (await readFile(from, "utf8")).replace("__CUBBY_BUILD__", buildLabel),
    );
  else await cp(from, join(dist, name));
}
await cp(manifestPath, join(dist, "manifest.json"));
// The receipt engine (`src/receipt-engine.ts`) loads `cubby-receipt`, the Rust
// module the server also runs. wasm-pack writes it to `packages/wasm/receipt`.
const receipt = join(repo, "packages/wasm/receipt");
const receiptFiles = ["cubby_receipt_bg.js", "cubby_receipt_bg.wasm"];
const receiptBuilt = () =>
  receiptFiles.every((name) => existsSync(join(receipt, name)));
// Restores or builds it; a no-op inside an Nx task, whose graph owns `wasm`.
if (!receiptBuilt())
  execFileSync(process.execPath, [join(repo, "scripts/ensure.ts"), "wasm"], {
    stdio: "inherit",
  });
if (!receiptBuilt())
  throw new Error(
    `Receipt engine not built: run \`pnpm wasm\` to create ${receipt}`,
  );
for (const name of receiptFiles)
  await cp(join(receipt, name), join(dist, name));
await cp(
  join(repo, "packages/design-tokens/brand.css"),
  join(dist, "brand.css"),
);
await cp(
  join(repo, "packages/shared/src/captured-order.css"),
  join(dist, "captured-order.css"),
);
console.log(`Built ${dist}`);
