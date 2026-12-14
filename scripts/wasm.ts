import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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
  "packages/wasm/workerd-loader.js",
  "packages/wasm/workerd.js",
  "packages/wasm/media-workerd.js",
  "packages/wasm/html-workerd.js",
  "packages/wasm/capture-workerd.js",
] as const;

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
      ...ADAPTER_FILES.map((file) => readFileSync(join(ROOT, file), "utf8")),
    ];
    try {
      tools.push(command("wasm-opt", ["--version"]));
    } catch {
      tools.push("wasm-pack-managed optimizer");
    }
    return rustFingerprint(
      join(ROOT, "Cargo.toml"),
      [
        "recipebridge",
        "cubby-media",
        "cubby-html",
        "cubby-capture",
        "recipebridge-cookbook",
      ],
      tools,
      [
        "recipebridge/wasm",
        "cubby-media/wasm",
        "cubby-html/wasm",
        "cubby-capture/wasm",
      ],
    );
  };
  // Check before delegating too: a nested Nx run hides its task's output. Inside
  // an Nx task, its `wasm` dependency already checked.
  if (mode !== undefined || process.env.NX_TASK_TARGET_PROJECT === undefined)
    requireWasmToolchain();
  if (mode === "--fingerprint") console.log(fingerprint());
  else if (mode === "--build") {
    for (const [output, source, flags] of [
      // Unified core WASM shared by browser and Cloudflare Worker.
      ["recipebridge", "crates/recipebridge", ["--", "--features", "wasm"]],
      // Worker-only image codecs (`cubby-media`).
      ["media", "crates/cubby-media", ["--", "--features", "wasm"]],
      // Worker-only HTML compaction and recipe scraping (`cubby-html`).
      ["html", "crates/cubby-html", ["--", "--features", "wasm"]],
      // Post-DOM capture logic (`cubby-capture`) for the Worker and Node.
      ["capture", "crates/cubby-capture", ["--", "--features", "wasm"]],
      // The same crate for the Chrome extension's MV3 service worker, which
      // loads it with `fetch` + `WebAssembly.instantiateStreaming`.
      [
        "capture-web",
        "crates/cubby-capture",
        ["--target", "web", "--", "--features", "wasm"],
      ],
      // Browser cookbook Web Worker only.
      ["cookbook", "crates/cookbook-wasm", []],
    ] as const) {
      // `--log-level warn` drops wasm-pack's info banner, which names the
      // absolute output directory. Nx replays a cached task's log in every
      // checkout, so that path would point at whichever worktree built it.
      // Warnings, errors and cargo's own output still print, and a failure
      // still throws.
      execFileSync(
        "wasm-pack",
        [
          "--log-level",
          "warn",
          "build",
          "--no-pack",
          "--out-dir",
          join(ROOT, "packages/wasm", output),
          join(ROOT, source),
          ...flags,
        ],
        { cwd: ROOT, stdio: "inherit" },
      );
      console.log(`wasm: built packages/wasm/${output}`);
    }
  } else runTarget();
}
