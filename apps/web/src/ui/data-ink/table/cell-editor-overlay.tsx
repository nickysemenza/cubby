"use client";

import { cn } from "cn";
import * as React from "react";
import { createPortal } from "react-dom";

import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice } from "~/ui/primitives/error-display";
import { Spinner } from "~/ui/primitives/spinner";
import { popoverElevationClassName } from "~/ui/surfaces/popover-elevation";

import { CellConflictReview } from "./cell-conflict-review";
import { CellEditorRetentionContext } from "./cell-editor-retention";
import type { CellSaveConflict, CellSaveReview } from "./cell-save-conflict";

type SaveFailure =
  | { error: unknown; retry: () => void; holdDraft?: boolean }
  | {
      conflict: CellSaveConflict;
      submit: (save: CellSaveReview["save"]) => void;
    };

export const CellEditorFailureContext = React.createContext<
  (failure: SaveFailure | null) => void
>(() => undefined);

export const CellEditorPendingContext = React.createContext<
  (pending: boolean) => void
>(() => undefined);

/**
 * Fixed-position style covering an anchor cell: slightly
 * outset from the anchor rect, at least as wide, clamped to the viewport.
 * Recomputes on resize and (capture-phase) scroll — same approach as
 * Picker's dropdown positioning, minus the flip/height
 * logic that is dropdown-specific.
 */
function useAnchoredOverlayStyle(
  anchorEl: HTMLElement | null,
  overlayRef: React.RefObject<HTMLDivElement | null>,
): React.CSSProperties | null {
  const maxWidth = 420;
  const [style, setStyle] = React.useState<React.CSSProperties | null>(null);

  const update = React.useCallback(() => {
    if (!anchorEl) return;
    const rect = anchorEl.getBoundingClientRect();
    const viewportPadding = 8;
    const viewportWidth = window.innerWidth;
    const minWidth = Math.min(
      rect.width + 16,
      viewportWidth - viewportPadding * 2,
    );
    const overlay = overlayRef.current?.getBoundingClientRect();
    const width = Math.min(
      overlay?.width ?? minWidth,
      viewportWidth - viewportPadding * 2,
    );
    const left = Math.min(
      Math.max(rect.left, viewportPadding),
      Math.max(viewportPadding, viewportWidth - width - viewportPadding),
    );
    setStyle({
      position: "fixed",
      top: Math.max(
        viewportPadding,
        Math.min(
          rect.top,
          window.innerHeight - viewportPadding - (overlay?.height ?? 0),
        ),
      ),
      maxHeight: window.innerHeight - viewportPadding * 2,
      overflowY: "auto",
      left,
      minWidth,
      maxWidth: Math.min(maxWidth, viewportWidth - viewportPadding * 2),
      // Above the sticky table chrome, below the combobox dropdown (z-200)
      // so a picker's options always paint over the editor surface.
      zIndex: 100,
    });
  }, [anchorEl, maxWidth, overlayRef]);

  React.useEffect(() => {
    if (!anchorEl) {
      setStyle(null);
      return;
    }
    let frame = 0;
    const schedule = () => {
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          update();
        });
      }
    };
    update();
    window.addEventListener("resize", schedule, { passive: true });
    window.addEventListener("scroll", schedule, {
      capture: true,
      passive: true,
    });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
    };
  }, [anchorEl, update]);

  const mounted = style !== null;
  React.useLayoutEffect(() => {
    const element = overlayRef.current;
    if (!mounted || !element) return;
    update();
    if (!("ResizeObserver" in window)) return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [mounted, overlayRef, update]);

  return style;
}

const OVERLAY_GUARDED_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "Enter",
  "Escape",
]);

/** The first (or last) text field in an editor, where Tab leaves the editor. */
function edgeField(root: HTMLElement | null, first: boolean) {
  const fields = [
    ...(root?.querySelectorAll<HTMLElement>(
      "input:not([type=hidden]):not([disabled]), textarea:not([disabled])",
    ) ?? []),
  ];
  return (first ? fields[0] : fields.at(-1)) ?? null;
}

