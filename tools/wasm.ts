import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  ROOT,
  cargoMetadata,
  rustFingerprintForGraph,
} from "./rust-fingerprint.ts";

// Both wasm-pack and Cargo's fingerprint read these inputs.
const WASM_BUILDS: readonly {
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

type WasmArtifact = "wasm" | "capture-web";

/** `wasm` is every module the web app loads; `capture-web` is the extension module. */
const selectBuilds = (artifact: WasmArtifact) =>
  WASM_BUILDS.filter(({ output }) =>
    artifact === "wasm" ? output !== "capture-web" : output === "capture-web",
  );

// Fingerprinting and building use these same settings.
function applyBuildSettings() {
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
}

export interface WasmArtifactKeys {
  readonly keys: Record<WasmArtifact, string>;
  /** Sorted directories of all local Cargo packages (including external `[patch]` checkouts). */
  readonly localRoots: readonly string[];
}

/** Everything the WASM builds read outside the checkout; tools/ensure.ts keys each cached build with it. */
export async function wasmArtifactKeys(): Promise<WasmArtifactKeys> {
  applyBuildSettings();
  // Cargo unifies shared dependency features. The standalone key parity test
  // flags when capture-web needs its own metadata resolution again.
  const features = [
    ...new Set(
      WASM_BUILDS.flatMap(({ crate, feature }) =>
        feature ? [`${crate}/${feature}`] : [],
      ),
    ),
  ];
  // Start the independent version probes before resolving the Cargo graph.
  const run = promisify(execFile);
  const [pack, optimizer, rustc, graph] = await Promise.all([
    run("wasm-pack", ["--version"], { cwd: ROOT }),
    run("wasm-opt", ["--version"], { cwd: ROOT }).catch(() => undefined),
    run("rustc", ["-vV"], { cwd: ROOT }),
    Promise.resolve().then(() =>
      cargoMetadata(join(ROOT, "Cargo.toml"), features, true),
    ),
  ]);
  const tools = [
    pack.stdout,
    optimizer?.stdout ?? "wasm-pack-managed optimizer",
  ];
  const fingerprint = (artifact: WasmArtifact) =>
    rustFingerprintForGraph(
      graph,
      selectBuilds(artifact).map(({ crate }) => crate),
      [...tools, artifact],
      ["CARGO_TARGET_DIR"],
      rustc.stdout,
    );
  const localRoots = [
    ...new Set(
      graph.packages
        .filter((pkg) => pkg.source === null)
        .map((pkg) => dirname(pkg.manifest_path)),
    ),
  ].sort();
  return {
    keys: {
      "capture-web": fingerprint("capture-web"),
      wasm: fingerprint("wasm"),
    },
    localRoots,
  };
}

/** Everything the WASM builds read outside the checkout; tools/ensure.ts keys each cached build with it. */
export async function wasmFingerprints(): Promise<
  Record<WasmArtifact, string>
> {
  return (await wasmArtifactKeys()).keys;
}

const moduleFile = ({ crate, output }: (typeof WASM_BUILDS)[number]) =>
  join(ROOT, "packages/wasm", output, `${crate.replaceAll("-", "_")}_bg.wasm`);

export const WASM_MODULE_FILES: readonly string[] = WASM_BUILDS.map(moduleFile);
export const CAPTURE_WEB_MODULE_FILE = moduleFile(
  selectBuilds("capture-web")[0]!,
);

const isValidModule = (path: string) => {
  try {
    return WebAssembly.validate(readFileSync(path));
  } catch {
    return false;
  }
};

async function buildOneWasm(
  build: (typeof WASM_BUILDS)[number],
): Promise<void> {
  const { crate, directory = crate, output, feature, target } = build;
  // `--log-level warn` drops wasm-pack's info banner, which names the
  // absolute output directory. A cache hit replays the log in every
  // checkout, so that path would point at whichever worktree built it.
  // Warnings, errors and cargo's own output still print, and a failure
  // still throws.
  try {
    const { stdout, stderr } = await new Promise<{
      stdout: string;
      stderr: string;
    }>((resolve, reject) => {
      execFile(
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
        { cwd: ROOT, maxBuffer: 20 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            const err =
              error instanceof Error ? error : new Error(String(error));
            Object.assign(err, { stdout, stderr });
            reject(err);
          } else {
            resolve({ stdout, stderr });
          }
        },
      );
    });
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
  } catch (error) {
    if (error && typeof error === "object") {
      const { stdout, stderr } = error as {
        stdout?: string | Buffer;
        stderr?: string | Buffer;
      };
      if (stdout) process.stdout.write(stdout);
      if (stderr) process.stderr.write(stderr);
    }
    throw error;
  }
  // A zero-byte cookbook module was once restored as a successful cache
  // hit. Reject invalid wasm-pack output before the task can be cached.
  if (!isValidModule(moduleFile(build)))
    throw new Error(`Invalid WASM module: ${moduleFile(build)}`);
  console.log(`wasm: built packages/wasm/${output}`);
}

async function buildWasm(builds: readonly (typeof WASM_BUILDS)[number][]) {
  if (builds.length === 0) return;
  applyBuildSettings();
  // Cargo serializes its own target-dir lock cleanly while wasm-bindgen and
  // wasm-opt run concurrently into disjoint output directories. Keep at most
  // 2 parallel wasm-pack workers so multi-threaded wasm-opt leaves CPU cores
  // for parallel generator/capture-web tasks and stays within CI memory bounds.
  const concurrency = Math.min(builds.length, 2);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < builds.length) {
      const build = builds[nextIndex++]!;
      await buildOneWasm(build);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
}

/**
 * Every module, including the extension's, must be a valid WebAssembly
 * binary after the graph runs. A cache restore or local edit that left one
 * missing or invalid is rebuilt in place.
 */
async function validateWasm() {
  const broken = WASM_BUILDS.filter(
    (build) => !isValidModule(moduleFile(build)),
  );
  for (const { output } of broken)
    console.warn(
      `wasm: packages/wasm/${output} is missing or invalid; rebuilding`,
    );
  await buildWasm(broken);
}

export async function prepareWasm(
  mode: "--build" | "--validate",
  artifact: WasmArtifact,
): Promise<void> {
  if (mode === "--build") await buildWasm(selectBuilds(artifact));
  else await validateWasm();
}
