export interface SourceRelease {
  commit: string;
  fullCommit?: string | null;
  branch: string;
  date: string | null;
  sentryRelease: string;
}

/**
 * Type-only boundary for `#web/source-release-boundary` so the browser program
 * never traces Worker environment implementations.
 */
export declare function readSourceRelease(): SourceRelease;
