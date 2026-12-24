import { runSyncChecked } from "cubby/tooling/run";

/** Host-only checks only need the unoptimized macOS FFI slice, matching PR CI. */
export function appleFfiCheckEnv(
  scope: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv | undefined {
  if (scope !== "host") return undefined;
  return {
    ...baseEnv,
    CUBBY_FFI_TARGETS: baseEnv.CUBBY_FFI_TARGETS ?? "mac",
    CUBBY_FFI_PROFILE: baseEnv.CUBBY_FFI_PROFILE ?? "ci",
  };
}

export function checkApple(root: string, scope = "all") {
  if (!["all", "host", "app", "lint"].includes(scope))
    throw new Error("usage: pnpm apple check [host|app|lint]");
  const check = (mode: string) =>
    runSyncChecked("bash", ["apps/apple/tooling/apple-check.sh", mode], root);
  if (scope === "all" || scope === "lint") check("lint");
  if (scope === "lint") return;
  runSyncChecked(process.execPath, ["tools/ensure.ts", "generate"], root);
  runSyncChecked(
    process.execPath,
    ["tools/ensure.ts", "apple-ffi"],
    root,
    appleFfiCheckEnv(scope),
  );
  if (scope !== "app") check("host");
  if (scope !== "host") {
    runSyncChecked("pnpm", ["run", "safari-extension"], root);
    check("app");
  }
}
