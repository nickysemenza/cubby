import type { Plugin } from "vite-plus";

/**
 * Modules that must never ride the app entry's static closure. The route
 * tree evaluates every route's `validateSearch`/`beforeLoad` eagerly, so one
 * stray import there ships to every page: the WASM runtime, the full
 * generated list-field metadata (~190 KB) and route page components
 * (the router splits these out with `?tsr-split=`) all belong behind lazy
 * boundaries.
 */
const ENTRY_CLOSURE_BANS = [
  { label: "WASM runtime (~/lib/wasm*)", test: /[\\/]src[\\/]lib[\\/]wasm/ },
  {
    label: "generated entity list-field metadata",
    test: /[\\/]generated[\\/]entity-list-fields\.gen\.ts$/,
  },
  {
    label: "generated entity kernel facts",
    test: /[\\/]generated[\\/]entity-kernel-facts\.gen\.ts$/,
  },
  {
    label: "generated entity field-envelope schemas",
    test: /[\\/]generated[\\/]entity-field-envelope-fields\.[^\\/]+\.gen\.ts$/,
  },
  {
    label: "entity presentation registry (~/entity/entities)",
    test: /[\\/]src[\\/]entity[\\/]entities\.tsx$/,
  },
  {
    label: "entity feature plugin",
    test: /[\\/]src[\\/]domains[\\/][^\\/]+[\\/]ui[\\/]plugin\.tsx?$/,
  },
  {
    label: "entity cover component (~/entity/components/entity-cover)",
    test: /[\\/]src[\\/]entity[\\/]components[\\/]entity-cover\.tsx$/,
  },
  {
    label: "entity ref-link (~/entity/components/entity-ref-link)",
    test: /[\\/]src[\\/]entity[\\/]components[\\/]entity-ref-link\.tsx$/,
  },
  {
    label: "entity picker / filter manifest",
    test: /[\\/]src[\\/](?:entity[\\/](?:filter-manifest|picker)|ui[\\/]combobox[\\/]picker)/,
  },
  {
    label: "docs markdown glob registry",
    test: /[\\/]src[\\/]domains[\\/]docs[\\/]ui[\\/]docs-registry\.tsx$/,
  },
  {
    label: "split route component",
    test: /[?&]tsr-split=[^&]*component/,
  },
] as const;

type ClosureChunk =
  | Readonly<{
      type: "chunk";
      fileName: string;
      isEntry: boolean;
      imports: readonly string[];
      moduleIds: readonly string[];
    }>
  | Readonly<{ type: "asset" }>;

export function analyzeEntries(bundle: Readonly<Record<string, ClosureChunk>>) {
  const shortest = new Map<string, string[]>();
  let common: Set<string> | undefined;
  for (const entry of Object.values(bundle)) {
    if (entry.type !== "chunk" || !entry.isEntry) continue;
    // Map iteration visits newly appended imports in breadth-first order.
    const paths = new Map([[entry.fileName, [entry.fileName]]]);
    for (const [file, chain] of paths) {
      const chunk = bundle[file];
      if (chunk?.type !== "chunk") continue;
      const previous = shortest.get(file);
      if (!previous || chain.length < previous.length)
        shortest.set(file, chain);
      for (const next of chunk.imports) {
        if (!paths.has(next) && bundle[next]?.type === "chunk")
          paths.set(next, [...chain, next]);
      }
    }
    if (!common) common = new Set(paths.keys());
    else
      for (const file of common) {
        if (!paths.has(file)) common.delete(file);
      }
  }

  const violations: string[] = [];
  for (const [file, chain] of shortest) {
    const chunk = bundle[file];
    if (chunk?.type !== "chunk") continue;
    for (const id of chunk.moduleIds) {
      const ban = ENTRY_CLOSURE_BANS.find(({ test }) => test.test(id));
      if (ban)
        violations.push(
          `${file}: ${ban.label} (${id}) via ${chain.join(" -> ")}`,
        );
    }
  }
  return { violations, common: common ?? new Set<string>() };
}

export function entryClosureGuard(): Plugin {
  return {
    name: "entry-closure-guard",
    apply: "build",
    applyToEnvironment: (environment) => environment.name === "client",
    // Preloads are written after hashing. Invalidate URLs on policy changes.
    augmentChunkHash: () =>
      entryClosureGuard.toString() + analyzeEntries.toString(),
    generateBundle: {
      order: "pre",
      handler(_options, bundle) {
        const result = analyzeEntries(bundle);
        // Vite reads this in the next generateBundle hook. Only dynamic JS
        // imports can assume every entry's static imports have already loaded.
        const preload = this.environment.config.build.modulePreload;
        if (preload) {
          preload.resolveDependencies = (_url, deps, { hostType }) =>
            hostType === "js"
              ? deps.filter((file) => !result.common.has(file))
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
