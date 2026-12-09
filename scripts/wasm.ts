import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, command, rustFingerprint } from "./rust-fingerprint.ts";

// Without these, generated packages/wasm is absent and every check that follows
// its importers reports them as broken or unused.
function requireWasmToolchain() {
  const missing = ["cargo", "rustc", "wasm-pack"].filter(
    (tool) => spawnSync(tool, ["--version"], { stdio: "ignore" }).error,
  );
  if (missing.length > 0)
    throw new Error(
      `WASM toolchain not found on PATH: ${missing.join(", ")}. cargo and rustc must be rustup's proxies (Homebrew: /opt/homebrew/opt/rustup/bin).\nPATH=${process.env.PATH}`,
    );
}

const ADAPTER_FILES = [
  "packages/wasm/package.json",
  "packages/wasm/.gitignore",
  "packages/wasm/workerd.js",
  "packages/wasm/media-workerd.js",
  "packages/wasm/media-node.js",
  "packages/wasm/html-workerd.js",
  "packages/wasm/html-node.js",
] as const;

function appendResetHelper(jsPath: string) {
  const source = readFileSync(jsPath, "utf8");
  for (const needle of [
    "let wasmModule, wasmInstance, wasm;",
    "cachedDataViewMemory0 = null;",
    "cachedUint8ArrayMemory0 = null;",
  ]) {
    if (!source.includes(needle)) {
      throw new Error(
        `Unexpected wasm-bindgen output in ${jsPath}: missing "${needle}"`,
      );
    }
  }
  const helper = `
export function __cubby_reset_instance() {
  wasm = undefined;
  wasmInstance = undefined;
  wasmModule = undefined;
  cachedDataViewMemory0 = null;
  cachedUint8ArrayMemory0 = null;
}
`;
  if (!source.includes("export function __cubby_reset_instance()")) {
    writeFileSync(jsPath, `${source}${helper}`, "utf8");
  }
}

export function prepareWasm(mode: string | undefined, runTarget: () => void) {
  // wasm-pack accepts only --release; workspace member profiles are ignored.
  // Fingerprinting and building use these same settings.
  process.env.CARGO_TARGET_DIR ??= join(homedir(), ".cache/cubby/cargo-target");
  Object.assign(process.env, {
    CARGO_PROFILE_RELEASE_OPT_LEVEL: "z",
    CARGO_PROFILE_RELEASE_LTO: "true",
    CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "1",
    CARGO_PROFILE_RELEASE_PANIC: "abort",
    CARGO_PROFILE_RELEASE_INCREMENTAL: "false",
  });
  const fingerprint = () => {
    const tools = [
      command("wasm-pack", ["--version"]),
      readFileSync(fileURLToPath(import.meta.url), "utf8"),
      readFileSync(join(ROOT, "scripts/ensure.ts"), "utf8"),
      ...ADAPTER_FILES.map((file) => readFileSync(join(ROOT, file), "utf8")),
    ];
    try {
      tools.push(command("wasm-opt", ["--version"]));
    } catch {
      tools.push("wasm-pack-managed optimizer");
    }
    return rustFingerprint(
      join(ROOT, "Cargo.toml"),
      ["recipebridge", "cubby-media", "cubby-html", "recipebridge-cookbook"],
      tools,
      ["recipebridge/wasm", "cubby-media/wasm", "cubby-html/wasm"],
    );
  };
  // Check before delegating too: a nested Nx run hides its task's output. Inside
  // an Nx task, its `wasm` dependency already checked.
  if (mode !== undefined || process.env.NX_TASK_TARGET_PROJECT === undefined)
    requireWasmToolchain();
  if (mode === "--fingerprint") console.log(fingerprint());
  else if (mode === "--build") {
    for (const [output, source, flags, resetJsFile] of [
      // Unified core WASM shared by browser and Cloudflare Worker.
      [
        "recipebridge",
        "crates/recipebridge",
        ["--", "--features", "wasm"],
        null,
      ],
      // Worker-only image codecs (`--target web` gives clean `initSync` +
      // `__cubby_reset_instance` so `workerd` reclaims linear memory after
      // heavy decodes or codec traps).
      [
        "media",
        "crates/cubby-media",
        ["--target", "web", "--", "--features", "wasm"],
        "cubby_media.js",
      ],
      // Worker-only HTML compaction and recipe scraping (`--target web` gives
      // lazy `initSync` so non-HTML Worker isolates never instantiate html5ever).
      [
        "html",
        "crates/cubby-html",
        ["--target", "web", "--", "--features", "wasm"],
        "cubby_html.js",
      ],
      // Browser cookbook Web Worker only.
      ["cookbook", "crates/cookbook-wasm", [], null],
    ] as const) {
      const outDir = join(ROOT, "packages/wasm", output);
      execFileSync(
        "wasm-pack",
        [
          "build",
          "--no-pack",
          "--out-dir",
          outDir,
          join(ROOT, source),
          ...flags,
        ],
        { cwd: ROOT, stdio: "inherit" },
      );
      if (resetJsFile) {
        appendResetHelper(join(outDir, resetJsFile));
      }
    }
  } else runTarget();
}
