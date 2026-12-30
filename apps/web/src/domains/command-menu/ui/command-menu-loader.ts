import { registerFeaturePluginLoader } from "~/domains/plugin-loader";
import { recoverFromStaleAsset } from "~/lib/deploy-recovery";
import { recordCommandSearch } from "~/lib/perf/perf-store";

// Register the lazy per-entity web plugin loader before `router.options.hydrate`
// runs on SSR hydration; `plugin-loader` only contains dynamic `import()`s.
registerFeaturePluginLoader();

type CommandMenuModule = typeof import("./command-menu");

/**
 * Create a retryable single-flight chunk loader: concurrent calls share one
 * pending import, a resolved module stays cached, and a rejection clears the
 * cache so a later open or preload can retry.
 */
export function createCommandMenuLoader(
  load: () => Promise<CommandMenuModule>,
) {
  let cached: Promise<CommandMenuModule> | undefined;

  const importModule = () => {
    if (!cached) {
      const next = (async () => {
        const startedAt = performance.now();
        const module = await load();
        recordCommandSearch({
          phase: "chunk-preload",
          durationMs: performance.now() - startedAt,
          resultCount: 0,
          scoped: false,
          queryLength: 0,
        });
        return module;
      })().catch((error: unknown) => {
        if (cached === next) cached = undefined;
        throw error;
      });
      cached = next;
    }
    return cached;
  };

  return {
    preload(): void {
      void importModule().catch((error: unknown) => {
        recoverFromStaleAsset(error);
      });
    },
    load() {
      return importModule().then((module) => ({
        default: module.GlobalCommandMenu,
      }));
    },
  };
}

const defaultLoader = createCommandMenuLoader(() => import("./command-menu"));

let openStartedAt: number | undefined;

export const markCommandMenuOpen = (): void => {
  openStartedAt = performance.now();
};

export const recordCommandMenuOpened = (): void => {
  if (openStartedAt === undefined) return;
  recordCommandSearch({
    phase: "chunk-open",
    durationMs: performance.now() - openStartedAt,
    resultCount: 0,
    scoped: false,
    queryLength: 0,
  });
  openStartedAt = undefined;
};

/** Begin fetching the palette chunk without mounting it. Safe to call repeatedly. */
export const preloadCommandMenu = (): void => {
  defaultLoader.preload();
};

/** React.lazy-compatible loader for the palette component. */
export const loadCommandMenu = () => defaultLoader.load();
