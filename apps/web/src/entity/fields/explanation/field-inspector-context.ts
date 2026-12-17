import type { Entity } from "@cubby/schemas/entity";
import type { ReadableFieldEnvelope } from "@cubby/schemas/field-envelope";
import type { fieldExplanationInput } from "@cubby/schemas/field-explanation";
import { createContext, type ReactNode, useContext, useEffect } from "react";
import type { z } from "zod";

/** One record's field, as the surface that shows it knows it. */
export interface FieldInspectorTarget {
  entity: Entity;
  id: string;
  field: string;
  label: string;
  surface: "list" | "detail" | "summary";
  scope?: z.infer<typeof fieldExplanationInput>["scope"];
  resolution?: ReadableFieldEnvelope | null;
  onSet?: () => void;
  pendingSuggestion?: ReactNode;
  anchorFor?: (key: string) => string | undefined;
  focusCheck?: string;
}

export type OpenFieldInspector = (
  target: FieldInspectorTarget,
  opener: Element,
) => void;

/** A list's own inspector: its cells unmount as rows scroll and lose focus. */
const FieldInspectorContext = createContext<{
  open: OpenFieldInspector;
  target?: FieldInspectorTarget;
} | null>(null);
export const FieldInspectorProvider = FieldInspectorContext.Provider;
export const useFieldInspectorHost = () => useContext(FieldInspectorContext);

let closeCurrent: (() => void) | null = null;

/** The page shows one field inspector: opening another closes the last. */
export function useOnlyFieldInspector(open: boolean, close: () => void) {
  useEffect(() => {
    if (!open) return;
    if (closeCurrent !== close) closeCurrent?.();
    closeCurrent = close;
    return () => {
      if (closeCurrent === close) closeCurrent = null;
    };
  }, [open, close]);
}
