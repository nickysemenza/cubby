import { countLabel } from "@cubby/schemas/values/pluralize";

import { backfillProductUpcImagesStream } from "~/domains/product/ui/product-streams";
import { ripple } from "~/integrations/tanstack-query/cache-tags";

import type { BackfillButtonProps } from "./backfill-button";

/**
 * Identity helper that pins each entry's result type explicitly, so its
 * `toastResult` is type-checked against the streamed mutation's real summary
 * shape (and the `run` call must yield that shape).
 */
const def = <TResult,>(config: BackfillButtonProps<TResult>) => config;

export const BACKFILL = {
  fetchUpcImages: def<{
    found: number;
    imported: number;
    failed: number;
    skipped: number;
  }>({
    run: backfillProductUpcImagesStream,
    invalidateTags: ripple.product,
    // Runs entirely inside the held-open stream (no durable queue), so warn while
    // it runs (see BackfillButton `foreground`).
    foreground: true,
    idleLabel: "Fetch images",
    pendingLabel: "Fetching…",
    toastResult: (r) => ({
      tone: r.imported > 0 && r.failed === 0 ? "success" : "info",
      message: `Imported ${countLabel(r.imported, "image")} · ${r.found} found, ${r.skipped} skipped, ${r.failed} failed.`,
    }),
  }),
};
