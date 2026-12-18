import { runSyncChecked } from "cubby/tooling/run";

export function checkApple(root: string, scope = "all") {
  if (!["all", "host", "app", "lint"].includes(scope))
    throw new Error("usage: pnpm apple check [host|app|lint]");
  const check = (mode: string) =>
    runSyncChecked("bash", ["apps/apple/tooling/apple-check.sh", mode], root);
  if (scope === "all" || scope === "lint") check("lint");
  if (scope === "lint") return;
  for (const task of ["generate", "apple-ffi"])
    runSyncChecked(process.execPath, ["tools/ensure.ts", task], root);
  if (scope !== "app") check("host");
  if (scope !== "host") {
    runSyncChecked("pnpm", ["run", "safari-extension"], root);
    check("app");
  }
}
