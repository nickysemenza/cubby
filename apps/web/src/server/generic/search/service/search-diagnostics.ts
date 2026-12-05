import type { SearchDiagnostics } from "@cubby/schemas/search";

export class SearchTimings {
  private readonly started = performance.now();
  private readonly durations = new Map<string, number>();

  async measure<T>(name: string, run: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await run();
    } finally {
      this.durations.set(
        name,
        (this.durations.get(name) ?? 0) + (performance.now() - start),
      );
    }
  }

  diagnostics(
    fields: Omit<SearchDiagnostics, "totalMs" | "stages">,
  ): SearchDiagnostics {
    return {
      ...fields,
      totalMs: performance.now() - this.started,
      stages: Array.from(this.durations, ([name, durationMs]) => ({
        name,
        durationMs,
      })),
    };
  }
}
