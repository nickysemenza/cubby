import { expect, it } from "vite-plus/test";

import { BACKFILL } from "./backfill-registry";

it("reports UPC image failures and avoids a success toast when some imports failed", () => {
  const summarize = BACKFILL.fetchUpcImages.toastResult;
  expect(summarize({ found: 4, imported: 1, skipped: 1, failed: 2 })).toEqual({
    tone: "info",
    message: "Imported 1 image · 4 found, 1 skipped, 2 failed.",
  });
  expect(summarize({ found: 2, imported: 0, skipped: 0, failed: 2 })).toEqual({
    tone: "info",
    message: "Imported 0 images · 2 found, 0 skipped, 2 failed.",
  });
  expect(summarize({ found: 1, imported: 1, skipped: 0, failed: 0 }).tone).toBe(
    "success",
  );
});
