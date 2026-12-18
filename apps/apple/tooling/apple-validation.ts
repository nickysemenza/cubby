import { runSyncChecked } from "cubby/tooling/run";

export function checkApple(root: string, scope = "all") {
  if (!["all", "host", "app", "lint"].includes(scope))
    throw new Error("usage: pnpm apple check [host|app|lint]");
  const run = (program: string, args: string[]) =>
    runSyncChecked(program, args, root);
  if (scope === "all" || scope === "lint")
    run("pnpm", ["exec", "nx", "run", "apple:lint"]);
  if (scope === "lint") return;

  run(process.execPath, ["tools/ensure.ts", "generate"]);
  run(process.execPath, ["tools/ensure.ts", "apple-ffi"]);
  // Only the simulator build embeds the extension. The host scheme's
  // generate pre-action is skipped (`CUBBY_GENERATE_DONE`), and its SwiftPM
  // test targets never read `SafariExtension/dist`.
  if (scope !== "host")
    run(process.execPath, ["tools/ensure.ts", "safari-extension"]);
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
