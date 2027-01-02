import { cn } from "cn";
import {
  createContext,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";

import { useMediaQuery } from "~/lib/hooks/use-media-query";
import { CloseIcon } from "~/ui/icons/close.gen";
import { DecrementIcon } from "~/ui/icons/decrement.gen";
import { PinIcon } from "~/ui/icons/pin.gen";
import { SidebarIcon } from "~/ui/icons/sidebar.gen";
import { UnpinIcon } from "~/ui/icons/unpin.gen";
import { Button } from "~/ui/primitives/button";
import { Kbd } from "~/ui/primitives/kbd";
import {
  Sheet,
  type SheetDetent,
  SheetDetentContent,
  SheetTitle,
  useSheetDetentHeights,
} from "~/ui/primitives/sheet";
import {
  buildPanelDrillCrumbs,
  type PanelDrillController,
  type PanelDrillEntry,
  PanelCrumbs,
  PanelDrillContext,
  usePanelDrillState,
} from "~/ui/surfaces/panel-drill";
import {
  PEEK_DESKTOP_QUERY,
  useContinuumKeys,
} from "~/ui/surfaces/peek-popover";

/* -------------------------------------------------------------------------- */
/* Width                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * The inspector's width, as one CSS custom property on the document root.
 * `styles.css` declares the default; the card and every host's trailing
 * scroll room read `var(--side-panel-width)`.
 */
export const SIDE_PANEL_WIDTH_VAR = "--side-panel-width";
/** One width for every inspector in the tab's session. */
const SIDE_PANEL_WIDTH_KEY = "cubby.side-panel-width";
const MIN_WIDTH_PX = 320;
const DEFAULT_WIDTH_PX = 400;
const MAX_WIDTH_PX = 720;
/** Room the content keeps beside the card. */
const MAX_VIEWPORT_SHARE = 0.6;
const KEYBOARD_STEP_PX = 16;

const widthListeners = new Set<() => void>();
let currentWidth: number | null = null;
let restored = false;

function maxInspectorWidth() {
  const viewport =
    globalThis.window?.innerWidth ?? MAX_WIDTH_PX / MAX_VIEWPORT_SHARE;
  return Math.round(
    Math.max(
      MIN_WIDTH_PX,
      Math.min(MAX_WIDTH_PX, viewport * MAX_VIEWPORT_SHARE),
    ),
  );
}

function clampWidth(width: number) {
  return Math.round(
    Math.min(maxInspectorWidth(), Math.max(MIN_WIDTH_PX, width)),
  );
}

function writeWidth(width: number | null) {
  currentWidth = width === null ? null : clampWidth(width);
  const root = globalThis.document?.documentElement;
  if (root) {
    if (currentWidth === null) root.style.removeProperty(SIDE_PANEL_WIDTH_VAR);
    else root.style.setProperty(SIDE_PANEL_WIDTH_VAR, `${currentWidth}px`);
  }
  try {
    if (currentWidth === null) sessionStorage.removeItem(SIDE_PANEL_WIDTH_KEY);
    else sessionStorage.setItem(SIDE_PANEL_WIDTH_KEY, String(currentWidth));
  } catch {
    // SILENT: storage can be unavailable (private mode); the width still applies.
  }
  for (const listener of widthListeners) listener();
}

/** Re-applies the session's width once per page load. */
function restoreWidth() {
  if (restored || !globalThis.window) return;
  restored = true;
  let stored: string | null = null;
  try {
    stored = sessionStorage.getItem(SIDE_PANEL_WIDTH_KEY);
  } catch {
    // SILENT: unreadable storage means no saved width; the default applies.
  }
  const parsed = stored === null ? Number.NaN : Number(stored);
  if (Number.isFinite(parsed)) writeWidth(parsed);
}

function useInspectorWidth() {
  const width = useSyncExternalStore(
    (listener) => {
      widthListeners.add(listener);
      return () => widthListeners.delete(listener);
    },
    () => currentWidth,
    () => null,
  );
  useEffect(restoreWidth, []);
  return { width, setWidth: writeWidth };
}

/** Dragging toward the content widens the card, whichever edge it rests on. */
const gripSign = (card: HTMLElement | null) =>
  card?.dataset.edge === "start" ? -1 : 1;

/**
 * The card's content-side grip: drag, or focus and use the arrow keys;
 * double-click or Home/0 restores the default width.
 */
export function InspectorResizeHandle() {
  const { setWidth } = useInspectorWidth();
  const handle = useRef<HTMLDivElement>(null);
  const [geometry, setGeometry] = useState({
    width: DEFAULT_WIDTH_PX,
    max: MAX_WIDTH_PX,
  });

  useLayoutEffect(() => {
    const card = handle.current?.closest<HTMLElement>(
      "[data-floating-inspector], [data-peek-popover]",
    );
    const measure = () => {
      const width = Math.round(
        card?.getBoundingClientRect().width || DEFAULT_WIDTH_PX,
      );
      const max = maxInspectorWidth();
      setGeometry((previous) =>
        previous.width === width && previous.max === max
          ? previous
          : { width, max },
      );
    };
    measure();
    const observer =
      card && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(measure)
        : null;
    if (card) observer?.observe(card);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  const drag = useRef<{
    pointerId: number;
    x: number;
    width: number;
    /** 1 when the grip is on the card's start side, -1 after an edge-jump. */
    sign: number;
    card: HTMLElement | null;
    /** The card's own width, put back when the press never moved. */
    resting: string;
    latest?: number;
  } | null>(null);
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const card = event.currentTarget.closest<HTMLElement>(
      "[data-floating-inspector], [data-peek-popover]",
    );
    drag.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      width: card?.getBoundingClientRect().width ?? DEFAULT_WIDTH_PX,
      sign: gripSign(card),
      card,
      resting: card?.style.getPropertyValue(SIDE_PANEL_WIDTH_VAR) ?? "",
    };
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (start?.pointerId !== event.pointerId) return;
    const next = clampWidth(
      start.width + start.sign * (start.x - event.clientX),
    );
    start.latest = next;
    // Only the card follows the pointer; the page reflows once, on release.
    start.card?.style.setProperty(SIDE_PANEL_WIDTH_VAR, `${next}px`);
  };
  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (start?.pointerId !== event.pointerId) return null;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    start.card?.style.setProperty(SIDE_PANEL_WIDTH_VAR, start.resting);
    return start;
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = finishDrag(event);
    if (start?.latest !== undefined) setWidth(start.latest);
  };
  const onPointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    finishDrag(event);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Home" || event.key === "0") {
      event.preventDefault();
      setWidth(null);
      return;
    }
    const toward =
      event.key === "ArrowLeft" ? 1 : event.key === "ArrowRight" ? -1 : 0;
    if (toward === 0) return;
    event.preventDefault();
    const card = event.currentTarget.closest<HTMLElement>(
      "[data-floating-inspector], [data-peek-popover]",
    );
    const step = toward * gripSign(card) * KEYBOARD_STEP_PX;
    setWidth((card?.getBoundingClientRect().width ?? DEFAULT_WIDTH_PX) + step);
  };
  return (
    <div
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- A focusable separator is the ARIA pattern for a keyboard-resizable splitter; <hr> cannot hold focus or pointer capture.
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize panel"
      ref={handle}
      aria-valuenow={geometry.width}
      aria-valuemin={Math.min(MIN_WIDTH_PX, geometry.width)}
      aria-valuemax={Math.max(geometry.max, geometry.width)}
      tabIndex={0}
      title="Drag to resize · double-click or Home/0 to reset"
      data-side-panel-resize=""
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onPointerCancel}
      onDoubleClick={() => setWidth(null)}
      onKeyDown={onKeyDown}
      // The grip faces the content: the start side, or the end side once the
      // card has jumped to the start edge.
      className="absolute inset-y-3 start-0 z-30 w-2 cursor-col-resize touch-none outline-none after:absolute after:inset-y-0 after:start-0.5 after:w-px after:rounded-full after:bg-transparent after:transition-colors hover:after:bg-ring focus-visible:after:bg-ring in-data-[edge=start]:start-auto in-data-[edge=start]:end-0 in-data-[edge=start]:after:start-auto in-data-[edge=start]:after:end-0.5"
    />
  );
}

