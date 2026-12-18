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

export function entryClosureViolations(
  bundle: Readonly<Record<string, ClosureChunk>>,
): string[] {
  const violations: string[] = [];
  const parent = new Map<string, string | null>();
  const queue: string[] = [];
  for (const chunk of Object.values(bundle)) {
    if (chunk.type === "chunk" && chunk.isEntry) {
      parent.set(chunk.fileName, null);
      queue.push(chunk.fileName);
    }
  }
  const chainTo = (file: string): string => {
    const chain: string[] = [];
    for (let at: string | null | undefined = file; at; at = parent.get(at))
      chain.unshift(at);
    return chain.join(" -> ");
  };
  for (let file = queue.shift(); file; file = queue.shift()) {
    const chunk = bundle[file];
    if (chunk?.type !== "chunk") continue;
    for (const id of chunk.moduleIds) {
      const ban = ENTRY_CLOSURE_BANS.find(({ test }) => test.test(id));
      if (ban)
        violations.push(`${file}: ${ban.label} (${id}) via ${chainTo(file)}`);
    }
    for (const next of chunk.imports) {
      if (parent.has(next)) continue;
      parent.set(next, file);
      queue.push(next);
    }
  }
  return violations;
}

export function entryClosureGuard(): Plugin {
  return {
    name: "entry-closure-guard",
    apply: "build",
    applyToEnvironment: (environment) => environment.name === "client",
    generateBundle(_options, bundle) {
      const violations = entryClosureViolations(bundle);
      if (violations.length > 0)
        this.error(
          `Lazy-only modules reached the app entry's static closure:\n  ${violations.join("\n  ")}\n` +
            "Move the import behind a route component/loader or a dynamic import().",
        );
    },
  };
}
