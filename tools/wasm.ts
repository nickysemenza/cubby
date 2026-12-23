import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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

/**
 * Effective Cargo/wasm-pack build environment without mutating `process.env`.
 * Fingerprinting and building share this exact environment snapshot.
 */
export function wasmBuildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  env.CARGO_TARGET_DIR ??= join(homedir(), ".cache/cubby/cargo-target");
  if (!env.CI) {
    env.CARGO_BUILD_JOBS ??= "3";
  }
  Object.assign(env, {
    CARGO_PROFILE_RELEASE_OPT_LEVEL: "z",
    CARGO_PROFILE_RELEASE_LTO: "true",
    CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "1",
    CARGO_PROFILE_RELEASE_PANIC: "abort",
    CARGO_PROFILE_RELEASE_INCREMENTAL: "false",
    // rust-cache exports this in the CI job that shares its build. Every
    // caller sets it so all of them compute that job's key.
    CARGO_INCREMENTAL: "0",
  });
  return env;
}

/** Everything the WASM builds read outside the checkout; tools/ensure.ts keys each cached build with it. */
export async function wasmFingerprints(): Promise<
  Record<WasmArtifact, string>
> {
  const buildEnv = wasmBuildEnv();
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
    run("wasm-pack", ["--version"], { cwd: ROOT, env: buildEnv }),
    run("wasm-opt", ["--version"], { cwd: ROOT, env: buildEnv }).catch(
      () => undefined,
    ),
    run("rustc", ["-vV"], { cwd: ROOT, env: buildEnv }),
    Promise.resolve().then(() =>
      cargoMetadata(join(ROOT, "Cargo.toml"), features, true, buildEnv),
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
      buildEnv,
    );
  return {
    "capture-web": fingerprint("capture-web"),
    wasm: fingerprint("wasm"),
  };
}

const moduleFile = ({ crate, output }: (typeof WASM_BUILDS)[number]) =>
  join(ROOT, "packages/wasm", output, `${crate.replaceAll("-", "_")}_bg.wasm`);

function isValidModule(path: string): boolean {
  try {
    return WebAssembly.validate(readFileSync(path));
  } catch {
    return false;
  }
}

async function buildOneWasm(
  build: (typeof WASM_BUILDS)[number],
  buildEnv: NodeJS.ProcessEnv,
): Promise<void> {
  const { crate, directory = crate, output, feature, target } = build;
  // `--log-level warn` drops wasm-pack's info banner, which names the
  // absolute output directory. A cache hit replays the log in every
  // checkout, so that path would point at whichever worktree built it.
  // Every warm command replays that log too, so quiet Cargo's progress
  // lines. Warnings and errors still print, and a failure still throws.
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
        {
          cwd: ROOT,
          env: { ...buildEnv, CARGO_TERM_QUIET: "true" },
          maxBuffer: 20 * 1024 * 1024,
        },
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
  const file = moduleFile(build);
  if (!isValidModule(file)) throw new Error(`Invalid WASM module: ${file}`);
  console.log(`wasm: built packages/wasm/${output}`);
}

const execFileAsync = promisify(execFile);

async function hasWasm32Target(buildEnv: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("rustc", ["--print", "sysroot"], {
      cwd: ROOT,
      env: buildEnv,
    });
    const sysroot = stdout.trim();
    if (!sysroot) return false;
    return existsSync(
      join(sysroot, "lib", "rustlib", "wasm32-unknown-unknown", "lib"),
    );
  } catch {
    return false;
  }
}

function isLockStale(lockPath: string): boolean {
  try {
    const raw = readFileSync(lockPath, "utf8").trim();
    const pid = Number.parseInt(raw, 10);
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ESRCH"
        ) {
          return true;
        }
      }
    }
    return Date.now() - statSync(lockPath).mtimeMs > 120_000;
  } catch {
    return false;
  }
}

/**
 * Serialize `rustup target add wasm32-unknown-unknown` across concurrent
 * `wasm --build` / `capture-web --build` processes and parallel `wasm-pack`
 * workers so fresh CI runners never race on `~/.rustup/downloads/*.partial`.
 */
async function ensureWasmTargetInstalled(
  buildEnv: NodeJS.ProcessEnv,
): Promise<void> {
  if (await hasWasm32Target(buildEnv)) return;
  const lockRoot = buildEnv.CARGO_TARGET_DIR ?? join(ROOT, ".cubby-tasks");
  mkdirSync(lockRoot, { recursive: true });
  const lockPath = join(lockRoot, ".wasm32-target-install.lock");
  let acquired = false;
  const deadline = Date.now() + 180_000;
  while (!acquired) {
    try {
      writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx" });
      acquired = true;
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? error.code
          : null;
      if (code !== "EEXIST") throw error;
      if (isLockStale(lockPath)) {
        try {
          unlinkSync(lockPath);
        } catch {
          // Another waiter reclaimed the stale lock first.
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for wasm32-unknown-unknown target lock: ${lockPath}`,
          { cause: error },
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  try {
    if (await hasWasm32Target(buildEnv)) return;
    try {
      await execFileAsync(
        "rustup",
        ["target", "add", "wasm32-unknown-unknown"],
        {
          cwd: ROOT,
          env: buildEnv,
        },
      );
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? error.code
          : null;
      if (code !== "ENOENT") throw error;
    }
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // Already removed.
    }
  }
}

async function buildWasm(
  builds: readonly (typeof WASM_BUILDS)[number][],
): Promise<void> {
  if (builds.length === 0) return;
  const buildEnv = wasmBuildEnv();
  await ensureWasmTargetInstalled(buildEnv);
  // Cargo serializes its own target-dir lock cleanly while wasm-bindgen and
  // wasm-opt run concurrently into disjoint output directories. Keep at most
  // 2 parallel wasm-pack workers so multi-threaded wasm-opt leaves CPU cores
  // for parallel generator/capture-web tasks and stays within CI memory bounds.
  const concurrency = Math.min(builds.length, 2);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < builds.length) {
      await buildOneWasm(builds[nextIndex++]!, buildEnv);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
}

/**
 * Every module must be a valid WebAssembly binary after a cache restore. One
 * that a restore or local edit left missing or invalid is rebuilt in place.
 */
async function validateWasm(
  builds: readonly (typeof WASM_BUILDS)[number][],
): Promise<void> {
  const broken = builds.filter((build) => !isValidModule(moduleFile(build)));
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
  const builds = selectBuilds(artifact);
  await (mode === "--build" ? buildWasm(builds) : validateWasm(builds));
}
