import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { cn } from "cn";
import { type RefObject, useEffect, useRef } from "react";

import { Input } from "~/ui/primitives/input";
import { Kbd } from "~/ui/primitives/kbd";

import { RemoveButton } from "./remove-button";

/** `/` focuses the search when the person is not already typing somewhere. */
function useSlashHotkey(
  input: RefObject<HTMLInputElement | null>,
  enabled: boolean,
) {
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "/" ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.defaultPrevented
      )
        return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.closest("input, textarea, select, [role='combobox']"))
      )
        return;
      const element = input.current;
      if (!element || element.getClientRects().length === 0) return;
      event.preventDefault();
      element.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [input, enabled]);
}

/**
 * The one search input: a magnifier, the query, and Clear once it has text.
 * `hotkey` adds the `/` shortcut and its hint; give it to the page's primary
 * search only, since one `/` can focus one field.
 */
export function SearchField({
  label,
  placeholder = label,
  value,
  onChange,
  onClear = () => onChange(""),
  hotkey = false,
  className,
}: {
  /** The accessible name, and the placeholder unless one is given. */
  label: string;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
  onClear?: () => void;
  hotkey?: boolean;
  className?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  useSlashHotkey(inputRef, hotkey);
  const clear = () => {
    onClear();
    inputRef.current?.focus();
  };
  return (
    <div
      className={cn(
        "relative flex h-(--input-height) min-w-40 items-center max-sm:h-11",
        className,
      )}
    >
      <MagnifyingGlassIcon
        aria-hidden
        className="pointer-events-none absolute start-2 size-3.5 text-muted-foreground"
      />
      <Input
        ref={inputRef}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          // First Escape empties a non-empty query; the next one leaves.
          if (value) {
            event.preventDefault();
            onClear();
            return;
          }
          event.currentTarget.blur();
        }}
        placeholder={placeholder}
        aria-label={label}
        aria-keyshortcuts={hotkey ? "/" : undefined}
        className="ps-7 pe-7"
      />
      {value ? (
        <RemoveButton
          type="button"
          aria-label="Clear search"
          className="absolute end-1.5 text-muted-foreground"
          onClick={clear}
        />
      ) : hotkey ? (
        <Kbd
          aria-hidden
          className="pointer-events-none absolute end-1.5 flex h-4 min-w-4 items-center justify-center rounded-chip border border-border px-1 font-mono text-2xs text-muted-foreground max-sm:hidden"
        >
          /
        </Kbd>
      ) : null}
    </div>
  );
}
