import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { type ReactNode, type RefObject, useEffect, useRef } from "react";

import { Button } from "~/ui/primitives/button";
import { Kbd } from "~/ui/primitives/kbd";

/** Keys inside a field, a menu or a listbox belong to that control. */
const isEditableTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    target.closest(
      "input, textarea, select, [contenteditable=''], [contenteditable=true], [role=combobox], [role=listbox], [role=menu]",
    ) !== null);

interface ContinuumKeys {
  onPrev?: () => void;
  onNext?: () => void;
  onClose?: () => void;
  /** Enter: step one level deeper (Peek → Nested Sheet). */
  onExpand?: () => void;
  /** ⌘/Ctrl+Enter: the full dossier route. */
  onOpenFull?: () => void;
}

/**
 * The detail continuum's keyboard: J/K step the inspected row without
 * closing, Esc steps back, Enter expands, ⌘Enter opens the dossier. Every
 * 100+/day key acts at once (no transition). A dialog opened on top of the
 * surface owns its own keys; the surface's own sheet does not count.
 */
export function useContinuumKeys(
  surface: RefObject<HTMLElement | null>,
  enabled: boolean,
  keys: ContinuumKeys,
) {
  const latest = useRef(keys);
  latest.current = keys;
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      const dialog =
        event.target instanceof Element
          ? event.target.closest("[role=dialog], [role=alertdialog]")
          : null;
      if (dialog && surface.current && !dialog.contains(surface.current))
        return;
      const { onPrev, onNext, onClose, onExpand, onOpenFull } = latest.current;
      const modified = event.metaKey || event.ctrlKey;
      const action =
        event.key === "Enter"
          ? modified
            ? onOpenFull
            : event.target instanceof Element &&
                event.target.closest("button, a, [role=button]")
              ? undefined
              : onExpand
          : modified
            ? undefined
            : event.key === "Escape"
              ? onClose
              : event.key === "j" || event.key === "J"
                ? onNext
                : event.key === "k" || event.key === "K"
                  ? onPrev
                  : undefined;
      if (!action) return;
      event.preventDefault();
      action();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [enabled, surface]);
}

/**
 * Level 1 of the detail continuum: a 380px floating card over the list's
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
  onOpenFull,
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
  /** Absent when the record has no dossier route. */
  onOpenFull?: () => void;
  children?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useContinuumKeys(ref, true, {
    onPrev,
    onNext,
    onClose,
    onExpand,
    onOpenFull,
  });
  return (
    // A non-modal <dialog open>: the list under it stays live.
    <dialog
      open
      ref={ref}
      aria-label={label}
      data-peek-popover=""
      className="shadow-overlay fixed top-27 right-7 left-auto z-40 m-0 flex max-h-[calc(100dvh-8rem)] w-95 max-w-[calc(100vw-2rem)] flex-col gap-2.5 overflow-hidden rounded-tray border border-hairline-strong bg-card p-3.5 text-sm text-foreground transition-[opacity,translate,scale] duration-(--brand-motion-standard) ease-cozy max-md:hidden starting:translate-y-1.5 starting:scale-[0.985] starting:opacity-0"
    >
      <header className="flex min-w-0 items-center gap-2.5">
        {leading ? <div className="shrink-0">{leading}</div> : null}
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm leading-5 font-bold text-foreground-strong">
            {title}
          </h2>
          {subtitle ? (
            <div className="flex min-w-0 items-center gap-1.5 truncate font-mono text-2xs text-muted-foreground">
              {subtitle}
            </div>
          ) : null}
        </div>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Close peek"
          onClick={onClose}
        >
          <XIcon />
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
          onClick={onExpand}
        >
          Expand sheet <Kbd>↵</Kbd>
        </Button>
        {onOpenFull ? (
          <Button size="sm" className="flex-1" onClick={onOpenFull}>
            Full dossier{" "}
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
    </dialog>
  );
}
