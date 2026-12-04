import { createContext, type ReactNode, useEffect, useRef } from "react";

export const ValueChangeScope = createContext("");

/**
 * A caller supplies the identity and the displayed field value, excluding
 * metadata. Values compare semantically only once a mounted cell's value
 * object changes, so mounting does no serialization.
 */
export type ValueChange = {
  identity: string;
  value: unknown;
};

/** Compare the field's semantic value, never the record or its work/provenance envelope. */
export function semanticChangeValue(
  value: unknown,
): string | number | boolean | null | undefined {
  if (value === null || value === undefined || typeof value !== "object")
    return typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
      ? value
      : value == null
        ? value
        : undefined;
  let nodes = 0;
  const tooLarge = new Error("Value exceeds change-feedback budget");
  try {
    return JSON.stringify(value, (_key, member: unknown) => {
      if (++nodes > 256 || (typeof member === "string" && member.length > 4096))
        throw tooLarge;
      return member;
    });
  } catch (error) {
    // SILENT: Oversized or cyclic presentation values remain readable without
    // feedback; change detection must not add unbounded work to a cell render.
    if (error === tooLarge || error instanceof TypeError) return undefined;
    throw error;
  }
}

/**
 * Remounts establish a quiet baseline; only changes observed while mounted
 * flash. Text is read only when the tracked value changes.
 */
export function ChangedValue({
  change,
  children,
}: {
  change?: ValueChange;
  children: ReactNode;
}) {
  return change ? (
    <TrackedValue {...change}>{children}</TrackedValue>
  ) : (
    children
  );
}

export function TrackedValue({
  identity,
  value,
  children,
}: ValueChange & { children: ReactNode }) {
  const element = useRef<HTMLSpanElement>(null);
  const baseline = useRef<(ValueChange & { text?: string }) | undefined>(
    undefined,
  );
  useEffect(() => {
    const previous = baseline.current;
    if (!previous || previous.identity !== identity) {
      baseline.current = { identity, value };
      return;
    }
    const text = element.current?.textContent ?? "";
    baseline.current = { identity, value, text };
    if (
      Object.is(previous.value, value) ||
      Object.is(
        semanticChangeValue(previous.value),
        semanticChangeValue(value),
      ) ||
      previous.text === text
    )
      return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const animation = element.current?.animate?.(
      [
        { backgroundColor: "var(--brand-info-surface)", offset: 0 },
        { backgroundColor: "var(--brand-info-surface)", offset: 0.75 },
        { backgroundColor: "transparent", offset: 1 },
      ],
      { duration: 2000, easing: "ease-out" },
    );
    if (animation) return () => animation.cancel();
  }, [identity, value]);
  return (
    <span ref={element} className="rounded-sm">
      {children}
    </span>
  );
}
