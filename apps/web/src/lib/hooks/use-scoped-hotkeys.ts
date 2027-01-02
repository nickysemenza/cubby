import { type RefObject, useEffect, useRef } from "react";

/** Keys typed here belong to the control: a field, a menu or a listbox. */
const EDITABLE =
  "input, textarea, select, [contenteditable=''], [contenteditable=true], [role=combobox], [role=listbox], [role=menu]";

/** Controls whose own Enter, Space or digit activation must win. */
const INTERACTIVE = "a, button, [role=button], [role=tab], summary";

/** A surface that holds the page's keyboard while it is open. */
const MODAL = '[aria-modal="true"], [role=alertdialog]';

/** A native open <dialog> (the peek popover) counts, though it carries no role attribute. */
const DIALOG = "[role=dialog], [role=alertdialog], dialog[open]";

const isEditableTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || target.closest(EDITABLE) !== null);

const isInteractiveTarget = (target: EventTarget | null) =>
  target instanceof Element && target.closest(INTERACTIVE) !== null;

interface ScopedHotkeyOptions {
  /** Off: the listener is not bound. Defaults to on. */
  enabled?: boolean;
  /**
   * The region the keys belong to. A dialog or modal that contains it does
   * not block them; any other open dialog or modal does.
   */
  ownerRef?: RefObject<HTMLElement | null>;
  /**
   * Fire only while focus is inside this region. Use it for single keys
   * that change data, so a stray keypress elsewhere on the page never does.
   * Also counts as the owner when `ownerRef` is absent.
   */
  scopeRef?: RefObject<HTMLElement | null>;
  /**
   * Leave a focused link, button, tab or summary alone, so its own Enter,
   * Space or digit activation wins. A predicate limits that to some keys.
   */
  ignoreInteractive?: boolean | ((event: KeyboardEvent) => boolean);
  /** Pass ⌘ and Ctrl through to the handler. */
  allowModifiers?: boolean;
  /** Pass Alt/Option through to the handler. Defaults to false. */
  allowAlt?: boolean;
  /**
   * Listen during capture so keys a host dialog stops in bubble phase (such as
   * arrow keys inside Base UI DialogPopup) still reach the listener.
   */
  capture?: boolean;
}

/**
 * Whether a document keydown is the page's to take, under one shared guard:
 * never a handled event, a held modifier, a field, a menu, or a dialog or
 * modal the owner is not inside.
 */
function hotkeyApplies(
  event: KeyboardEvent,
  options: Omit<ScopedHotkeyOptions, "enabled"> = {},
) {
  if (event.defaultPrevented) return false;
  if (!options.allowAlt && event.altKey) return false;
  if (!options.allowModifiers && (event.metaKey || event.ctrlKey)) return false;
  const { target } = event;
  if (isEditableTarget(target)) return false;
  const ignoreInteractive =
    typeof options.ignoreInteractive === "function"
      ? options.ignoreInteractive(event)
      : (options.ignoreInteractive ?? false);
  if (ignoreInteractive && isInteractiveTarget(target)) return false;
  const scope = options.scopeRef?.current ?? null;
  if (options.scopeRef && !(target instanceof Node && scope?.contains(target)))
    return false;
  const owner = options.ownerRef?.current ?? scope;
  const owns = (surface: Element) => owner !== null && surface.contains(owner);
  const dialog = target instanceof Element ? target.closest(DIALOG) : null;
  if (dialog && !owns(dialog)) return false;
  for (const modal of document.querySelectorAll(MODAL))
    if (!owns(modal)) return false;
  return true;
}

/**
 * One document keydown listener for a page's single-key shortcuts. The
 * handler is read through a ref, so the listener binds once per `enabled`
 * change and still sees the latest render. Return `true` from the handler
 * when it took the key; the event's default is then prevented.
 */
export function useScopedHotkeys(
  handler: (event: KeyboardEvent) => boolean | void,
  options: ScopedHotkeyOptions = {},
) {
  const latest = useRef({ handler, options });
  latest.current = { handler, options };
  const enabled = options.enabled ?? true;
  const capture = options.capture ?? false;
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const current = latest.current;
      if (!hotkeyApplies(event, current.options)) return;
      if (current.handler(event) === true) event.preventDefault();
    };
    document.addEventListener("keydown", onKeyDown, capture);
    return () => document.removeEventListener("keydown", onKeyDown, capture);
  }, [enabled, capture]);
}
