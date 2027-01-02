import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
} from "react";

import { useMediaQuery } from "~/lib/hooks/use-media-query";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { CloseIcon } from "~/ui/icons/close.gen";
import { Button } from "~/ui/primitives/button";
import { Kbd } from "~/ui/primitives/kbd";
import {
  buildPanelDrillCrumbs,
  PanelCrumbs,
  PanelDrillContext,
  usePanelDrillState,
} from "~/ui/surfaces/panel-drill";

interface ContinuumKeys {
  onPrev?: () => void;
  onNext?: () => void;
  onClose?: () => void;
  /** Enter: step one level deeper (Peek → Nested Sheet). */
  onExpand?: () => void;
  /** ⌘/Ctrl+Enter: the full dossier route. */
  onOpenFull?: () => void;
  /** M: tuck the surface away to a pill, and back. */
  onMinimize?: () => void;
}

/**
 * The detail continuum's keyboard, and the floating inspector's: J/K step the
 * inspected row without closing, Esc steps back, Enter expands, ⌘Enter opens
 * the dossier, M minimises. Every 100+/day key acts at once (no transition).
 * A dialog opened on top of the surface owns its own keys; the surface's own
 * sheet does not. A focused link or button keeps its own Enter. `keys` may be
 * a function, read when the key arrives.
 */
export function useContinuumKeys(
  surface: RefObject<HTMLElement | null>,
  enabled: boolean,
  keysOrRead: ContinuumKeys | (() => ContinuumKeys),
) {
  useScopedHotkeys(
    (event) => {
      const keys = typeof keysOrRead === "function" ? keysOrRead() : keysOrRead;
      const modified = event.metaKey || event.ctrlKey;
      const action =
        event.key === "Enter"
          ? modified
            ? keys.onOpenFull
            : keys.onExpand
          : modified
            ? undefined
            : event.key === "Escape"
              ? keys.onClose
              : event.key === "j" || event.key === "J"
                ? keys.onNext
                : event.key === "k" || event.key === "K"
                  ? keys.onPrev
                  : event.key === "m" || event.key === "M"
                    ? keys.onMinimize
                    : undefined;
      if (!action) return false;
      action();
      return true;
    },
    {
      enabled,
      ownerRef: surface,
      allowModifiers: true,
      ignoreInteractive: (event) =>
        event.key === "Enter" && !event.metaKey && !event.ctrlKey,
    },
  );
}

export const PEEK_DESKTOP_QUERY = "(min-width: 768px)";

/**
 * Moves focus into the dialog on open (when desktop-visible) and hands focus
 * back to whatever held it when the surface closes, unless the member has
 * already moved focus elsewhere.
 */
function useDialogFocus(
  surface: RefObject<HTMLElement | null>,
  visible: boolean,
) {
  useEffect(() => {
    if (!visible) return;
    const opener =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const element = surface.current;
    if (element && !element.contains(document.activeElement)) {
      element.focus({ preventScroll: true });
    }
    return () => {
      const active = document.activeElement;
      const stranded =
        active === null ||
        active === document.body ||
        (element !== null && element.contains(active));
      if (stranded && opener?.isConnected)
        opener.focus({ preventScroll: true });
    };
  }, [surface, visible]);
}

/**
 * Level 1 of the detail continuum: a floating card over the list's
 * top-right edge. Modeless — the list stays live under it, so a click on
 * another row or J/K re-targets the peek without closing it. Enter expands
 * to the Nested Sheet, ⌘Enter opens the full dossier, Esc closes.
 */
