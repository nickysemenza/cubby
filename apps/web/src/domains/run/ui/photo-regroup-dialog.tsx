import { AlertDialog as AlertDialogPrimitive } from "@base-ui/react/alert-dialog";
import type {
  PhotoGroupProposal,
  PhotoRunDefaults,
} from "@cubby/schemas/photo-import-run";
import { cn } from "cn";
import { useEffect, useState } from "react";

import { Button } from "~/ui/primitives/button";
import { Spinner } from "~/ui/primitives/spinner";
import { popoverElevationClassName } from "~/ui/surfaces/popover-elevation";

import {
  buildRegroupPreview,
  type ImagesById,
  type MergeStockMode,
  type RegroupAction,
} from "./photo-review-model";

const MERGE_MODE_OPTIONS: ReadonlyArray<{
  mode: MergeStockMode;
  id: string;
  label: string;
  defaultDescription: string;
}> = [
  {
    mode: "extra_views",
    id: "photo-merge-extra-views",
    label: "Extra views of the same item",
    defaultDescription: "Keep one count; do not add quantities together.",
  },
  {
    mode: "additional_copies",
    id: "photo-merge-additional-copies",
    label: "Additional copies",
    defaultDescription: "Combine both groups’ counts into one inventory entry.",
  },
];

/**
 * Paired before/after confirmation for photo regrouping (moves, splits,
 * setting aside a loose label, and combining groups).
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
    <AlertDialogPrimitive.Root
      data-slot="alert-dialog"
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <AlertDialogPrimitive.Portal data-slot="alert-dialog-portal">
        <AlertDialogPrimitive.Backdrop
          data-slot="alert-dialog-overlay"
          className="fixed inset-0 isolate z-50 bg-foreground/20 backdrop-blur-[2px] transition-opacity duration-(--brand-motion-fast) ease-cozy data-ending-style:opacity-0 data-ending-style:duration-(--brand-motion-exit) data-starting-style:opacity-0"
        />
        <AlertDialogPrimitive.Popup
          data-slot="alert-dialog-content"
          aria-busy={pending || undefined}
          className={cn(
            popoverElevationClassName,
            "fixed top-1/2 left-1/2 z-50 grid max-h-[90dvh] w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-3 overflow-y-auto overscroll-contain rounded-sheet border border-border bg-sheet p-4 text-foreground outline-none sm:max-w-sm",
            "transition-[opacity,transform,scale] duration-(--brand-motion-standard) ease-cozy data-ending-style:scale-[0.98] data-ending-style:opacity-0 data-ending-style:duration-(--brand-motion-exit) data-starting-style:scale-[0.98] data-starting-style:opacity-0 motion-reduce:transition-opacity motion-reduce:data-ending-style:scale-100 motion-reduce:data-starting-style:scale-100",
          )}
        >
          <div data-slot="alert-dialog-header" className="grid gap-1 text-left">
            <AlertDialogPrimitive.Title
              data-slot="alert-dialog-title"
              className="font-heading text-base font-semibold tracking-tight"
            >
              {preview.title}
            </AlertDialogPrimitive.Title>
            <AlertDialogPrimitive.Description
              data-slot="alert-dialog-description"
              className="text-xs/relaxed text-pretty text-muted-foreground"
            >
              {preview.summary}
            </AlertDialogPrimitive.Description>
          </div>
          <div className="space-y-3 text-left text-xs text-foreground">
            {preview.movedLabelText ? (
              <p className="rounded-well bg-well px-2 py-1 font-mono text-2xs break-words text-foreground">
                Label text: {preview.movedLabelText}
              </p>
            ) : null}
            {action.kind === "merge" ? (
              <fieldset className="space-y-1.5 rounded-well border border-hairline-soft bg-well/60 p-2">
                <legend className="px-1 font-medium text-foreground">
                  Are these extra views or additional copies?
                </legend>
                {MERGE_MODE_OPTIONS.map((option) => (
                  <div key={option.mode} className="flex items-start gap-2">
                    <input
                      id={option.id}
                      type="radio"
                      name="photo-merge-stock-mode"
                      value={option.mode}
                      checked={mergeMode === option.mode}
                      disabled={Boolean(mergeBlocks[option.mode])}
                      aria-describedby={`${option.id}-desc`}
                      onChange={() => setMergeMode(option.mode)}
                      className="mt-0.5"
                    />
                    <div className="min-w-0">
                      <label
                        htmlFor={option.id}
                        className="block cursor-pointer font-medium"
                      >
                        {option.label}
                      </label>
                      <p
                        id={`${option.id}-desc`}
                        className="text-muted-foreground"
                      >
                        {mergeBlocks[option.mode] ?? option.defaultDescription}
                      </p>
                    </div>
                  </div>
                ))}
                {requiresMergeChoice && mergeMode === null ? (
                  <p className="text-warning-ink">
                    Choose one option before combining so counts are never
                    silently summed or discarded.
                  </p>
                ) : null}
              </fieldset>
            ) : null}
            <div className="divide-y divide-hairline-soft overflow-hidden rounded-well border border-hairline-soft bg-well/40">
              {preview.sides.map((side) => {
                const photo = side.coverImageId
                  ? imagesById.get(side.coverImageId)
                  : undefined;
                return (
                  <div
                    key={`${side.role}-${side.groupKey ?? side.title}`}
                    className="space-y-1 p-2"
                  >
                    <div className="flex items-center gap-2">
                      {photo?.originalUrl ? (
                        <img
                          src={photo.originalUrl}
                          alt={side.title}
                          className="size-9 shrink-0 rounded-chip border border-border object-contain"
                        />
                      ) : null}
                      <div className="min-w-0 flex-1">
                        <span className="block text-2xs font-medium text-muted-foreground uppercase">
                          {side.role === "source" ? "From" : "To"}
                        </span>
                        <strong
                          title={side.title}
                          className="block truncate font-semibold text-foreground"
                        >
                          {side.title}
                        </strong>
                      </div>
                    </div>
                    <p className="text-muted-foreground">
                      Photos: {side.photosBefore} →{" "}
                      <strong className="font-medium text-foreground">
                        {side.photosAfter}
                      </strong>
                    </p>
                    <p className="text-muted-foreground">
                      Match: {side.matchBefore} →{" "}
                      <strong className="font-medium text-foreground">
                        {side.matchAfter}
                      </strong>
                    </p>
                    <p className="text-muted-foreground">
                      Stock: {side.stockBefore} →{" "}
                      <strong className="font-medium text-foreground">
                        {side.stockAfter}
                      </strong>
                    </p>
                    {side.riskyFacts.length > 0 ? (
                      <p className="rounded-chip bg-warning-surface px-1.5 py-1 text-2xs text-warning-ink">
                        Fields to recheck: {side.riskyFacts.join(" · ")}
                      </p>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
          <div
            data-slot="alert-dialog-footer"
            className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end"
          >
            <AlertDialogPrimitive.Close
              data-slot="alert-dialog-cancel"
              disabled={pending}
              render={
                <Button variant="outline" size="default" disabled={pending} />
              }
              onClick={onClose}
            >
              Cancel
            </AlertDialogPrimitive.Close>
            <Button
              data-slot="alert-dialog-action"
              variant="default"
              disabled={confirmDisabled}
              onClick={() => {
                if (confirmDisabled) return;
                onConfirm(mergeMode ?? undefined);
              }}
            >
              {pending && <Spinner size="sm" aria-hidden="true" />}
              {pending ? "Saving drafts…" : actionLabel}
            </Button>
          </div>
        </AlertDialogPrimitive.Popup>
      </AlertDialogPrimitive.Portal>
    </AlertDialogPrimitive.Root>
  );
}