/* -------------------------------------------------------------------------- */
/* One stack, one key handler                                                  */
/* -------------------------------------------------------------------------- */

/** The single breakpoint: the card floats from here up, a sheet below. */
export const INSPECTOR_FLOAT_QUERY = PEEK_DESKTOP_QUERY;

/** Whether inspectors float as a card (tablet and up) or sit in a sheet. */
function useInspectorFloats(): boolean {
  return useMediaQuery(INSPECTOR_FLOAT_QUERY, false);
}

/** What the root panel tells its stack: its name, its key and its J/K. */
interface InspectorRoot {
  /** The landmark's name ("Task inspector"). */
  label: string;
  /** The root record's key; a new key starts a new path at the root. */
  code?: string;
  onPrev?: () => void;
  onNext?: () => void;
}

export interface InspectorLevel {
  /** 1 for the root, 2 for the first level drilled from it, and so on. */
  depth: number;
  /** Inside a `FloatingInspectorLayout` (card or phone sheet). */
  floating: boolean;
  drill: PanelDrillController;
  /** The root panel's registration; ignored past the root. */
  setRoot: (root: InspectorRoot | null) => void;
  close?: () => void;
  minimize?: () => void;
  /** Present when the card can move between its opener and the docked edge. */
  pin?: InspectorPin;
}

