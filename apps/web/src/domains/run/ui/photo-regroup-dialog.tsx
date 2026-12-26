import type {
  PhotoGroupProposal,
  PhotoRunDefaults,
} from "@cubby/schemas/photo-import-run";
import { useEffect, useState } from "react";

import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";

import {
  buildRegroupPreview,
  type ImagesById,
  type MergeStockMode,
  type RegroupAction,
} from "./photo-review-model";

/**
 * Paired before/after confirmation for photo regrouping (moves, splits,
 * setting aside a loose label, and combining groups). Reuses `ConfirmDialog`
 * so one confirmation covers both affected drafts while leaving final approval
 * separate.
 */
export function PhotoRegroupDialog({
  action,
  proposals,
  imagesById,
  defaults,
  pending,
  onClose,
  onConfirm,
}: {
  action: RegroupAction | null;
  proposals: readonly PhotoGroupProposal[];
  imagesById: ImagesById;
  defaults: PhotoRunDefaults | null | undefined;
  pending: boolean;
  onClose: () => void;
  onConfirm: (mergeStockMode?: MergeStockMode) => void;
}) {
  const [mergeMode, setMergeMode] = useState<MergeStockMode | null>(null);
  useEffect(() => {
    setMergeMode(null);
  }, [action]);

  if (!action) return null;

  let preview: ReturnType<typeof buildRegroupPreview>;
  try {
    preview = buildRegroupPreview(
      proposals,
      imagesById,
      action,
      mergeMode ?? "extra_views",
      defaults,
    );
  } catch {
    return null;
  }

  const requiresMergeChoice =
    action.kind === "merge" && preview.needsMergeStockChoice;
  const { mergeBlocks } = preview;
  const confirmDisabled =
    pending ||
    (requiresMergeChoice && mergeMode === null) ||
    Boolean(mergeMode && mergeBlocks[mergeMode]);

  const actionLabel =
    action.kind === "set_aside"
      ? "Set aside for later"
      : action.kind === "merge"
        ? "Confirm merge"
        : "Confirm both drafts";

  return (
    <ConfirmDialog
      open={Boolean(action)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      irreversible={false}
      title={preview.title}
      action={actionLabel}
      pendingAction={pending ? "Saving drafts…" : undefined}
      pending={confirmDisabled}
      cancel="Cancel"
      onCancel={onClose}
      onConfirm={() => {
        if (confirmDisabled) return;
        onConfirm(mergeMode ?? undefined);
      }}
      description={
        // `AlertDialogPrimitive.Description` renders a `<p>`; keep inner nodes phrasing-safe.
        <span className="block space-y-3 text-left text-xs text-foreground">
          <span className="block text-muted-foreground">{preview.summary}</span>
          {preview.movedLabelText ? (
            <span className="block rounded bg-muted px-2 py-1 font-mono text-2xs break-words text-foreground">
              Label text: {preview.movedLabelText}
            </span>
          ) : null}
          {action.kind === "merge" ? (
            <span
              role="radiogroup"
              aria-label="How these combined groups relate"
              className="block space-y-1.5 rounded-md border border-border bg-muted/40 p-2"
            >
              <span className="block font-medium text-foreground">
                Are these extra views or additional copies?
              </span>
              <label
                htmlFor="photo-merge-extra-views"
                aria-label="Extra views of the same item"
                className="flex cursor-pointer items-start gap-2"
              >
                <input
                  id="photo-merge-extra-views"
                  type="radio"
                  name="photo-merge-stock-mode"
                  value="extra_views"
                  checked={mergeMode === "extra_views"}
                  disabled={Boolean(mergeBlocks.extra_views)}
                  onChange={() => setMergeMode("extra_views")}
                  className="mt-0.5"
                />
                <span>
                  <strong className="block font-medium">
                    Extra views of the same item
                  </strong>
                  <span className="block text-muted-foreground">
                    {mergeBlocks.extra_views ??
                      "Keep one count; do not add quantities together."}
                  </span>
                </span>
              </label>
              <label
                htmlFor="photo-merge-additional-copies"
                aria-label="Additional copies"
                className="flex cursor-pointer items-start gap-2"
              >
                <input
                  id="photo-merge-additional-copies"
                  type="radio"
                  name="photo-merge-stock-mode"
                  value="additional_copies"
                  checked={mergeMode === "additional_copies"}
                  disabled={Boolean(mergeBlocks.additional_copies)}
                  onChange={() => setMergeMode("additional_copies")}
                  className="mt-0.5"
                />
                <span>
                  <strong className="block font-medium">
                    Additional copies
                  </strong>
                  <span className="block text-muted-foreground">
                    {mergeBlocks.additional_copies ??
                      "Combine both groups’ counts into one inventory entry."}
                  </span>
                </span>
              </label>
              {requiresMergeChoice && mergeMode === null ? (
                <span className="block text-warning-ink">
                  Choose one option before combining so counts are never
                  silently summed or discarded.
                </span>
              ) : null}
            </span>
          ) : null}
          <span className="grid grid-cols-1 gap-2">
            {preview.sides.map((side) => {
              const photo = side.coverImageId
                ? imagesById.get(side.coverImageId)
                : undefined;
              return (
                <span
                  key={`${side.role}-${side.groupKey ?? side.title}`}
                  className="block space-y-1 rounded-md border border-border bg-card p-2"
                >
                  <span className="flex items-center gap-2">
                    {photo?.originalUrl ? (
                      <img
                        src={photo.originalUrl}
                        alt={side.title}
                        className="size-9 shrink-0 rounded border border-border object-contain"
                      />
                    ) : null}
                    <span className="min-w-0 flex-1">
                      <span className="block text-2xs font-medium text-muted-foreground uppercase">
                        {side.role === "source" ? "From" : "To"}
                      </span>
                      <strong className="block truncate font-semibold text-foreground">
                        {side.title}
                      </strong>
                    </span>
                  </span>
                  <span className="block text-muted-foreground">
                    Photos: {side.photosBefore} →{" "}
                    <strong className="font-medium text-foreground">
                      {side.photosAfter}
                    </strong>
                  </span>
                  <span className="block text-muted-foreground">
                    Match: {side.matchBefore} →{" "}
                    <strong className="font-medium text-foreground">
                      {side.matchAfter}
                    </strong>
                  </span>
                  <span className="block text-muted-foreground">
                    Stock: {side.stockBefore} →{" "}
                    <strong className="font-medium text-foreground">
                      {side.stockAfter}
                    </strong>
                  </span>
                  {side.riskyFacts.length > 0 ? (
                    <span className="block rounded bg-warning-surface px-1.5 py-1 text-2xs text-warning-ink">
                      Fields to recheck: {side.riskyFacts.join(" · ")}
                    </span>
                  ) : null}
                </span>
              );
            })}
          </span>
        </span>
      }
    />
  );
}
