import {
  createContext,
  Fragment,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";

import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { Button } from "~/ui/primitives/button";

/** One level pushed above an inspector's root: a related record, a Why. */
export interface PanelDrillEntry {
  /** Pushing the key already on top replaces that level in place. */
  key: string;
  /** The level's crumb. */
  title: ReactNode;
  content: ReactNode;
  /** J/K while this level is on top; absent, the keys do nothing here. */
  onPrev?: () => void;
  onNext?: () => void;
}

type PanelDrillLevel = PanelDrillEntry & { levelKey: string };

export interface PanelDrillController {
  readonly stack: readonly PanelDrillLevel[];
  readonly current: PanelDrillEntry | null;
  push: (entry: PanelDrillEntry) => void;
  /** One level back. */
  pop: () => void;
  /** Back to the level `depth` levels above the root (0 = the root). */
  popTo: (depth: number) => void;
  clear: () => void;
}

export const PanelDrillContext = createContext<PanelDrillController | null>(
  null,
);

/** The drill stack of the surface around this one, if any. */
export function usePanelDrill(): PanelDrillController | null {
  return useContext(PanelDrillContext);
}

/** The levels a surface stacks above its root. */
export function usePanelDrillState(): PanelDrillController {
  const [stack, setStack] = useState<PanelDrillLevel[]>([]);
  const push = useCallback((entry: PanelDrillEntry) => {
    setStack((previous) => {
      const top = previous.at(-1);
      if (top?.key === entry.key) {
        return [...previous.slice(0, -1), { ...entry, levelKey: top.levelKey }];
      }
      // The same record can appear at multiple levels when drilling a cycle.
      const levelKey = (top?.levelKey ?? "") + JSON.stringify(entry.key);
      return [...previous, { ...entry, levelKey }];
    });
  }, []);
  const pop = useCallback(() => {
    setStack((previous) => previous.slice(0, -1));
  }, []);
  const popTo = useCallback((depth: number) => {
    setStack((previous) =>
      previous.length > depth ? previous.slice(0, depth) : previous,
    );
  }, []);
  const clear = useCallback(() => {
    setStack((previous) => (previous.length === 0 ? previous : []));
  }, []);
  return useMemo(
    () => ({
      stack,
      current: stack.at(-1) ?? null,
      push,
      pop,
      popTo,
      clear,
    }),
    [stack, push, pop, popTo, clear],
  );
}

export function buildPanelDrillCrumbs(
  rootLabel: ReactNode,
  drill: Pick<PanelDrillController, "stack" | "clear" | "popTo">,
): PanelCrumb[] {
  return [
    { key: "\u0000root", label: rootLabel, onSelect: drill.clear },
    ...drill.stack.map((entry, index) => ({
      key: entry.levelKey,
      label: entry.title,
      ...(index < drill.stack.length - 1
        ? { onSelect: () => drill.popTo(index + 1) }
        : {}),
    })),
  ];
}

export interface PanelCrumb {
  key: string;
  label: ReactNode;
  /** Absent on the current level. */
  onSelect?: () => void;
}

/**
 * The path of a drilled panel (`Dec 12 › Seal gaps › Workshop insulation`):
 * every earlier level is a button back to it, the last one is where you are.
 * It appears past the root only; the root's own header names the root.
 */
export function PanelCrumbs({
  crumbs,
  trailing,
}: {
  crumbs: readonly PanelCrumb[];
  trailing?: ReactNode;
}) {
  return (
    <div
      data-panel-crumbs=""
      className="flex min-h-10 shrink-0 items-center gap-2 border-b border-border bg-sheet ps-2 pe-1.5"
    >
      <nav aria-label="Panel path" className="min-w-0 flex-1">
        <ol className="flex min-w-0 items-center gap-0.5 text-xs">
          {crumbs.map((crumb, index) => {
            const last = index === crumbs.length - 1;
            return (
              <Fragment key={crumb.key}>
                {index > 0 ? (
                  <li aria-hidden className="shrink-0 text-muted-foreground">
                    <ChevronRightIcon className="size-3" />
                  </li>
                ) : null}
                <li
                  className={
                    last
                      ? "min-w-0 flex-1 truncate px-1 font-medium text-foreground-strong"
                      : "max-w-[40%] min-w-0 shrink"
                  }
                  aria-current={last ? "location" : undefined}
                >
                  {last || !crumb.onSelect ? (
                    <span className="block truncate">{crumb.label}</span>
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      mobileSize="compact"
                      className="max-w-full min-w-0 px-1 text-xs font-normal text-muted-foreground hover:text-foreground"
                      onClick={crumb.onSelect}
                    >
                      <span className="truncate">{crumb.label}</span>
                    </Button>
                  )}
                </li>
              </Fragment>
            );
          })}
        </ol>
      </nav>
      {trailing ? (
        <div className="flex shrink-0 items-center gap-0.5">{trailing}</div>
      ) : null}
    </div>
  );
}
