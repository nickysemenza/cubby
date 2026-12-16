import { execFileSync, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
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

// Both wasm-pack and Cargo's fingerprint read these inputs.
const builds: readonly {
  crate: string;
  output: string;
  directory?: string;
  feature?: string;
  target?: string;
}[] = [
  { crate: "recipebridge", output: "recipebridge", feature: "wasm" },
  { crate: "cubby-media", output: "media", feature: "wasm" },
  { crate: "cubby-html", output: "html", feature: "wasm" },
  { crate: "cubby-capture", output: "capture", feature: "wasm" },
  // Manifest V3 loads the same capture crate as a web module.
  {
    crate: "cubby-capture",
    output: "capture-web",
    feature: "wasm",
    target: "web",
  },
  {
    crate: "recipebridge-cookbook",
    output: "cookbook",
    directory: "cookbook-wasm",
  },
];

export function prepareWasm(mode: string) {
  requireWasmToolchain();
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
  if (mode === "--fingerprint") {
    const tools = [command("wasm-pack", ["--version"])];
    try {
      tools.push(command("wasm-opt", ["--version"]));
    } catch {
      tools.push("wasm-pack-managed optimizer");
    }
    console.log(
      rustFingerprint(
        join(ROOT, "Cargo.toml"),
        [...new Set(builds.map(({ crate }) => crate))],
        tools,
        [
          ...new Set(
            builds.flatMap(({ crate, feature }) =>
              feature ? [`${crate}/${feature}`] : [],
            ),
          ),
        ],
      ),
    );
  } else if (mode === "--build") {
    for (const {
      crate,
      directory = crate,
      output,
      feature,
      target,
    } of builds) {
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
          join(ROOT, "crates", directory),
          ...(target ? ["--target", target] : []),
          ...(feature ? ["--", "--features", feature] : []),
        ],
        { cwd: ROOT, stdio: "inherit" },
      );
      console.log(`wasm: built packages/wasm/${output}`);
    }
  }
}
