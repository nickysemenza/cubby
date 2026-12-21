import { cn } from "cn";
import {
  type ReactNode,
  createContext,
  useContext,
  useLayoutEffect,
} from "react";

import { CopyableShortcode } from "~/ui/data-ink/copyable-shortcode";
import { DenseCellContext } from "~/ui/data-ink/stacked-value";
import { FactsDensityProvider } from "~/ui/domain/facts";
import { IconTile } from "~/ui/domain/icon-tile";
import { CloseIcon } from "~/ui/icons/close.gen";
import { Button } from "~/ui/primitives/button";
import { Kbd } from "~/ui/primitives/kbd";
import {
  DisclosureBody,
  DisclosureRoot,
  DisclosureTrigger,
} from "~/ui/surfaces/disclosure";
import {
  type InspectorLevel,
  InspectorStack,
  MinimizeButton,
  PinButton,
  useInspectorLevel,
} from "~/ui/surfaces/floating-inspector";

/**
 * The inspected table's own row stepper: it walks the row model, so it still
 * works when the current row has scrolled out of the virtualized range.
 */
export const TableRowStepContext = createContext<
  ((direction: -1 | 1) => boolean) | null
>(null);

/** J/K for an inspector opened from a table: the table's stepper, else the DOM. */
export function useTableRowStep(): (direction: -1 | 1) => boolean {
  return useContext(TableRowStepContext) ?? stepCurrentTableRow;
}

/**
 * Steps the inspected table's current row (`tr[data-current]`) to its previous
 * or next record row, as a click on that row would. The default J/K for
 * panels opened from an RTable; hosts that own the order pass callbacks.
 */
function stepCurrentTableRow(direction: -1 | 1): boolean {
  const current = document.querySelector<HTMLTableRowElement>(
    "tr.table-record-row[data-current='true']",
  );
  let row = current;
  do {
    const sibling: Element | null | undefined =
      direction === 1 ? row?.nextElementSibling : row?.previousElementSibling;
    row = sibling instanceof HTMLTableRowElement ? sibling : null;
  } while (row && !row.classList.contains("table-record-row"));
  if (!row) return false;
  row.scrollIntoView({ block: "nearest" });
  row.click();
  return true;
}

type SidePanelProps = {
  /** Accessible name of the panel landmark ("Task inspector"). */
  label: string;
  /** The record's mark: an entity icon tile, a cover, a glyph. */
  icon?: ReactNode;
  eyebrow?: ReactNode;
  title: ReactNode;
  /** The record's key, shown in mono and copyable. */
  code?: string;
  /** Header actions before close, e.g. Open ↗. */
  actions?: ReactNode;
  /** The record's own verbs, on a row under its identity. */
  headerRow?: ReactNode;
  onClose?: () => void;
  closeLabel?: string;
  onPrev?: () => void;
  onNext?: () => void;
  className?: string;
  children: ReactNode;
};

/**
 * One chrome for every row detail: a sticky identity header (icon tile,
 * eyebrow, title, mono key, actions and close in the same row), a scrolling
 * body of hairline-divided sections, and a keyboard footer. Hosts float it
 * in a `FloatingInspectorLayout`; anywhere else (a nested sheet) it is its
 * own root, with the same stack and keys. Forms stay in `Overlay`.
 */
export function SidePanel(props: SidePanelProps) {
  const level = useInspectorLevel();
  if (!level)
    return (
      <InspectorStack
        root={<SidePanel {...props} />}
        rootCrumb={props.title}
        onClose={props.onClose}
        floating={false}
        keysEnabled
      />
    );
  return <SidePanelFrame {...props} level={level} />;
}