interface InspectorPin {
  pinned: boolean;
  onChange: (pinned: boolean) => void;
}

const pinListeners = new Set<() => void>();
let pinnedInspector = false;

/** One choice for the tab: the next inspector opens where the last one sat. */
export function useInspectorPin(): InspectorPin {
  const pinned = useSyncExternalStore(
    (listener) => {
      pinListeners.add(listener);
      return () => pinListeners.delete(listener);
    },
    () => pinnedInspector,
    () => false,
  );
  return useMemo(
    () => ({
      pinned,
      onChange: (next) => {
        pinnedInspector = next;
        for (const listener of pinListeners) listener();
      },
    }),
    [pinned],
  );
}

const InspectorLevelContext = createContext<InspectorLevel | null>(null);

/** The inspector level this content renders in, or null outside one. */
export function useInspectorLevel(): InspectorLevel | null {
  return useContext(InspectorLevelContext);
}

/**
 * Push a level onto the floating inspector this renders inside, or null
 * outside one (a page, a peek, a nested sheet), where links keep navigating.
 */
export function useFloatingInspectorDrill(): {
  push: (entry: PanelDrillEntry) => void;
  close?: () => void;
} | null {
  const level = useInspectorLevel();
  const push = level?.floating ? level.drill.push : null;
  const close = level?.close;
  return useMemo(() => (push ? { push, close } : null), [push, close]);
}

/**
 * The levels of one inspector: the root panel, any levels drilled from it
 * (shown one at a time behind a crumb path) and the one key handler for all
 * of them. Esc pops a level, then closes; J/K go to the top level; M
 * minimises. A floating layout and a standalone `SidePanel` both render one.
 */
