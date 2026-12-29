/** Location photo descriptions and ended-Run summaries are record Answers. */
import { purchaseRepairRunInput } from "@cubby/schemas/browser-repair";
import { VISIBLE_RUN_PURPOSES } from "@cubby/schemas/run-fields";

import {
  structuredModelInput,
  type ModelInput,
} from "~/server/ai/model-ask-spec";
import {
  LOCATION_DESCRIPTION_FEATURE,
  RUN_SUMMARY_FEATURE,
} from "~/server/ai/policy/features";
import type { run, runStep } from "~/server/db/schema";

type RunRow = typeof run.$inferSelect;
type RunStepRow = typeof runStep.$inferSelect;

/** An ended, member-visible Run that a summary describes. */
export function summarizesRun(row: RunRow): row is RunRow & { endedAt: Date } {
  if (row.purpose === "purchase_repair") {
    const scope = purchaseRepairRunInput.safeParse(row.input).data;
    // The asynchronous summary has its own funding route after Pi stops.
    if (scope && "includedOnly" in scope && scope.includedOnly) return false;
    if (scope?.targetKind === "product" && scope.publicResearch) return false;
  }
  return !(
    !row.endedAt ||
    row.deletedAt ||
    row.routine ||
    row.trigger === "ephemeral" ||
    row.endedAt < new Date("2026-11-12T00:00:00.000Z") ||
    ![
      "completed",
      "cancelled",
      "failed",
      "dispatch_failed",
      "needs_review",
    ].includes(row.status) ||
    !VISIBLE_RUN_PURPOSES.some((purpose) => purpose === row.purpose) ||
    [
      "ai_suggest",
      "background",
      "ai_refresh",
      "connection_discovery",
      "derived_refresh",
    ].includes(row.purpose) ||
    (row.purpose === "mail_discovery" && row.status === "completed")
  );
}

/** The summary question for an ended Run and its steps. */
export function runSummaryInput(
  row: RunRow & { endedAt: Date },
  steps: readonly RunStepRow[],
): ModelInput {
  return structuredModelInput(
    RUN_SUMMARY_FEATURE,
    RUN_SUMMARY_FEATURE.request({
      purpose: row.purpose,
      status: row.status,
      failureCode: row.failureCode,
      startedAt: row.startedAt?.toISOString(),
      endedAt: row.endedAt.toISOString(),
      steps: steps.map((step) => ({
        key: step.key,
        state: step.state,
        done: step.done,
        failed: step.failed,
        skipped: step.skipped,
      })),
    }),
  );
}

export function orderLocationDescriptionPhotos<T extends { id: string }>(
  images: readonly T[],
): T[] {
  return [...images].sort((a, b) => a.id.localeCompare(b.id));
}

export function locationDescriptionInput(
  name: string,
  images: readonly { id: string; url: string; updatedAt: Date }[],
) {
  const ordered = orderLocationDescriptionPhotos(images);
  const revision = {
    locationName: name,
    images: ordered.map((photo) => ({
      id: photo.id,
      updatedAt: photo.updatedAt.toISOString(),
    })),
  };
  return {
    ...structuredModelInput(
      LOCATION_DESCRIPTION_FEATURE,
      LOCATION_DESCRIPTION_FEATURE.request(
        ordered.map((photo) => photo.url),
        name,
      ),
      revision,
    ),
    revision,
  };
}