function SidePanelFrame({
  label,
  icon,
  eyebrow,
  title,
  code,
  actions,
  headerRow,
  onClose,
  closeLabel = "Close panel",
  onPrev,
  onNext,
  className,
  children,
  level,
}: SidePanelProps & { level: InspectorLevel }) {
  const isRoot = level.depth === 1;
  const { setRoot } = level;
  // The root's name, key and J/K belong to the stack's one key handler.
  useLayoutEffect(() => {
    if (!isRoot) return;
    setRoot({ label, code, onPrev, onNext });
  });
  useLayoutEffect(
    () => (isRoot ? () => setRoot(null) : undefined),
    [isRoot, setRoot],
  );
  // Past the root, the crumb path owns close and minimise.
  const minimize = isRoot ? level.minimize : undefined;
  const close = isRoot ? onClose : undefined;
  const stepping = isRoot && (onPrev !== undefined || onNext !== undefined);
  // The floating card is the landmark; a standalone panel is its own.
  const Frame = level.floating ? "div" : "aside";
  return (
    <Frame
      aria-label={level.floating ? undefined : label}
      data-side-panel=""
      className={cn(
        "relative flex h-full min-h-0 w-full max-w-full min-w-0 flex-1 flex-col bg-sheet text-sm text-foreground",
        className,
      )}
    >
      <div className="@container/panel min-h-0 flex-1 scroll-pt-16 overflow-y-auto overscroll-contain">
        <header className="sticky top-0 z-20 border-b border-border bg-sheet px-4 py-2">
          <div className="flex items-start gap-2.5">
            {icon ? <div className="shrink-0">{icon}</div> : null}
            <div className="min-w-0 flex-1">
              {eyebrow ? (
                <div className="flex min-w-0 items-center gap-x-2 text-xs text-muted-foreground">
                  <div className="min-w-0 truncate">{eyebrow}</div>
                  {code ? (
                    <span className="shrink-0">
                      <CopyableShortcode code={code} className="font-mono" />
                    </span>
                  ) : null}
                </div>
              ) : null}
              <h2 className="text-base leading-5 font-semibold tracking-[-0.01em] break-words text-foreground-strong">
                {title}
              </h2>
              {code && !eyebrow ? (
                <p className="mt-0.5 truncate">
                  <CopyableShortcode
                    code={code}
                    className="font-mono text-xs text-muted-foreground"
                  />
                </p>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              {actions}
              {isRoot && level.pin ? <PinButton pin={level.pin} /> : null}
              {minimize ? <MinimizeButton onClick={minimize} /> : null}
              {close ? (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={closeLabel}
                  aria-keyshortcuts="Escape"
                  onClick={close}
                >
                  <CloseIcon />
                </Button>
              ) : null}
            </div>
          </div>
          {headerRow}
        </header>
        <DenseCellContext value={null}>
          <FactsDensityProvider density="compact">
            {children}
          </FactsDensityProvider>
        </DenseCellContext>
      </div>
      {isRoot && (stepping || close || minimize) ? (
        <footer
          aria-hidden
          className="hidden shrink-0 items-center gap-3 border-t border-border bg-sidebar px-4 py-1.5 text-xs text-muted-foreground md:flex"
        >
          {stepping ? (
            <span className="inline-flex items-center gap-1">
              <Kbd>J</Kbd>
              <Kbd>K</Kbd>
              prev/next
            </span>
          ) : null}
          {close ? (
            <span className="inline-flex items-center gap-1">
              <Kbd>Esc</Kbd>
              close
            </span>
          ) : null}
          {minimize ? (
            <span className="inline-flex items-center gap-1">
              <Kbd>M</Kbd>
              minimise
            </span>
          ) : null}
        </footer>
      ) : null}
    </Frame>
  );
}

/** The 28px neutral tile a panel header leads with. */
export function SidePanelIconTile({ children }: { children: ReactNode }) {
  return (
    <IconTile aria-hidden size="sm">
      {children}
    </IconTile>
  );
}

/**
 * A hairline-topped section of a panel body. `open`/`onOpenChange` make it a
 * disclosure. Callers gate the first mount; a rendered body then stays mounted
 * across closes so a visited view (and any draft in it) survives.
 */
export function SidePanelSection({
  id,
  title,
  action,
  open,
  onOpenChange,
  children,
}: {
  id?: string;
  title: ReactNode;
  action?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactNode;
}) {
  const heading =
    "flex min-h-9 items-center gap-2 border-t border-border px-4 py-2 text-sm font-semibold text-foreground-strong";
  if (open === undefined)
    return (
      <section id={id}>
        <h3 className={heading}>
          <span className="min-w-0 flex-1">{title}</span>
          {action}
        </h3>
        {children}
      </section>
    );
  return (
    <div id={id}>
      <DisclosureRoot state={{ open, onOpenChange }}>
        <h3 className={heading}>
          <DisclosureTrigger className="flex-1">{title}</DisclosureTrigger>
          {action}
        </h3>
        <DisclosureBody keepMounted>{children}</DisclosureBody>
      </DisclosureRoot>
    </div>
  );
}