export function InspectorStack({
  root,
  rootCrumb,
  resetKey,
  onClose,
  onMinimize,
  floating,
  keysEnabled,
  pin,
  onRootChange,
}: {
  root: ReactNode;
  /** The root's crumb once a level is drilled. */
  rootCrumb: ReactNode;
  /** A new value (a new selection) returns to the root. */
  resetKey?: string;
  onClose?: () => void;
  onMinimize?: () => void;
  floating: boolean;
  keysEnabled: boolean;
  pin?: InspectorPin;
  onRootChange?: (root: InspectorRoot | null) => void;
}) {
  const drill = usePanelDrillState();
  const ref = useRef<HTMLDivElement>(null);
  const rootRef = useRef<InspectorRoot | null>(null);
  const [rootCode, setRootCode] = useState<string | undefined>();
  const onRootChangeRef = useRef(onRootChange);
  onRootChangeRef.current = onRootChange;
  const setRoot = useCallback((next: InspectorRoot | null) => {
    const previous = rootRef.current;
    rootRef.current = next;
    if (previous?.label !== next?.label || previous?.code !== next?.code)
      onRootChangeRef.current?.(next);
    setRootCode(next?.code);
  }, []);

  // A new selection (title or root record) starts its own path.
  const identity = `${resetKey ?? ""}\u0000${rootCode ?? ""}`;
  const [seen, setSeen] = useState(identity);
  if (seen !== identity) {
    setSeen(identity);
    drill.clear();
  }

  const depth = drill.stack.length + 1;
  const previousDepth = useRef(depth);
  const direction = depth >= previousDepth.current ? "forward" : "back";
  useEffect(() => {
    previousDepth.current = depth;
  }, [depth]);

  // Focus inside a level that goes away lands on the stack, not the body.
  const pop = useCallback(() => {
    const element = ref.current;
    const inside = element?.contains(document.activeElement) ?? false;
    drill.pop();
    if (inside)
      requestAnimationFrame(() => {
        if (!element?.contains(document.activeElement))
          element?.focus({ preventScroll: true });
      });
  }, [drill]);

  const current = drill.current;
  useContinuumKeys(ref, keysEnabled, () =>
    current
      ? {
          onClose: pop,
          onPrev: current.onPrev,
          onNext: current.onNext,
          onMinimize,
        }
      : {
          onClose,
          onPrev: rootRef.current?.onPrev,
          onNext: rootRef.current?.onNext,
          onMinimize,
        },
  );

  // One stable level value per mounted depth: the root, then each drill entry.
  const levels = useMemo(
    () =>
      Array.from({ length: depth }, (_, index): InspectorLevel => ({
        depth: index + 1,
        floating,
        drill,
        setRoot,
        close: onClose,
        minimize: onMinimize,
        pin,
      })),
    [depth, floating, drill, setRoot, onClose, onMinimize, pin],
  );
  const crumbs = depth > 1 ? buildPanelDrillCrumbs(rootCrumb, drill) : null;

  return (
    <PanelDrillContext value={drill}>
      <div
        ref={ref}
        tabIndex={-1}
        data-inspector-stack=""
        data-depth={depth}
        className="flex h-full min-h-0 min-w-0 flex-1 flex-col outline-none"
      >
        {crumbs ? (
          <PanelCrumbs
            crumbs={crumbs}
            trailing={
              <>
                {pin ? <PinButton pin={pin} /> : null}
                {onMinimize ? <MinimizeButton onClick={onMinimize} /> : null}
                {onClose ? <CloseButton onClick={onClose} /> : null}
              </>
            }
          />
        ) : null}
        <InspectorLevelContext value={levels[0] ?? null}>
          <div
            hidden={depth > 1}
            data-direction="back"
            className={cn(
              "flex min-h-0 flex-1 flex-col",
              direction === "back" && "inspector-level",
            )}
          >
            {root}
          </div>
        </InspectorLevelContext>
        {drill.stack.map((entry, index) => (
          <InspectorLevelContext
            key={entry.levelKey}
            value={levels[index + 1] ?? null}
          >
            <div
              hidden={index !== drill.stack.length - 1}
              data-direction={direction}
              className="inspector-level flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
            >
              {entry.content}
            </div>
          </InspectorLevelContext>
        ))}
      </div>
    </PanelDrillContext>
  );
}

export function PinButton({ pin }: { pin: InspectorPin }) {
  const label = pin.pinned ? "Unpin panel" : "Pin panel";
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      aria-pressed={pin.pinned}
      title={label}
      onClick={() => pin.onChange(!pin.pinned)}
    >
      {pin.pinned ? <UnpinIcon /> : <PinIcon />}
    </Button>
  );
}

export function MinimizeButton({ onClick }: { onClick: () => void }) {
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label="Minimise panel"
      aria-keyshortcuts="M"
      onClick={onClick}
    >
      <DecrementIcon />
    </Button>
  );
}

export function CloseButton({
  onClick,
  label = "Close panel",
}: {
  onClick: () => void;
  label?: string;
}) {
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label={label}
      aria-keyshortcuts="Escape"
      onClick={onClick}
    >
      <CloseIcon />
    </Button>
  );
}