export function PeekPopover({
  label,
  leading,
  title,
  subtitle,
  onClose,
  onPrev,
  onNext,
  onExpand,
  expandLabel = "Expand sheet",
  onOpenFull,
  style,
  resizeHandle,
  children,
}: {
  /** Accessible name of the card ("Product peek"). */
  label: string;
  /** The record's mark: a thumbnail or monogram tile. */
  leading?: ReactNode;
  title: ReactNode;
  /** The record's key and qualifier line, in mono. */
  subtitle?: ReactNode;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  onExpand: () => void;
  /** What Enter opens ("Expand sheet", "Open day"). */
  expandLabel?: ReactNode;
  /** Absent when the record has no dossier route. */
  onOpenFull?: () => void;
  /** Places the card beside its opener instead of the list's top-right edge. */
  style?: CSSProperties;
  resizeHandle?: ReactNode;
  children?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const isDesktop = useMediaQuery(PEEK_DESKTOP_QUERY, false);
  const drill = usePanelDrillState();
  const activeDrill = drill.current;
  useContinuumKeys(ref, isDesktop, {
    onPrev: activeDrill ? undefined : onPrev,
    onNext: activeDrill ? undefined : onNext,
    onClose: activeDrill ? drill.pop : onClose,
    onExpand: activeDrill ? undefined : onExpand,
    onOpenFull,
  });
  useDialogFocus(ref, isDesktop);
  return (
    <PanelDrillContext value={drill}>
      {/* A non-modal <dialog open>: the list under it stays live. */}
      <dialog
        open
        ref={ref}
        tabIndex={-1}
        aria-label={label}
        data-peek-popover=""
        style={style}
        className="fixed start-auto end-4 top-27 z-40 m-0 flex max-h-[calc(100dvh-8rem)] w-95 max-w-[calc(100vw-2rem)] origin-top-right flex-col gap-2 overflow-hidden rounded-sheet border border-hairline-strong bg-card p-3 text-sm text-foreground shadow-overlay transition-[opacity,transform,translate,scale] transition-discrete duration-(--brand-motion-standard) ease-cozy outline-none motion-reduce:transition-opacity max-md:hidden starting:translate-y-1.5 starting:scale-[0.985] starting:opacity-0 motion-reduce:starting:translate-y-0 motion-reduce:starting:scale-100"
      >
        {resizeHandle}
        {activeDrill ? (
          <>
            <div className="-mx-3 -mt-3">
              <PanelCrumbs
                crumbs={buildPanelDrillCrumbs(title, drill)}
                trailing={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="Close peek"
                    onClick={onClose}
                  >
                    <CloseIcon />
                  </Button>
                }
              />
            </div>
            <div className="-mx-3 -mb-3 min-h-0 flex-1 overflow-y-auto overscroll-contain">
              {activeDrill.content}
            </div>
          </>
        ) : (
          <>
            <header className="flex min-w-0 items-center gap-2">
              {leading ? <div className="shrink-0">{leading}</div> : null}
              <div className="min-w-0 flex-1">
                <h2
                  title={typeof title === "string" ? title : undefined}
                  className="truncate text-sm leading-5 font-semibold text-foreground-strong"
                >
                  {title}
                </h2>
                {subtitle ? (
                  <div
                    title={typeof subtitle === "string" ? subtitle : undefined}
                    className="flex min-w-0 items-center gap-1 truncate font-mono text-2xs text-muted-foreground"
                  >
                    {subtitle}
                  </div>
                ) : null}
              </div>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Close peek"
                aria-keyshortcuts="Escape"
                onClick={onClose}
              >
                <CloseIcon />
              </Button>
            </header>
            <div className="min-h-0 overflow-y-auto overscroll-contain">
              {children}
            </div>
            <footer className="flex shrink-0 items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                className="flex-1"
                aria-keyshortcuts="Enter"
                onClick={onExpand}
              >
                {expandLabel} <Kbd>↵</Kbd>
              </Button>
              {onOpenFull ? (
                <Button
                  size="sm"
                  className="flex-1"
                  aria-keyshortcuts="Meta+Enter Control+Enter"
                  onClick={onOpenFull}
                >
                  Open record{" "}
                  <Kbd className="bg-primary-foreground/20 text-primary-foreground">
                    ⌘↵
                  </Kbd>
                </Button>
              ) : null}
            </footer>
            <p
              aria-hidden
              className="flex items-center gap-3 text-2xs text-muted-foreground"
            >
              <span className="inline-flex items-center gap-1">
                <Kbd>J</Kbd>
                <Kbd>K</Kbd>
                step
              </span>
              <span className="inline-flex items-center gap-1">
                <Kbd>Esc</Kbd>
                close
              </span>
            </p>
          </>
        )}
      </dialog>
    </PanelDrillContext>
  );
}
