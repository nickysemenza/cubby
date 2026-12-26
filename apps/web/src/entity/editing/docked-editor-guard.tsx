import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";

/**
 * Guard registered by an active docked editor. Returns `true` when the caller's
 * transition may run immediately, or `false` when the editor blocked dismissal
 * (saving in flight) or opened its discard confirmation holding `onDiscard`.
 */
type DockedEditorDiscardGuard = (onDiscard: () => void) => boolean;

export interface DockedEditorHost {
  /** `<entity>:<id>` currently in docked edit mode, or null when reading. */
  readonly editingRecordKey: string | null;
  setEditingRecord: (recordKey: string | null) => void;
  registerGuard: (guard: DockedEditorDiscardGuard) => () => void;
  /** Run `action` immediately if clean, or defer it to the discard confirm dialog. */
  guardAction: (action: () => void) => void;
}

const DockedEditorHostContext = createContext<DockedEditorHost | null>(null);

export function useDockedEditorHost(): DockedEditorHost | null {
  return useContext(DockedEditorHostContext);
}

export function DockedEditorHostProvider({
  value,
  children,
}: {
  value: DockedEditorHost;
  children: ReactNode;
}) {
  return (
    <DockedEditorHostContext value={value}>{children}</DockedEditorHostContext>
  );
}

export function useCreateDockedEditorHost(options?: {
  onEditingStart?: (recordKey: string) => void;
}): {
  host: DockedEditorHost;
  editingRecordKey: string | null;
  clearEditing: () => void;
  guardAction: (action: () => void) => void;
} {
  const [editingRecordKey, setEditingRecordKey] = useState<string | null>(null);
  const guardRef = useRef<DockedEditorDiscardGuard | null>(null);
  const onEditingStartRef = useRef(options?.onEditingStart);
  onEditingStartRef.current = options?.onEditingStart;

  const setEditingRecord = useCallback((recordKey: string | null) => {
    setEditingRecordKey(recordKey);
    if (recordKey !== null) {
      onEditingStartRef.current?.(recordKey);
    }
  }, []);

  const clearEditing = useCallback(() => {
    setEditingRecordKey(null);
  }, []);

  const registerGuard = useCallback((guard: DockedEditorDiscardGuard) => {
    guardRef.current = guard;
    return () => {
      if (guardRef.current === guard) guardRef.current = null;
    };
  }, []);

  const guardAction = useCallback((action: () => void) => {
    const guard = guardRef.current;
    if (!guard || guard(action)) {
      action();
    }
  }, []);

  const host = useMemo<DockedEditorHost>(
    () => ({
      editingRecordKey,
      setEditingRecord,
      registerGuard,
      guardAction,
    }),
    [editingRecordKey, setEditingRecord, registerGuard, guardAction],
  );

  return { host, editingRecordKey, clearEditing, guardAction };
}
