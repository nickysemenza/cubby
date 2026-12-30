import { cn } from "cn";
import {
  createContext,
  type ContextType,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { DenseCellContext } from "~/ui/data-ink/stacked-value";

import { useCellActive, useCoarsePointer, useRowActive } from "./row-activity";

const FRAME_CLASS = "relative flex w-full min-w-0 items-center gap-0.5";
const RAIL_CLASS = "flex shrink-0 items-center";
const FLOATING_RAIL_CLASS = `${RAIL_CLASS} table-row-surface absolute inset-y-0 end-0 my-auto h-fit rounded-sm bg-[var(--table-record-surface,var(--table-row-surface))] [td.text-right_&]:start-0 [td.text-right_&]:end-auto`;

type FrameProps = {
  children: ReactNode;
  trailing: ReactNode;
  overlay?: boolean;
  className?: string;
};

type FrameRenderProps = Omit<FrameProps, "trailing"> & {
  trailing: ReactNode | (() => ReactNode);
};

type DenseCell = NonNullable<ContextType<typeof DenseCellContext>>;

/** Nested controls share their desktop cell's rail without wrapping its value. */
export type DesktopFrameCell = DenseCell & {
  floatingRail: HTMLElement | null | "in-flow";
};

function isDesktopCell(cell: DenseCell | null): cell is DesktopFrameCell {
  return cell !== null && "floatingRail" in cell;
}

function frame(props: FrameRenderProps, value: ReactNode, rail: ReactNode) {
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

function renderTrailing(trailing: FrameRenderProps["trailing"]) {
  return typeof trailing === "function" ? trailing() : trailing;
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
  return renderCellFrame(props, cell);
}

export function renderCellFrame(
  props: FrameRenderProps,
  cell: DenseCell | null,
) {
  if (!props.overlay) {
    return frame(
      props,
      valueSlot(props.children),
      inlineRail(renderTrailing(props.trailing)),
    );
  }
  if (isDesktopCell(cell)) {
    const host = cell.floatingRail;
    return frame(
      props,
      valueSlot(props.children),
      host === "in-flow" ? (
        inlineRail(renderTrailing(props.trailing))
      ) : host ? (
        <DesktopFloatingRail host={host} trailing={props.trailing} />
      ) : null,
    );
  }
  return <StandaloneFrame {...props} />;
}

/**
 * Portals a nested rail control only when this frame sits inside the active
 * cell's `<td>`. The row owns the shared `DenseCellContext` so activating a
 * cell never wraps or remounts cell content.
 */
function DesktopFloatingRail({
  host,
  trailing,
}: {
  host: HTMLElement;
  trailing: FrameRenderProps["trailing"];
}) {
  const [matchedHost, setMatchedHost] = useState<HTMLElement | null>(null);
  const markerRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const hostCell = host.closest("td");
    const ownCell = markerRef.current?.closest("td");
    setMatchedHost(hostCell !== null && hostCell === ownCell ? host : null);
  }, [host]);
  return (
    <>
      <span ref={markerRef} hidden aria-hidden="true" />
      {matchedHost === host && createPortal(renderTrailing(trailing), host)}
    </>
  );
}

function StandaloneFrame(props: FrameRenderProps) {
  const active = useRowActive();
  const coarse = useCoarsePointer();
  if (coarse)
    return frame(
      props,
      valueSlot(props.children),
      inlineRail(renderTrailing(props.trailing)),
    );
  if (!active) return frame(props, valueSlot(props.children), null);
  return <FloatingFrame {...props} />;
}

function FloatingFrame(props: FrameRenderProps) {
  const active = useCellActive();
  const host = useContext(FloatingRail);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return frame(
    props,
    <FloatingRail.Provider value={slot}>
      {valueSlot(props.children)}
    </FloatingRail.Provider>,
    host !== undefined
      ? host && createPortal(renderTrailing(props.trailing), host)
      : active && (
          <span data-cell-rail="" className={FLOATING_RAIL_CLASS}>
            <span ref={setSlot} className="contents" />
            {renderTrailing(props.trailing)}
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
 * quiet until hovered. Callers/surfaces (Button mobileSize or record-page.css)
 * supply the coarse-pointer 44px touch target.
 */
export const CELL_RAIL_BUTTON_CLASS =
  "size-4 shrink-0 [&_svg]:size-2.5 rounded-sm text-muted-foreground/70 hover:bg-muted hover:text-foreground focus-visible:text-foreground";
