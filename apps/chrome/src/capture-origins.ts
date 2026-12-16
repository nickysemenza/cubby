/**
 * The Cubby origins this build may send captures to, besides a local
 * development server. Empty in source so no deployment's address lives in
 * the repository; `scripts/build.ts` writes the build's list from
 * `CUBBY_CAPTURE_ORIGINS` (comma-separated `https://` origins).
 */
export const CAPTURE_ORIGINS: readonly string[] = [];
/** Whether `localhost` / `127.0.0.1` servers are accepted (false in store release builds). */
export const ALLOW_LOCAL_ORIGINS = true;
/** Which browser manifest/runtime this build targets. */
export const BROWSER_TARGET: "chrome" | "safari" = "chrome";
/** Display name for user-facing browser access and error copy. */
export const BROWSER_NAME: "Chrome" | "Safari" = "Chrome";
/** Whether the native macOS auto-updater host is enabled (true only in release and `sync` builds). */
export const UPDATER_ENABLED = false;