/**
 * Portals an inline-cell editor OVER its cell so it can be wider than the
 * `table-fixed` column (body cells are `overflow-hidden`, which used to clip
 * the editor's Check/✗ buttons). The display trigger stays mounted in the
 * cell as the positioning anchor.
 *
 * Rendered from within the cell component on purpose: React portals bubble
 * synthetic events through the React tree, so the root's stopPropagation
 * still shields the row's onClick and the table container's row-nav keydown.
 */
export function CellEditorOverlay({
  anchorEl,
  onRequestCancel,
  cancelOnOutside = true,
  children,
}: {
  anchorEl: HTMLElement | null;
  onRequestCancel: (focusOptions?: FocusOptions) => void;
  /** Date inputs commit on composite blur, so their outside press must not cancel first. */
  cancelOnOutside?: boolean;
  children: React.ReactNode;
}) {
  const retainVirtualRow = React.useContext(CellEditorRetentionContext);
  React.useLayoutEffect(() => {
    const virtualKey =
      anchorEl?.closest<HTMLElement>("[data-virtual-key]")?.dataset.virtualKey;
    return virtualKey === undefined ? undefined : retainVirtualRow(virtualKey);
  }, [anchorEl, retainVirtualRow]);
  const overlayRef = React.useRef<HTMLDivElement>(null);
  const [saving, setSaving] = React.useState(false);
  const tabMove = React.useRef<boolean | null>(null);
  const [failure, setFailure] = React.useState<SaveFailure | null>(null);
  const holdDraft =
    failure !== null && ("conflict" in failure || failure.holdDraft === true);
  const reportFailure = React.useCallback((next: SaveFailure | null) => {
    if (next) tabMove.current = null;
    setFailure(next);
  }, []);
  // Disabling a control while saving drops focus to document.body; when the
  // save fails, recover focus back into the editor so the draft is ready to fix.
  React.useEffect(() => {
    if (saving || !failure) return;
    const overlay = overlayRef.current;
    if (!overlay) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && overlay.contains(active)) return;
    if (holdDraft) {
      overlay
        .querySelector<HTMLElement>(
          "[data-cell-review-action], [data-cell-review-cancel]",
        )
        ?.focus({ preventScroll: true });
      return;
    }
    overlay
      .querySelector<HTMLElement>(
        'input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), [role="combobox"]:not([aria-disabled="true"]), button:not([disabled])',
      )
      ?.focus({ preventScroll: true });
  }, [saving, failure, holdDraft]);
  React.useEffect(
    () => () => {
      if (tabMove.current === null) return;
      const pane = anchorEl?.closest<HTMLElement>("section[tabindex]");
      const shiftKey = tabMove.current;
      // Cleanup runs before the overlay leaves the DOM; replay Tab from the pane once it has.
      requestAnimationFrame(() => {
        pane?.focus();
        pane?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true }),
        );
      });
    },
    [anchorEl],
  );
  const style = useAnchoredOverlayStyle(anchorEl, overlayRef);

  // Document-level Escape: focus can legitimately sit OUTSIDE the overlay
  // (the trigger keeps focus after the opening click), where the overlay's
  // own onKeyDown never fires. Editors that handle Escape themselves (the
  // comboboxes closing their dropdown) stopPropagation, which also stops the
  // native event from reaching this listener — two-level Escape holds.
  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        tabMove.current = null;
        onRequestCancel();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onRequestCancel]);

  // Click-outside cancels. DOM containment (not React tree) is the reliable
  // check here: the combobox dropdown and the `Popover` primitive (e.g. the
  // date-picker's Calendar) are their own body-level portals, so allow
  // clicks inside either to keep the editor open.
  React.useEffect(() => {
    const handleMouseDown = (event: MouseEvent) => {
      if (holdDraft) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (overlayRef.current?.contains(target)) return;
      if (
        target.closest('[data-combobox-popup], [data-slot="popover-content"]')
      )
        return;
      if (anchorEl?.contains(target)) return;
      // Even editors that preserve invalid drafts on ordinary outside focus
      // must yield when another cell starts editing. Each cell owns local edit
      // state, so this is the shared single-editor coordinator.
      if (target.closest("[data-cell-edit-trigger]")) {
        onRequestCancel({ preventScroll: true });
        return;
      }
      // A retained offscreen trigger must not scroll back under the pointer:
      // doing so changes the mouseup target and consumes the intended click.
      if (cancelOnOutside) onRequestCancel({ preventScroll: true });
    };
    document.addEventListener("mousedown", handleMouseDown);
    return () => document.removeEventListener("mousedown", handleMouseDown);
  }, [anchorEl, cancelOnOutside, holdDraft, onRequestCancel]);

  if (!globalThis.document || !style) return null;

  return createPortal(
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- The table-editor portal guards row events; its nested input controls provide interaction semantics.
    <div
      ref={overlayRef}
      data-slot="cell-editor-overlay"
      aria-busy={saving}
      style={style}
      className={cn(
        "w-max rounded-lg bg-popover px-2 py-1 ring-1 ring-link",
        popoverElevationClassName,
      )}
      onClick={(e) => e.stopPropagation()}
      onChangeCapture={() => {
        if (!holdDraft) reportFailure(null);
      }}
      onKeyDown={(e) => {
        // Editor keys must not reach the table container's row-nav handler
        // (portal bubbling goes through the React tree). Escape with the
        // combobox dropdown open never gets here — the combobox stops its
        // own Escape — so this is the "second Escape" that cancels the edit.
        if (e.key === "Tab" && !e.defaultPrevented) {
          e.stopPropagation();
          const field = edgeField(overlayRef.current, e.shiftKey);
          // Tab moves natively between the editor's own fields and actions;
          // only leaving its edge field commits and advances. The commit runs
          // through the field's own Enter path, so a failed save keeps the
          // editor, its draft and focus, and the pending move is dropped.
          if (!field || field !== document.activeElement) return;
          e.preventDefault();
          tabMove.current = e.shiftKey;
          field.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Enter",
              ctrlKey: field instanceof HTMLTextAreaElement,
              bubbles: true,
              cancelable: true,
            }),
          );
          return;
        }
        // Any other key the member presses abandons a pending Tab move; the
        // synthetic commit Enter above is untrusted and keeps it.
        if (e.nativeEvent.isTrusted) tabMove.current = null;
        if (!OVERLAY_GUARDED_KEYS.has(e.key)) return;
        e.stopPropagation();
        if (e.key === "Escape") {
          tabMove.current = null;
          onRequestCancel();
        }
      }}
    >
      <CellEditorPendingContext value={setSaving}>
        <CellEditorFailureContext value={reportFailure}>
          <div
            className="contents"
            inert={holdDraft}
            aria-hidden={holdDraft || undefined}
          >
            {children}
          </div>
        </CellEditorFailureContext>
      </CellEditorPendingContext>
      {failure &&
        ("conflict" in failure ? (
          <CellConflictReview
            key={failure.conflict.revision}
            conflict={failure.conflict}
            saving={saving}
            onApply={failure.submit}
          />
        ) : (
          <ActionFailureNotice
            error={failure.error}
            onRetry={saving ? undefined : failure.retry}
            className="max-w-80 py-1"
          />
        ))}
      {holdDraft && (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          data-cell-review-cancel=""
          disabled={saving}
          onClick={() => onRequestCancel()}
        >
          Cancel editing
        </Button>
      )}
      {saving && (
        <output className="flex items-center gap-1 py-1 text-xs text-muted-foreground">
          <Spinner size="sm" /> Saving…
        </output>
      )}
    </div>,
    globalThis.document.body,
  );
}
