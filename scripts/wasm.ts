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
      `WASM toolchain not found on PATH: ${missing.join(", ")}. cargo and rustc must be rustup's proxies (Homebrew: /opt/homebrew/opt/rustup/bin); see docs/local-development.md#toolchain.\nPATH=${process.env.PATH}`,
    );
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
      readFileSync(join(ROOT, "packages/wasm/package.json"), "utf8"),
      readFileSync(join(ROOT, "packages/wasm/.gitignore"), "utf8"),
      readFileSync(join(ROOT, "packages/wasm/workerd.js"), "utf8"),
    ];
    try {
      tools.push(command("wasm-opt", ["--version"]));
    } catch {
      tools.push("wasm-pack-managed optimizer");
    }
    return rustFingerprint(
      join(ROOT, "Cargo.toml"),
      ["recipebridge", "recipebridge-cookbook"],
      tools,
      ["recipebridge/default", "recipebridge/wasm"],
    );
  };
  // Check before delegating too: a nested Nx run hides its task's output. Inside
  // an Nx task, its `wasm` dependency already checked.
  if (mode !== undefined || process.env.NX_TASK_TARGET_PROJECT === undefined)
    requireWasmToolchain();
  if (mode === "--fingerprint") console.log(fingerprint());
  else if (mode === "--build") {
    for (const [output, source, flags] of [
      ["worker", "recipebridge", ["--", "--features", "wasm"]],
      [
        "browser",
        "recipebridge",
        ["--", "--no-default-features", "--features", "wasm"],
      ],
      ["cookbook", "cookbook-wasm", []],
    ] as const) {
      execFileSync(
        "wasm-pack",
        [
          "build",
          "--no-pack",
          "--out-dir",
          join(ROOT, "packages/wasm", output),
          join(ROOT, source),
          ...flags,
        ],
        { cwd: ROOT, stdio: "inherit" },
      );
    }
  } else runTarget();
}