/* -------------------------------------------------------------------------- */
/* Layout                                                                      */
/* -------------------------------------------------------------------------- */

const FloatingInspectorHostContext = createContext(false);

/**
 * Inside a `FloatingInspectorLayout`'s content: horizontal scrollers and end
 * aligned chrome there add `--floating-inspector-inset` of trailing room.
 */
export function useInFloatingInspectorHost(): boolean {
  return useContext(FloatingInspectorHostContext);
}

/** The card's inset from the viewport's end and bottom edges. */
const GAP_PX = 16;
/** Between an unpinned card and the element it explains. */
const ANCHOR_GAP_PX = 6;
/** Below this much room under the selection, the side with more room wins. */
const ANCHOR_ROOM_PX = 400;
const EXIT_MS = 100;
const CONTENT_INSET = "calc(var(--side-panel-width) + 2rem)";
const cardStyle: CSSProperties = { top: GAP_PX };
// SAFETY: React CSSProperties omits custom properties; the card and its
// resize grip read this one as a CSS length.
const wideCardStyle = {
  ...cardStyle,
  [SIDE_PANEL_WIDTH_VAR]: "38rem",
} as CSSProperties;
const TOAST_INSET_VAR = "--floating-inspector-toast-inset";
const SHEET_INSET_VAR = "--floating-inspector-sheet-inset";

const isOpen = (panel: ReactNode) =>
  panel !== null && panel !== undefined && panel !== false;

/** Keeps the last panel rendered for its exit, then lets it go. */
function useExitingPanel(panel: ReactNode) {
  const open = isOpen(panel);
  const last = useRef<ReactNode>(panel);
  if (open) last.current = panel;
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  useEffect(() => {
    if (open || !mounted) return;
    const timer = setTimeout(() => {
      last.current = null;
      setMounted(false);
    }, EXIT_MS);
    return () => clearTimeout(timer);
  }, [open, mounted]);
  return { open, content: mounted ? last.current : null, closing: !open };
}

/**
 * Remembers what held focus outside the inspector while it was open, and
 * hands focus back there when the inspector closes with focus inside it (or
 * nowhere).
 */
function useReturnFocus(
  open: boolean,
  surfaces: () => readonly (HTMLElement | null)[],
  preferred?: () => HTMLElement | null,
) {
  const readPreferred = useRef(preferred);
  readPreferred.current = preferred;
  const opener = useRef<HTMLElement | null>(null);
  const read = useRef(surfaces);
  read.current = surfaces;
  useEffect(() => {
    if (!open) return;
    const inside = (node: Node | null) =>
      read.current().some((surface) => surface?.contains(node) ?? false);
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      !inside(active)
    )
      opener.current = active;
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target !== document.body &&
        !inside(target)
      )
        opener.current = target;
    };
    document.addEventListener("focusin", onFocusIn);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      const now = document.activeElement;
      const stranded = now === null || now === document.body || inside(now);
      const target = readPreferred.current?.() ?? opener.current;
      if (stranded && target?.isConnected)
        target.focus({ preventScroll: true });
    };
  }, [open]);
}

/** Rest an unpinned card under its selection, or above when that has more room. */
function placeAtSelection(card: HTMLElement, target: DOMRect) {
  const viewport = document.documentElement.clientWidth;
  const height = window.innerHeight;
  const tallest = height - 2 * GAP_PX;
  const top = Math.max(GAP_PX, target.bottom + ANCHOR_GAP_PX);
  const bottom = Math.max(GAP_PX, height - target.top + ANCHOR_GAP_PX);
  const roomBelow = height - GAP_PX - top;
  const roomAbove = height - GAP_PX - bottom;
  const below = roomBelow >= ANCHOR_ROOM_PX || roomBelow >= roomAbove;
  const left = Math.max(
    GAP_PX,
    Math.min(target.left, viewport - GAP_PX - card.offsetWidth),
  );
  card.style.top = below ? `${Math.round(top)}px` : "auto";
  card.style.bottom = below ? "auto" : `${Math.round(bottom)}px`;
  card.style.left = `${Math.round(left)}px`;
  card.style.right = "auto";
  card.style.maxHeight = `${Math.round(Math.min(tallest, below ? roomBelow : roomAbove))}px`;
  card.style.translate = "";
  card.style.transformOrigin = below ? "left top" : "left bottom";
  card.dataset.edge = "start";
}

