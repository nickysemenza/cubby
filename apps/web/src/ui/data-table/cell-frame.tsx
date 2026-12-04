import { cn } from "cn";
import {
  createContext,
  type ContextType,
  type ReactNode,
  useContext,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { DenseCellContext } from "~/ui/values/stacked-value";

import { useCellActive, useCoarsePointer, useRowActive } from "./row-activity";

const FRAME_CLASS = "relative flex w-full min-w-0 items-center gap-0.5";
const RAIL_CLASS = "flex shrink-0 items-center";
const FLOATING_RAIL_CLASS = `${RAIL_CLASS} absolute inset-y-0 end-0 my-auto h-fit rounded-sm bg-(--table-row-surface) [td.text-right_&]:start-0 [td.text-right_&]:end-auto`;

type FrameProps = {
  children: ReactNode;
  trailing: ReactNode;
  overlay?: boolean;
  className?: string;
};

type DenseCell = NonNullable<ContextType<typeof DenseCellContext>>;

/** Nested controls share their desktop cell's rail without wrapping its value. */
export type DesktopFrameCell = DenseCell & {
  floatingRail: HTMLElement | null | "in-flow";
};

function isDesktopCell(cell: DenseCell | null): cell is DesktopFrameCell {
  return cell !== null && "floatingRail" in cell;
}

function frame(props: FrameProps, value: ReactNode, rail: ReactNode) {
  return (
    <span
      data-cell-frame=""
      className={
        props.className ? cn(FRAME_CLASS, props.className) : FRAME_CLASS
      }
    >
      {value}
      {rail}
    </span>
  );
}

function valueSlot(children: ReactNode) {
  return (
    <span data-cell-value="" className="min-w-0 flex-1 truncate">
      {children}
    </span>
  );
}

function inlineRail(trailing: ReactNode) {
  return (
    <span data-cell-rail="" className={RAIL_CLASS}>
      {trailing}
    </span>
  );
}

/** Only the active row mounts these cell subscriptions and only its active cell owns a slot. */
export function DesktopCellRail({
  slotRef,
  children,
}: {
  slotRef: (slot: HTMLSpanElement | null) => void;
  children: ReactNode;
}) {
  return useCellActive() ? (
    <span data-cell-rail="" className={FLOATING_RAIL_CLASS}>
      <span ref={slotRef} className="contents" />
      {children}
    </span>
  ) : null;
}

/**
 * One anatomy for every decorated table cell: a value slot that truncates
 * with an ellipsis, then a rail of fixed-size affordances (explanation,
 * relation workbench, resolution badge, suggestion mark).
 *
 * Regression: decorations used to be appended as bare flex siblings of a
 * `min-w-0` value that never clipped, so in a narrow column the text spilled
 * out under the icon ("$2.ⓘ99"). The value slot owns the clip; a reserved
 * rail never shrinks, lines up at the column's end edge, and sizing adds its
 * width to the column.
 *
 * An `overlay` rail reserves nothing: it mounts only in the hovered or
 * focused cell of the active row and sits over the cell's free edge, the
 * start of a right-aligned number or the end of text. Reserved rails put 18px
 * in every cell of 100 list columns. Coarse pointers have no hover, so their
 * rail stays in flow and visible.
 *
 * A floating frame nested in another (a relation workbench inside an
 * explanation) portals its controls into the outer rail. Regression: both
 * rails floated on the same spot and the ⓘ covered the workbench button.
 */
export function CellFrame(props: FrameProps) {
  const cell = useContext(DenseCellContext);
  if (props.overlay && isDesktopCell(cell)) {
    const host = cell.floatingRail;
    return frame(
      props,
      valueSlot(props.children),
      host === "in-flow"
        ? inlineRail(props.trailing)
        : host && createPortal(props.trailing, host),
    );
  }
  return <StandaloneFrame {...props} />;
}

function StandaloneFrame(props: FrameProps) {
  const active = useRowActive();
  const coarse = useCoarsePointer();
  if (!props.overlay || coarse)
    return frame(props, valueSlot(props.children), inlineRail(props.trailing));
  if (!active) return frame(props, valueSlot(props.children), null);
  return <FloatingFrame {...props} />;
}

function FloatingFrame(props: FrameProps) {
  const active = useCellActive();
  const host = useContext(FloatingRail);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return frame(
    props,
    <FloatingRail.Provider value={slot}>
      {valueSlot(props.children)}
    </FloatingRail.Provider>,
    host !== undefined
      ? host && createPortal(props.trailing, host)
      : active && (
          <span data-cell-rail="" className={FLOATING_RAIL_CLASS}>
            <span ref={setSlot} className="contents" />
            {props.trailing}
          </span>
        ),
  );
}

/**
 * The rail slot of the enclosing floating frame: undefined outside one, null
 * while its row is inactive and the rail unmounted.
 */
const FloatingRail = createContext<HTMLElement | null | undefined>(undefined);

/**
 * Icon-only rail control: 16px square with a 10px glyph, always visible,
 * quiet until hovered. Coarse pointers keep the 44px touch floor.
 */
export const CELL_RAIL_BUTTON_CLASS =
  "size-4 shrink-0 [&_svg]:size-2.5 rounded-sm text-muted-foreground/70 hover:bg-muted hover:text-foreground focus-visible:text-foreground";
