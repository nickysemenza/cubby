import type { CfTracing } from "./span";

// Cached after the first attempt; `null` = checked and absent (non-worker).
let cfTracing: CfTracing | null | undefined;
/** Resolve before constructing adapters whose callbacks must start synchronously. */
export async function loadWorkerTracing(): Promise<CfTracing | null> {
  if (cfTracing !== undefined) return cfTracing;
  try {
    // A variable specifier plus @vite-ignore: Vite's import analysis (web UI
    // tests, a Vite-built worker) must not try to resolve the runtime-only
    // module; a string literal is still analyzed. workerd resolves it at runtime.
    const specifier = "cloudflare:workers";
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- Only workerd can resolve this runtime built-in.
    const mod: { tracing: CfTracing } = await import(
      /* @vite-ignore */ specifier
    );
    cfTracing = mod.tracing;
  } catch {
    // SILENT: Outside workerd, run without native tracing.
    cfTracing = null;
  }
  return cfTracing;
}
