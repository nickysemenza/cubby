import { createContext } from "react";

/**
 * Keep the virtual row with this key mounted for the lifetime of its editor;
 * returns the release. Editors find the key on their row's
 * `data-virtual-key`.
 */
export const CellEditorRetentionContext = createContext<
  (virtualKey: string) => () => void
>(() => () => undefined);
