import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite-plus";

const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));

// Consolidate the CLIENT build's request fan-out. Default Rolldown splitting
// gives each route its own chunk (correct, keep) but also hoists every shared
// leaf module into its own chunk. Shared Phosphor modules use entry-aware
// groups with a 16KiB merge threshold and 128KiB source-size budget. Excluding
// recursive dependencies keeps React and app modules out of the icon group;
// minShareCount leaves route-only icons on their existing lazy boundaries.
// Grouping the whole icon library instead made a 612KB shared chunk.
// `experimentalMinChunkSize` does NOT fix this (it won't merge a chunk
// shared across async boundaries), so we coalesce selected packages with
// Rolldown's native code-splitting groups instead.
//
// Only these bounded groups are consolidated, and deliberately:
//   - es-toolkit, date-fns, TanStack Router/Query, Floating UI, hook-form,
//     Radix UI, and small runtime utilities are bounded shared
//     families; entry-aware groups keep route-specific subsets local.
// Application-owned server-function wrappers stay on Rolldown's default
// graph: grouping the image operation wrappers created a cross-chunk initialization
// cycle once authenticated routes shared entity-schema dependencies.
// React stays on the default graph too: its entry-aware group merged a
// Base UI timeout singleton into a cyclic chunk, crashing hydration.
// Grouping UI primitives alongside icons with strictExecutionOrder also
// stalled /products hydration (no uncaught exception); discard that combination.
// Bounded entry-aware packages/schemas grouping also read an undefined
// schema.shape during Product startup. Keep its default initialization graph.
//   - @base-ui was tried and reverted: its grouped chunk is 243KB (80KB gzip)
//     but the landing page only uses ~7KB of it, so grouping would drag
//     lazy-route dialog/sheet code into first paint. Lazy-only deps (echarts,
//     markdown, cmdk) remain split for the same reason.
// Scoped to `client` so it never reshapes the CF Worker SSR bundle (single entry).
export const clientCodeSplittingGroups = [
  // Keep each dependency layer separate. Splitting a mixed group can
  // create circular imports and leave Product actions with undefined icons.
  ...[
    {
      name: "phosphor-icons",
      test: /[\\/]src[\\/]ui[\\/]icons[\\/][^\\/]+\.gen\.ts$/,
    },
    {
      name: "phosphor-components",
      test: /[\\/]@phosphor-icons[\\/]react[\\/]dist[\\/]csr[\\/]/,
    },
    {
      name: "phosphor-definitions",
      test: /[\\/]@phosphor-icons[\\/]react[\\/]dist[\\/]defs[\\/]/,
    },
  ].map((layer) => ({
    ...layer,
    entriesAware: true,
    entriesAwareMergeThreshold: 16384,
    maxSize: 131072,
    minShareCount: 2,
    includeDependenciesRecursively: false,
  })),
  {
    name: "es-toolkit",
    test: /[\\/]es-toolkit[\\/]/,
    entriesAware: true,
    entriesAwareMergeThreshold: 65536,
  },
  {
    name: "date-fns",
    test: /[\\/]date-fns[\\/]|[\\/]@date-fns[\\/]tz[\\/]/,
    entriesAware: true,
    entriesAwareMergeThreshold: 65536,
  },
  {
    name: "tanstack-router",
    test: /[\\/]@tanstack[\\/]react-router[\\/]|[\\/]@tanstack[\\/]router-core[\\/]/,
    entriesAware: true,
    entriesAwareMergeThreshold: 65536,
    // React initialization must stay outside entry-specific router chunks.
    includeDependenciesRecursively: false,
  },
  {
    name: "tanstack-query",
    test: /[\\/]@tanstack[\\/]react-query[\\/]|[\\/]@tanstack[\\/]query-core[\\/]/,
    // One chunk: an entry-aware split put InfiniteQueryObserver and the
    // QueryObserver it extends in mutually importing chunks, so the subclass
    // evaluated first and every authenticated route failed to hydrate.
  },
  {
    name: "floating-ui",
    test: /[\\/]@floating-ui[\\/]/,
    entriesAware: true,
    entriesAwareMergeThreshold: 65536,
  },
  {
    name: "react-hook-form",
    test: /[\\/]react-hook-form[\\/]|[\\/]@hookform[\\/]/,
    entriesAware: true,
    entriesAwareMergeThreshold: 65536,
  },
  {
    name: "radix-ui",
    test: /[\\/]@radix-ui[\\/]/,
    entriesAware: true,
    entriesAwareMergeThreshold: 65536,
  },
  {
    name: "small-runtime-utils",
    test: /[\\/]clsx[\\/]|[\\/]goober[\\/]|[\\/]pluralize[\\/]/,
    entriesAware: true,
    entriesAwareMergeThreshold: 65536,
  },
];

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

export function entryPreloadDependencies(): Plugin {
  return {
    name: "entry-preload-dependencies",
    apply: "build",
    // The preload lists are edited after hashing; policy changes need new URLs.
    augmentChunkHash: () => entryPreloadDependencies.toString(),
    applyToEnvironment: (environment) => environment.name === "client",
    generateBundle: {
      order: "pre",
      handler(_options, bundle) {
        const entries = Object.values(bundle).filter(
          (chunk) => chunk.type === "chunk" && chunk.isEntry,
        );
        const closures = entries.map((entry) => {
          const imports = new Set<string>();
          const visit = (file: string) => {
            if (imports.has(file)) return;
            const chunk = bundle[file];
            if (chunk?.type !== "chunk") return;
            imports.add(file);
            chunk.imports.forEach(visit);
          };
          visit(entry.fileName);
          return imports;
        });
        // Every entry loads these modules before its dynamic imports run.
        // Keep HTML preloads and CSS; neither is guaranteed by JS evaluation.
        const entryImports = new Set<string>();
        for (const file of closures[0] ?? []) {
          if (closures.every((closure) => closure.has(file)))
            entryImports.add(file);
        }
        // Vite reads this callback in its following generateBundle hook.
        const preload = this.environment.config.build.modulePreload;
        if (preload) {
          preload.resolveDependencies = (_url, dependencies, { hostType }) =>
            hostType === "js"
              ? dependencies.filter(
                  (dependency) => !entryImports.has(dependency),
                )
              : dependencies;
        }
      },
    },
  };
}