/** Back to the stylesheet's docked edge; `place` sets the top and edge-jump. */
function clearAnchoredPlacement(card: HTMLElement) {
  for (const property of ["bottom", "left", "right", "max-height"])
    card.style.removeProperty(property);
}

/**
 * Content at full width with its inspector floating over the end edge: a
 * fixed card (top aligned to the content, 16px from the end and bottom) at
 * tablet and up, a non-modal sheet with short / medium / full detents below.
 *
 * The inspector stays open while the member clicks around and retargets in
 * place. `selection` reports the selected element's box; when the card would
 * cover its centre, the card jumps to the start edge. `M` minimises to a pill
 * and back, Esc steps back one level and then closes, and focus returns to
 * the opener. Hosts read `--floating-inspector-inset` for trailing scroll
 * room so the card never hides the last columns, a columns menu or a pager.
 *
 * With `pin`, an unpinned card rests beside its selection and takes focus;
 * pinning docks that same card, so its path, scroll and drafts carry over.
 */
export function FloatingInspectorLayout({
  panel,
  title,
  onClose,
  selection,
  pin,
  wide = false,
  container,
  returnFocus,
  className,
  children,
}: {
  /** The open panel (usually a `SidePanel`), or null when nothing is open. */
  panel: ReactNode;
  /**
   * Names the selection: the sheet's title and the root crumb. A new title
   * returns a drilled inspector to its root.
   */
  title: string;
  onClose: () => void;
  /**
   * The selected element's box, read on every layout pass. Defaults to the
   * row, cell, chip or control last clicked or focused in the content.
   */
  selection?: () => DOMRect | null;
  /** Lets the member choose between the selection and the docked edge. */
  pin?: InspectorPin;
  /** Gives an unpinned card room for a table until the member resizes it. */
  wide?: boolean;
  /** Aligns a docked card when the layout wraps no content of its own. */
  container?: () => HTMLElement | null;
  /** Where focus goes on close when the opener may have unmounted. */
  returnFocus?: () => HTMLElement | null;
  className?: string;
  children?: ReactNode;
}) {
  const floats = useInspectorFloats();
  const { width: chosenWidth } = useInspectorWidth();
  const { open, content, closing } = useExitingPanel(panel);
  const [minimized, setMinimized] = useState(false);
  if (!content && minimized) setMinimized(false);
  const [rootLabel, setRootLabel] = useState<string | undefined>();
  const onRootChange = useCallback(
    (root: InspectorRoot | null) => setRootLabel(root?.label),
    [],
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<Element | null>(null);
  const selectionRef = useRef(selection);
  selectionRef.current =
    selection ??
    (() =>
      anchorRef.current?.isConnected
        ? anchorRef.current.getBoundingClientRect()
        : null);
  const noteAnchor = (event: { target: EventTarget | null }) => {
    if (!(event.target instanceof Element)) return;
    anchorRef.current =
      event.target.closest(
        "[role=gridcell], [role=row], tr, li, button, a, [data-selection-anchor]",
      ) ?? event.target;
  };
  const label = rootLabel ?? title;
  const showCard = floats && content !== null;
  const cardVisible = showCard && open && !minimized;
  const anchored = pin?.pinned === false;
  const docked = cardVisible && !anchored;

  useReturnFocus(
    open,
    () => [cardRef.current, pillRef.current, sheetRef.current],
    returnFocus,
  );

  // Minimising moves focus to the pill; restoring moves it back into the card.
  const focusAfterToggle = useRef(false);
  const minimize = useCallback(() => {
    const active = document.activeElement;
    focusAfterToggle.current =
      (cardRef.current?.contains(active) ?? false) ||
      (pillRef.current?.contains(active) ?? false);
    setMinimized((previous) => !previous);
  }, []);
  useEffect(() => {
    if (!focusAfterToggle.current) return;
    focusAfterToggle.current = false;
    const target = minimized
      ? pillRef.current
      : cardRef.current?.querySelector<HTMLElement>("[data-inspector-stack]");
    target?.focus({ preventScroll: true });
  }, [minimized]);

  // A pinnable card opens on an explicit click or Enter, so focus follows it.
  const takesFocus = pin !== undefined && cardVisible;
  useEffect(() => {
    const card = cardRef.current;
    if (!takesFocus || !card || card.contains(document.activeElement)) return;
    card
      .querySelector<HTMLElement>("[data-inspector-stack]")
      ?.focus({ preventScroll: true });
  }, [takesFocus]);

  // Place the card: top at the content's top, edge-jump off the selection.
  const containerOverride = useRef(container);
  containerOverride.current = container;
  const lastTarget = useRef<DOMRect | null>(null);
  if (!content) lastTarget.current = null;
  const place = useCallback(() => {
    const card = cardRef.current;
    const container =
      containerOverride.current?.() ?? containerRef.current ?? document.body;
    const root = document.documentElement;
    if (!card || card.hidden) {
      root.style.removeProperty(TOAST_INSET_VAR);
      return;
    }
    const read = selectionRef.current?.();
    const target = read && read.width + read.height > 0 ? read : null;
    if (target) lastTarget.current = target;
    // A virtualized row can unmount under its card; the card holds its place.
    if (anchored && lastTarget.current) {
      root.style.removeProperty(TOAST_INSET_VAR);
      placeAtSelection(card, lastTarget.current);
      return;
    }
    clearAnchoredPlacement(card);
    const box = container.getBoundingClientRect();
    const top = Math.max(GAP_PX, Math.round(box.top));
    card.style.top = `${top}px`;
    const width = card.offsetWidth;
    const viewport = root.clientWidth;
    const restLeft = viewport - GAP_PX - width;
    let shift = 0;
    if (target) {
      const x = target.left + target.width / 2;
      const y = target.top + target.height / 2;
      const covered =
        x >= restLeft &&
        x <= restLeft + width &&
        y >= top &&
        y <= window.innerHeight - GAP_PX;
      const jumpLeft = Math.max(GAP_PX, Math.round(box.left) + GAP_PX);
      const coveredAfterJump = x >= jumpLeft && x <= jumpLeft + width;
      if (covered && !coveredAfterJump && jumpLeft < restLeft)
        shift = jumpLeft - restLeft;
    }
    card.style.translate = shift ? `${shift}px 0` : "";
    card.style.transformOrigin = shift ? "right center" : "left center";
    card.dataset.edge = shift ? "start" : "end";
    // Toasts clear the card at the end edge.
    root.style.setProperty(
      TOAST_INSET_VAR,
      shift ? "0px" : `${width + GAP_PX}px`,
    );
  }, [anchored]);

  // Every render may carry a new selection (a click, J/K): place again.
  useLayoutEffect(() => {
    if (cardVisible) place();
  });
  useEffect(() => {
    const root = document.documentElement;
    if (!cardVisible) {
      root.style.removeProperty(TOAST_INSET_VAR);
      return;
    }
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        place();
      });
    };
    window.addEventListener("scroll", schedule, {
      capture: true,
      passive: true,
    });
    window.addEventListener("resize", schedule);
    // jsdom has no ResizeObserver; scroll and resize still place the card.
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(schedule);
    if (cardRef.current) observer?.observe(cardRef.current);
    if (containerRef.current) observer?.observe(containerRef.current);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule, { capture: true });
      window.removeEventListener("resize", schedule);
      observer?.disconnect();
      root.style.removeProperty(TOAST_INSET_VAR);
    };
  }, [cardVisible, place]);

  const stack = content ? (
    <InspectorStack
      root={content}
      rootCrumb={title}
      resetKey={title}
      onClose={onClose}
      onMinimize={floats ? minimize : undefined}
      floating
      keysEnabled={open}
      pin={floats ? pin : undefined}
      onRootChange={onRootChange}
    />
  ) : null;

  // SAFETY: React CSSProperties omits custom properties; this value is a CSS
  // length that hosts read as trailing room.
  const insetStyle = {
    "--floating-inspector-inset": CONTENT_INSET,
  } as CSSProperties;
  const hostStyle = docked ? insetStyle : undefined;

  return (
    <>
      {children === undefined ? null : (
        <div
          ref={containerRef}
          data-floating-inspector-host=""
          className={cn("min-w-0", className)}
          style={hostStyle}
          onPointerDownCapture={noteAnchor}
          onFocusCapture={noteAnchor}
        >
          <FloatingInspectorHostContext value>
            {children}
          </FloatingInspectorHostContext>
        </div>
      )}
      {showCard
        ? createPortal(
            <>
              <aside
                ref={cardRef}
                aria-label={label}
                data-floating-inspector=""
                data-pinned={pin ? pin.pinned : undefined}
                data-closing={closing ? "" : undefined}
                hidden={minimized}
                inert={closing}
                className="floating-inspector fixed end-4 bottom-4 z-40 flex w-(--side-panel-width) max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-sheet border border-hairline-strong bg-sheet text-sm text-foreground shadow-overlay print:hidden"
                style={
                  anchored && wide && chosenWidth === null
                    ? wideCardStyle
                    : cardStyle
                }
              >
                <InspectorResizeHandle />
                {stack}
              </aside>
              {minimized ? (
                <button
                  ref={pillRef}
                  type="button"
                  data-floating-inspector-pill=""
                  title="Show panel (M)"
                  aria-keyshortcuts="M"
                  onClick={minimize}
                  className="floating-inspector fixed end-4 bottom-4 z-40 inline-flex h-9 max-w-80 items-center gap-2 rounded-full border border-hairline-strong bg-sheet ps-3 pe-2 text-sm text-foreground shadow-overlay outline-none hover:bg-well focus-visible:ring-2 focus-visible:ring-ring print:hidden pointer-coarse:min-h-11"
                >
                  <SidebarIcon aria-hidden className="size-4 shrink-0" />
                  <span className="min-w-0 truncate">{label}</span>
                  <Kbd aria-hidden>M</Kbd>
                </button>
              ) : null}
            </>,
            document.body,
          )
        : null}
      {floats ? null : (
        <PhoneInspectorSheet
          open={open}
          title={title}
          onClose={onClose}
          sheetRef={sheetRef}
        >
          {stack}
        </PhoneInspectorSheet>
      )}
    </>
  );
}

