import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ROOT, command, rustFingerprint } from "./rust-fingerprint.ts";

// Both wasm-pack and Cargo's fingerprint read these inputs.
const wasmBuilds: readonly {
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
  // The extension shares Cargo's capture build and needs different JS bindings.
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

export function prepareWasm(mode: string, artifact: string) {
  const builds = wasmBuilds.filter(({ output }) =>
    artifact === "wasm" ? output !== "capture-web" : output === artifact,
  );
  if (builds.length === 0)
    throw new Error(`Unknown WASM artifact: ${artifact}`);
  // Fingerprinting and building use these same settings.
  process.env.CARGO_TARGET_DIR ??= join(homedir(), ".cache/cubby/cargo-target");
  if (!process.env.CI) {
    process.env.CARGO_BUILD_JOBS ??= "3";
  }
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
    const member = builds.length === 1 ? builds[0] : undefined;
    const manifest = member
      ? join(ROOT, "crates", member.directory ?? member.crate, "Cargo.toml")
      : join(ROOT, "Cargo.toml");
    console.log(
      rustFingerprint(
        manifest,
        builds.map(({ crate }) => crate),
        [...tools, artifact],
        builds.flatMap(({ crate, feature }) =>
          feature ? [`${crate}/${feature}`] : [],
        ),
        ["CARGO_TARGET_DIR"],
        true,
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
      // A zero-byte cookbook module was restored as a successful Nx hit.
      // Reject invalid wasm-pack output before Nx can cache it.
      const binary = join(
        ROOT,
        "packages/wasm",
        output,
        `${crate.replaceAll("-", "_")}_bg.wasm`,
      );
      if (!WebAssembly.validate(readFileSync(binary)))
        throw new Error(`Invalid WASM module: ${binary}`);
      console.log(`wasm: built packages/wasm/${output}`);
    }
  }
}
