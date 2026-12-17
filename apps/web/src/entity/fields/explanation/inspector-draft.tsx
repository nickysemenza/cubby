import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useState,
} from "react";

type SetDraft = (id: string, open: boolean) => void;

const InspectorDraftContext = createContext<SetDraft | null>(null);
export const InspectorDraftProvider = InspectorDraftContext.Provider;

const noDrafts: ReadonlySet<string> = new Set();

/** The unsaved forms open inside one inspector. */
export function useInspectorDrafts(): { open: boolean; setDraft: SetDraft } {
  const [drafts, setDrafts] = useState(noDrafts);
  const setDraft = useCallback<SetDraft>(
    (id, open) =>
      setDrafts((previous) => {
        if (previous.has(id) === open) return previous;
        const next = new Set(previous);
        if (open) next.add(id);
        else next.delete(id);
        return next;
      }),
    [],
  );
  return { open: drafts.size > 0, setDraft };
}

/**
 * Declares that this form holds unsaved input. While any is open its
 * inspector stays on the same record. Outside an inspector it does nothing.
 */
export function useInspectorDraft(open: boolean) {
  const id = useId();
  const setDraft = useContext(InspectorDraftContext);
  useEffect(() => {
    if (!open || !setDraft) return;
    setDraft(id, true);
    return () => setDraft(id, false);
  }, [open, setDraft, id]);
}
