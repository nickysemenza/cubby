import { ArrowLeftIcon } from "@phosphor-icons/react/dist/csr/ArrowLeft";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";

import { Button } from "~/ui/primitives/button";

export interface PanelDrillEntry {
  key: string;
  /** Short title shown in the drilled view's header bar. */
  title: ReactNode;
  /** Label on the back button; defaults to "Back". */
  backLabel?: string;
  content: ReactNode;
}

export interface PanelDrillController {
  readonly stack: readonly PanelDrillEntry[];
  readonly current: PanelDrillEntry | null;
  push: (entry: PanelDrillEntry) => void;
  pop: () => void;
  clear: () => void;
}

const PanelDrillContext = createContext<PanelDrillController | null>(null);

export function usePanelDrill(): PanelDrillController | null {
  return useContext(PanelDrillContext);
}

/** Local drill-down stack owned by a SidePanel or PeekPopover. */
export function usePanelDrillState(): PanelDrillController {
  const [stack, setStack] = useState<PanelDrillEntry[]>([]);
  const push = useCallback((entry: PanelDrillEntry) => {
    setStack((previous) => {
      const top = previous.at(-1);
      if (top?.key === entry.key) {
        return [...previous.slice(0, -1), entry];
      }
      return [...previous, entry];
    });
  }, []);
  const pop = useCallback(() => {
    setStack((previous) => previous.slice(0, -1));
  }, []);
  const clear = useCallback(() => {
    setStack([]);
  }, []);
  return useMemo(
    () => ({
      stack,
      current: stack.at(-1) ?? null,
      push,
      pop,
      clear,
    }),
    [stack, push, pop, clear],
  );
}

export function PanelDrillProvider({
  controller,
  children,
}: {
  controller: PanelDrillController;
  children: ReactNode;
}) {
  return (
    <PanelDrillContext.Provider value={controller}>
      {children}
    </PanelDrillContext.Provider>
  );
}

/** Compact tinted back bar for in-place drill-down inside a panel or peek card. */
export function PanelBackBar({
  label,
  onBack,
  trailing,
}: {
  label: string;
  onBack: () => void;
  trailing?: ReactNode;
}) {
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/45 px-3 py-1.5">
      <Button
        type="button"
        variant="ghost"
        size="xs"
        mobileSize="compact"
        className="-ms-1.5 max-w-full min-w-0 text-xs text-muted-foreground hover:text-foreground"
        onClick={onBack}
      >
        <ArrowLeftIcon className="size-3.5 shrink-0" />
        <span className="truncate">{label}</span>
      </Button>
      {trailing ? (
        <div className="flex shrink-0 items-center gap-1">{trailing}</div>
      ) : null}
    </div>
  );
}
