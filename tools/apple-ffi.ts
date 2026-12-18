import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, command, rustFingerprint } from "./rust-fingerprint.ts";

const SLICES = ["device", "sim", "mac"];

/**
 * `all`, or a comma-separated subset of the build-rust.sh slices: PR CI's
 * simulator build needs only `sim` and its macOS host tests only `mac`;
 * TestFlight archives build `device` or `mac` alone.
 */
function checkAppleFfiTargets(targets: string) {
  const slices = targets === "all" ? SLICES : targets.split(",");
  if (
    slices.some((slice) => !SLICES.includes(slice)) ||
    new Set(slices).size !== slices.length
  )
    throw new Error(
      `CUBBY_FFI_TARGETS must be all or a comma-separated subset of ${SLICES.join(",")}, got ${targets}`,
    );
}

export function appleFfiFingerprint(
  profile = process.env.CUBBY_FFI_PROFILE ?? "release",
  targets = process.env.CUBBY_FFI_TARGETS ?? "all",
) {
  checkAppleFfiTargets(targets);
  // The bindgen package generates the gitignored Swift shim, so its graph is
  // an input of the artifact even though it never links into a slice.
  return rustFingerprint(
    join(ROOT, "Cargo.toml"),
    ["cubby-ffi", "cubby-ffi-bindgen"],
    [
      readFileSync(fileURLToPath(import.meta.url), "utf8"),
      readFileSync(join(ROOT, "apps/apple/tooling/build-rust.sh"), "utf8"),
      command("xcodebuild", ["-version"]),
      command("uname", ["-m"]),
      `profile=${profile}`,
      `targets=${targets}`,
    ],
  );
}

/**
 * The uniffi-bindgen executable alone: its own Cargo closure, compiler and
 * build script, never cubby-ffi's sources or the FFI target set. CI caches the
 * tool under this key so an FFI rebuild skips compiling uniffi_bindgen. The
 * target directory is an output location, not an input, so every FFI job
 * shares one tool.
 */
const uniffiBindgenFingerprint = () =>
  rustFingerprint(
    join(ROOT, "Cargo.toml"),
    ["cubby-ffi-bindgen"],
    [
      readFileSync(fileURLToPath(import.meta.url), "utf8"),
      readFileSync(join(ROOT, "apps/apple/tooling/build-rust.sh"), "utf8"),
      command("uname", ["-m"]),
    ],
    [],
    ["CARGO_TARGET_DIR"],
  );

/**
 * With no mode, builds only when the framework's marker names another
 * fingerprint. The native output stays out of the task cache: restoring it
 * would touch the shim and framework Xcode compiles against.
 */
export function prepareAppleFfi(mode: string | undefined) {
  if (mode === "--bindgen-fingerprint") {
    console.log(uniffiBindgenFingerprint());
    return;
  }
  const profile = process.env.CUBBY_FFI_PROFILE ?? "release";
  const targets = process.env.CUBBY_FFI_TARGETS ?? "all";
  const key = appleFfiFingerprint(profile, targets);
  const marker = join(
    ROOT,
    "apps/apple/CubbyKit/Frameworks/CubbyFFI.xcframework/.fingerprint",
  );
  if (mode === "--fingerprint") console.log(key);
  else if (
    mode === undefined &&
    existsSync(
      join(ROOT, "apps/apple/CubbyKit/Sources/CubbyFFI/cubby_ffi.swift"),
    ) &&
    existsSync(marker) &&
    readFileSync(marker, "utf8").trim() === key
  ) {
    // Avoid touching shim mtimes and triggering native recompilation.
    console.log("apple-ffi: CubbyFFI.xcframework is current");
  } else {
    execFileSync(
      join(ROOT, "apps/apple/tooling/build-rust.sh"),
      ["--profile", profile, "--targets", targets],
      { cwd: ROOT, stdio: "inherit" },
    );
    writeFileSync(marker, `${key}\n`);
  }
}
