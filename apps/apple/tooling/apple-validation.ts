import { runSyncChecked } from "cubby/tooling/run";

export function checkApple(
  root: string,
  scope = "all",
  onlyTesting: readonly string[] = [],
) {
  if (!["all", "host", "app", "mac", "lint"].includes(scope))
    throw new Error(
      "usage: pnpm apple check [host|app|mac|lint] [--only-testing <target>]",
    );
  if (onlyTesting.length > 0 && scope !== "host")
    throw new Error(
      "--only-testing is only supported with `pnpm apple check host`",
    );
  const run = (program: string, args: string[]) =>
    runSyncChecked(program, args, root);
  if (scope === "all" || scope === "lint")
    run("pnpm", ["exec", "nx", "run", "apple:lint"]);
  if (scope === "lint") return;

  run(process.execPath, ["tools/ensure.ts", "generate"]);
  run(process.execPath, ["tools/ensure.ts", "apple-ffi"]);
  run(process.execPath, ["tools/ensure.ts", "safari-extension"]);
  if (scope === "mac" || onlyTesting.length > 0) {
    run("bash", [
      "apps/apple/tooling/apple-check.sh",
      scope,
      ...onlyTesting.flatMap((target) => ["--only-testing", target]),
    ]);
    return;
  }
  run("pnpm", [
    "exec",
    "nx",
    "run-many",
    "--projects=apple",
    `--targets=${scope === "all" ? "host-tests,simulator-build" : scope === "host" ? "host-tests" : "simulator-build"}`,
    // Both targets use Cubby.xcodeproj and apps/apple/SourcePackages, so run
    // sequentially to avoid concurrent SwiftPM workspace-state contention.
    "--parallel=1",
  ]);
}
