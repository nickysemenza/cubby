/**
 * The Cubby origins this build may send captures to, besides a local
 * development server. Empty in source so no deployment's address lives in
 * the repository; `scripts/build.ts` writes the build's list from
 * `CUBBY_CAPTURE_ORIGINS` (comma-separated `https://` origins).
 */
export const CAPTURE_ORIGINS: readonly string[] = [];
