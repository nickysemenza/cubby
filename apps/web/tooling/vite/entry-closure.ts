import type { Plugin } from "vite-plus";

// Eager route hooks must not pull these lazy features into every page.
const lazyModules = Object.entries({
  "WASM runtime": /\/src\/lib\/wasm/,
  "entity list metadata": /\/generated\/entity-list-fields\.gen\.ts$/,
  "entity kernel facts": /\/generated\/entity-kernel-facts\.gen\.ts$/,
  "field envelopes":
    /\/generated\/entity-field-envelope-fields\.[^/]+\.gen\.ts$/,
  "entity registry": /\/src\/entity\/entities\.tsx$/,
  "feature plugin": /\/src\/domains\/[^/]+\/ui\/plugin\.tsx?$/,
  "entity cover or link":
    /\/src\/entity\/components\/entity-(cover|ref-link)\.tsx$/,
  "picker or filter":
    /\/src\/(entity\/(filter-manifest|picker)|ui\/combobox\/picker)/,
  "docs registry": /\/src\/domains\/docs\/ui\/docs-registry\.tsx$/,
  "split route component": /[?&]tsr-split=[^&]*component/,
});

type ClosureChunk =
  | { type: "chunk"; isEntry: boolean; imports: string[]; moduleIds: string[] }
  | { type: "asset" };

export function analyzeEntry(bundle: Readonly<Record<string, ClosureChunk>>) {
  // TanStack Start's client manifest requires exactly one entry.
  const entries = Object.keys(bundle).filter(
    (file) => bundle[file]?.type === "chunk" && bundle[file].isEntry,
  );
  const [entry] = entries;
  if (entries.length !== 1 || !entry)
    throw new Error(
      `Expected one TanStack Start client entry, found ${entries.length}`,
    );

  // Map iteration visits appended imports breadth-first, retaining the shortest chain.
  const paths = new Map([[entry, entry]]);
  const violations: string[] = [];
  for (const [file, chain] of paths) {
    const chunk = bundle[file];
    if (chunk?.type !== "chunk") continue;
    for (const id of chunk.moduleIds) {
      const path = id.replaceAll("\\", "/");
      const ban = lazyModules.find(([, test]) => test.test(path));
      if (ban) violations.push(`${file}: ${ban[0]} (${id}) via ${chain}`);
    }
    for (const next of chunk.imports) {
      if (!paths.has(next) && bundle[next]?.type === "chunk")
        paths.set(next, `${chain} -> ${next}`);
    }
  }
  return { violations, imports: new Set(paths.keys()) };
}

export function entryClosureGuard(): Plugin {
  return {
    name: "entry-closure-guard",
    apply: "build",
    applyToEnvironment: (environment) => environment.name === "client",
    // Preloads are written after hashing. Invalidate URLs on policy changes.
    augmentChunkHash: () =>
      entryClosureGuard.toString() + analyzeEntry.toString(),
    generateBundle: {
      order: "pre",
      handler(_options, bundle) {
        const result = analyzeEntry(bundle);
        // Vite reads this in the next generateBundle hook. Only dynamic JS
        // imports can assume every entry's static imports have already loaded.
        const preload = this.environment.config.build.modulePreload;
        if (preload) {
          preload.resolveDependencies = (_url, deps, { hostType }) =>
            hostType === "js"
              ? deps.filter((file) => !result.imports.has(file))
              : deps;
        }
        if (result.violations.length)
          this.error(
            `Lazy-only modules reached the app entry's static closure:\n  ${result.violations.join("\n  ")}\n` +
              "Move the import behind a route component/loader or a dynamic import().",
          );
      },
    },
  };
}