/** Below the breakpoint: the same stack in a non-modal detent sheet. */
function PhoneInspectorSheet({
  open,
  title,
  onClose,
  sheetRef,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  sheetRef: React.RefObject<HTMLDivElement | null>;
  children: ReactNode;
}) {
  const [detent, setDetent] = useState<SheetDetent>("medium");
  const heights = useSheetDetentHeights();
  if (!open && detent !== "medium") setDetent("medium");
  // Toasts sit above the sheet while the page behind it stays live.
  const inset = open && detent !== "full" ? heights[detent] : null;
  useEffect(() => {
    const root = document.documentElement;
    if (inset === null) root.style.removeProperty(SHEET_INSET_VAR);
    else root.style.setProperty(SHEET_INSET_VAR, `${inset}px`);
    return () => {
      root.style.removeProperty(SHEET_INSET_VAR);
    };
  }, [inset]);
  return (
    <Sheet
      open={open}
      modal={false}
      disablePointerDismissal
      // The stack owns Esc (pop a level, then close). Base UI's own dismissal
      // would preventDefault and stop it, so the stack's handler never ran.
      onOpenChange={(_next, details) => {
        if (details.reason !== "escape-key") return;
        details.cancel();
        details.allowPropagation();
      }}
    >
      <SheetDetentContent
        ref={sheetRef}
        detent={detent}
        onDetentChange={setDetent}
        onDismiss={onClose}
        data-floating-inspector-sheet=""
      >
        <SheetTitle className="sr-only">{title}</SheetTitle>
        {children}
      </SheetDetentContent>
    </Sheet>
  );
}
