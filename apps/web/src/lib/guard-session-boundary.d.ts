import type { SessionSeed } from "~/lib/session-seed";

/**
 * Type-only boundary for `#web/guard-session-boundary` so the browser program
 * never traces Better Auth or HTTP session implementations.
 */
export declare function readGuardSession(
  headers: Headers,
): Promise<{ userId: string; seed: SessionSeed } | null>;
