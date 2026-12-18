import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));

/**
 * Name Worker chunks after the module they wrap (`assets/domains/x/server/y.js`,
 * `assets/vendor/drizzle-orm/...`) instead of `[name]-[hash]`. A Worker version
 * deploys atomically, so it needs no cache-busting hashes, and stable names keep
 * Workers Issues fingerprints (and stack frames) the same across deploys.
 */
export const workerChunkFileName = ({
  name,
  facadeModuleId,
  moduleIds,
}: {
  name: string;
  facadeModuleId: string | null;
  moduleIds: string[];
}) => {
  // A shared chunk has no facade; it takes its name from one of its modules
  // (an `index` module lends its directory's name), and a module lives in
  // exactly one chunk, so that module's path is unique.
  const id = (
    facadeModuleId ??
    moduleIds.find((moduleId) => path.parse(moduleId).name === name) ??
    moduleIds.find(
      (moduleId) =>
        path.parse(moduleId).name === "index" &&
        path.basename(path.dirname(moduleId)) === name,
    )
  )?.split("?")[0];
  if (!id || !path.isAbsolute(id)) return "assets/[name].js";
  const vendor = id.lastIndexOf("/node_modules/");
  const stem =
    vendor === -1
      ? path.relative(repoRoot, id).replace(/^apps\/web\/src\//, "")
      : `vendor/${id.slice(vendor + "/node_modules/".length)}`;
  if (stem.startsWith("..")) return "assets/[name].js";
  return `assets/${stem.replace(/\.[cm]?[jt]sx?$/, "")}.js`;
};
