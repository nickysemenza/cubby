"use client";

import type * as React from "react";
import type { KeyboardEvent, MouseEvent, TouchEvent } from "react";

type ResizeStartEvent = MouseEvent<HTMLDivElement> | TouchEvent<HTMLDivElement>;

/** Keyboard step in CSS pixels; Shift takes a larger stride. */
const KEY_STEP = 8;
const KEY_STEP_LARGE = 40;

/** The drag guide runs from the header to the pane's visible bottom, not the viewport's. */
function measureGuide(handle: HTMLDivElement) {
  const pane =
    handle.closest('[data-slot="table-pane"]') ?? handle.closest("table");
  if (!pane) return;
  const height =
    pane.getBoundingClientRect().bottom - handle.getBoundingClientRect().top;
  if (height > 0) {
    handle.style.setProperty("--table-pane-height", `${Math.round(height)}px`);
  }
}

/**
 * Thin adapter around v9's native mouse/touch resize handler. With
 * `columnResizeMode: "onEnd"`, the table commits once at gesture end and the
 * table retains that width for the current session.
 *
 * Keyboard: the handle is a focusable vertical separator. ArrowLeft/ArrowRight
 * step the width through `onResizeBy` (Shift for a larger stride) and Home
 * resets it, matching the double-click.
 */
export function ColumnResizeHandle({
  onResizeStart,
  onReset,
  onResizeBy,
  size,
  label = "Resize column",
  dragging,
  deltaOffset,
}: {
  dragging: boolean;
  deltaOffset: number;
  /**
   * Must be the handler returned by `header.getResizeHandler()`, not the
   * method itself. v9's header method reads `this`, so passing the bare
   * prototype function loses the header instance before a resize can begin.
   */
  onResizeStart: (event: ResizeStartEvent) => void;
  onReset: () => void;
  /**
   * Keyboard resize: grow (positive) or shrink (negative) by a pixel delta.
   * The second argument is the column's painted width, so a flexible column
   * can seed from what the person sees.
   */
  onResizeBy?: (delta: number, paintedWidth: number) => void;
  /** Current width in pixels, announced as the separator's value. */
  size?: number;
  /** Accessible name; include the column name when available. */
  label?: string;
}) {
  // SAFETY: React CSSProperties omits custom properties; this value is a CSS pixel length.
  const style = { "--resize-delta": `${deltaOffset}px` } as React.CSSProperties;
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
    const painted = Math.round(
      event.currentTarget.parentElement?.getBoundingClientRect().width ?? 0,
    );
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      if (!onResizeBy) return;
      event.preventDefault();
      event.stopPropagation();
      onResizeBy(event.key === "ArrowRight" ? step : -step, painted);
    } else if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      onReset();
    }
  };
  return (
    <div
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- A focusable separator is the ARIA pattern for a keyboard-resizable splitter; <hr> cannot hold focus or pointer capture.
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={size != null ? Math.round(size) : undefined}
      title={
        onResizeBy
          ? "Drag or use arrow keys to resize · double-click or Home to reset"
          : "Drag to resize · double-click or Home to reset"
      }
      data-dragging={dragging ? "" : undefined}
      className="table-resize-handle absolute top-0 right-0 z-10 h-full w-1.5 cursor-col-resize touch-none select-none focus-visible:outline-none"
      style={style}
      onKeyDown={onKeyDown}
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
        measureGuide(event.currentTarget);
        onResizeStart(event);
      }}
      onTouchStart={(event) => {
        event.preventDefault();
        event.stopPropagation();
        measureGuide(event.currentTarget);
        onResizeStart(event);
      }}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onReset();
      }}
    />
  );
}
