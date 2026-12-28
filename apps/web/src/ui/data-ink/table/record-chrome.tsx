import { cn } from "cn";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";

import { useMediaQuery } from "~/lib/hooks/use-media-query";
import {
  OVERFLOW_FADE_X,
  useOverflowFade,
} from "~/lib/hooks/use-overflow-fade";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { formatCount } from "~/lib/number-format";
import { Kbd } from "~/ui/primitives/kbd";

import "./record-workspace.css";

const FINE_DESKTOP =
  "(min-width: 48rem) and (hover: hover) and (pointer: fine)";

const ROWS =
  '[data-slot="table-row"]:not(thead *, tfoot *), [data-slot="record-row"], [data-row-cursor-target]';

/** Bands whose rows J/K walk; a ghost's hidden content has none to walk. */
const BANDS = "[data-detail-section]";

export const isHosted = () =>
  typeof document !== "undefined" &&
  document.documentElement.hasAttribute("data-hosted-workspace");

/** A fine-pointer desktop outside a hosted native workspace: the page has keys. */
export function useFineDesktop() {
  const [hosted] = useState(isHosted);
  return useMediaQuery(FINE_DESKTOP) && !hosted;
}

interface Cursor {
  section: string;
  label: string;
  index: number;
  total: number;
}

/** Enter and the digits belong to a focused link or button, not the page. */
const isActivationKey = (event: KeyboardEvent) =>
  event.key === "Enter" || /^[1-9]$/u.test(event.key);

const isEditableOrInteractive = (element: Element | null): boolean => {
  if (!(element instanceof HTMLElement)) return false;
  if (
    element.isContentEditable ||
    element.matches(
      'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"], [role="combobox"]',
    )
  )
    return true;
  if (
    element.closest(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]',
    )
  )
    return true;
  return (
    element.closest(
      'a[href], button, summary, [role="tab"], [role="menuitem"], [role="button"]',
    ) !== null
  );
};

const isVisibleInHost = (element: HTMLElement, host: HTMLElement): boolean =>
  element.isConnected &&
  host.contains(element) &&
  element.closest("[hidden], [inert]") === null &&
  element.getClientRects().length > 0;

/**
 * The record page's keys: J/K move a row cursor through the bands' rows in
 * reading order, Enter opens the row, E edits the record, 1-9
 * reach the Needs you items and [ ] step to the neighbouring record. A key
 * that belongs to a field, a menu or a dialog is left alone, and a focused
 * link or button keeps its own Enter.
 */
export function useRecordKeys(
  workspace: RefObject<HTMLElement | null>,
  enabled: boolean,
) {
  const [cursor, setCursor] = useState<Cursor | null>(null);
  const row = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!enabled) return;
    return () => {
      row.current?.removeAttribute("data-row-cursor");
      row.current = null;
    };
  }, [enabled]);
  useScopedHotkeys(
    (event) => {
      const root = workspace.current;
      if (!root) return false;
      const rows = () =>
        Array.from(root.querySelectorAll<HTMLElement>(BANDS))
          .flatMap((section) =>
            Array.from(section.querySelectorAll<HTMLElement>(ROWS)),
          )
          .filter((candidate) => candidate.getClientRects().length > 0);
      const place = (next: HTMLElement | null, all: HTMLElement[]) => {
        row.current?.removeAttribute("data-row-cursor");
        row.current = next;
        if (!next) return setCursor(null);
        next.setAttribute("data-row-cursor", "");
        next.scrollIntoView({ block: "nearest" });
        const section = next.closest<HTMLElement>(BANDS);
        const peers = all.filter(
          (candidate) => candidate.closest(BANDS) === section,
        );
        setCursor({
          section: section?.dataset.sectionTitle ?? "",
          label: (
            next.querySelector("a")?.textContent ??
            next.textContent ??
            ""
          )
            .trim()
            .slice(0, 80),
          index: peers.indexOf(next) + 1,
          total: peers.length,
        });
      };
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if (key === "j" || key === "k") {
        const all = rows();
        if (all.length === 0) return false;
        const at = row.current ? all.indexOf(row.current) : -1;
        const top = all.findIndex(
          (candidate) => candidate.getBoundingClientRect().top >= 0,
        );
        const next =
          at === -1
            ? Math.max(top, 0)
            : Math.min(
                Math.max(at + (key === "j" ? 1 : -1), 0),
                all.length - 1,
              );
        place(all[next] ?? null, all);
        return true;
      }
      if (key === "Escape" && row.current) {
        place(null, []);
        return true;
      }
      if (key === "Enter" && row.current) {
        // Recheck focus host, editable/interactive focus, and row visibility.
        const focused =
          event.target instanceof Element
            ? event.target
            : document.activeElement;
        if (isEditableOrInteractive(focused)) return false;
        const focusedWorkspace = focused?.closest("[data-record-workspace]");
        if (focusedWorkspace && focusedWorkspace !== root) return false;
        if (!isVisibleInHost(row.current, root)) {
          place(null, []);
          return false;
        }
        // The row's own visible link, not a button in a cell before it.
        const visibleInRow = (selector: string) =>
          Array.from(row.current!.querySelectorAll<HTMLElement>(selector)).find(
            (candidate) => isVisibleInHost(candidate, root),
          );
        const target =
          visibleInRow("a[href]") ?? visibleInRow("button") ?? row.current;
        target.click();
        return true;
      }
      if (/^[1-9]$/u.test(key)) {
        const item =
          root.querySelectorAll<HTMLElement>("[data-needs-item]")[
            Number(key) - 1
          ];
        if (!item) return false;
        (item.querySelector<HTMLElement>("a, button") ?? item).focus();
        return true;
      }
      if (key === "e") {
        const edit = root.querySelector<HTMLElement>(
          '[data-record-commands] [aria-keyshortcuts="E"]',
        );
        if (!edit) return false;
        edit.click();
        return true;
      }
      if (key === "[" || key === "]") {
        const steps = root.querySelectorAll<HTMLButtonElement>(
          "[data-record-stepper] button",
        );
        const step = key === "[" ? steps[0] : steps[steps.length - 1];
        if (!step || step.disabled) return false;
        step.click();
        return true;
      }
      return false;
    },
    { enabled, ownerRef: workspace, ignoreInteractive: isActivationKey },
  );
  return cursor;
}

const Key = ({ children }: { children: ReactNode }) => (
  <Kbd className="h-auto min-w-0 bg-transparent px-0 font-mono font-semibold text-foreground">
    {children}
  </Kbd>
);

/** The page's key legend, led by where the row cursor is. */
export function HintLine({
  cursor,
  current,
  needs,
  stepper,
  editable = true,
}: {
  cursor: Cursor | null;
  current: string | undefined;
  needs: boolean;
  stepper: boolean;
  editable?: boolean;
}) {
  return (
    <div
      data-record-hints
      className="record-hints text-xs text-muted-foreground"
    >
      <span aria-live="polite" className="min-w-0 flex-1 truncate">
        {cursor ? (
          <>
            {cursor.section} <span aria-hidden>›</span>{" "}
            <span className="text-foreground">{cursor.label}</span>{" "}
            <span className="font-mono tabular-nums">
              row {cursor.index}/{cursor.total}
            </span>
          </>
        ) : (
          current
        )}
      </span>
      <span aria-hidden className="flex shrink-0 items-center gap-3">
        <span>
          <Key>J</Key> <Key>K</Key> row
        </span>
        <span>
          <Key>↵</Key> open row
        </span>
        {editable ? (
          <span>
            <Key>E</Key> edit
          </span>
        ) : null}
        {needs ? (
          <span>
            <Key>1-9</Key> needs you
          </span>
        ) : null}
        {stepper ? (
          <span>
            <Key>[</Key> <Key>]</Key> record
          </span>
        ) : null}
      </span>
    </div>
  );
}

/** The legend names only the keys this record has targets for. */
export function useKeyTargets(workspace: RefObject<HTMLElement | null>) {
  const [targets, setTargets] = useState({ needs: false, stepper: false });
  useEffect(() => {
    const root = workspace.current;
    if (!root || typeof MutationObserver === "undefined") return;
    const read = () => {
      const next = {
        needs: root.querySelector("[data-needs-item]") !== null,
        stepper: root.querySelector("[data-record-stepper]") !== null,
      };
      setTargets((previous) =>
        previous.needs === next.needs && previous.stepper === next.stepper
          ? previous
          : next,
      );
    };
    const observer = new MutationObserver(read);
    observer.observe(root, { childList: true, subtree: true });
    read();
    return () => observer.disconnect();
  }, [workspace]);
  return targets;
}

/** Whether the record's title has scrolled out above the pane. */
export function useTitleGone(
  title: RefObject<HTMLElement | null>,
  enabled: boolean,
) {
  const [gone, setGone] = useState(false);
  useEffect(() => {
    const element = title.current;
    if (!enabled || !element || typeof IntersectionObserver === "undefined")
      return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry)
        setGone(!entry.isIntersecting && entry.boundingClientRect.top < 0);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [title, enabled]);
  return gone;
}

export interface DossierTab {
  id: string;
  label: string;
  count?: number;
  secondary?: boolean;
}

function TabCount({ count }: { count: number | undefined }) {
  if (count === undefined) return null;
  return (
    <span className="record-tab-count" data-zero={count === 0 ? "" : undefined}>
      {formatCount(count)}
    </span>
  );
}

/**
 * Counted tabs over the dossier's bands: Overview (figures, Needs you and the
 * fact bands), one tab per declared band with its live count, Activity, and
 * All — the whole stacked dossier, so ⌘F reaches every band. Switching keeps every
 * band mounted, so counts stay live.
 */
export function DossierTabs({
  tabs,
  active,
  onSelect,
  tabId,
  panelId,
}: {
  tabs: readonly DossierTab[];
  active: string;
  /** `keys` steps along the strip; `press` opens one tab. */
  onSelect: (id: string, how: "press" | "keys") => void;
  /** DOM id for each tab button, paired with the tabpanel's `aria-labelledby`. */
  tabId?: (id: string) => string;
  /** DOM id of the controlled `role="tabpanel"`. */
  panelId?: string;
}) {
  // Left/Right step across the tabs, Home/End jump to the ends; each
  // arrival selects, like any tab strip.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey)
      return;
    const strip = event.currentTarget.closest("[data-dossier-tabs]");
    if (!strip) return;
    const buttons = Array.from(
      strip.querySelectorAll<HTMLButtonElement>("[data-dossier-tab]"),
    );
    const at = buttons.indexOf(event.currentTarget);
    if (at === -1) return;
    const rtl = getComputedStyle(strip).direction === "rtl";
    const forward = rtl ? "ArrowLeft" : "ArrowRight";
    const back = rtl ? "ArrowRight" : "ArrowLeft";
    const next =
      event.key === forward
        ? (at + 1) % buttons.length
        : event.key === back
          ? (at - 1 + buttons.length) % buttons.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? buttons.length - 1
              : null;
    if (next === null) return;
    event.preventDefault();
    const button = buttons[next];
    const id = button?.dataset.dossierTab;
    if (!button || !id) return;
    button.focus();
    onSelect(id, "keys");
  };
  const navRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const selected = navRef.current?.querySelector<HTMLButtonElement>(
      '[role="tab"][aria-selected="true"]',
    );
    if (
      selected &&
      navRef.current &&
      navRef.current.scrollWidth > navRef.current.clientWidth
    ) {
      const host = navRef.current;
      const bounds = host.getBoundingClientRect();
      const rect = selected.getBoundingClientRect();
      if (rect.left < bounds.left) host.scrollLeft += rect.left - bounds.left;
      else if (rect.right > bounds.right)
        host.scrollLeft += rect.right - bounds.right;
    }
  }, [active]);
  useOverflowFade(navRef);
  const tabButton = (tab: DossierTab) => {
    const isSelected = tab.id === active;
    return (
      <button
        key={tab.id}
        id={tabId?.(tab.id)}
        type="button"
        role="tab"
        aria-selected={isSelected}
        aria-controls={panelId}
        tabIndex={isSelected ? 0 : -1}
        data-dossier-tab={tab.id}
        onClick={() => onSelect(tab.id, "press")}
        onKeyDown={onKeyDown}
        className={cn("record-tab", isSelected && "record-tab-active")}
      >
        {tab.label}
        <TabCount count={tab.count} />
      </button>
    );
  };
  return (
    <div
      role="tablist"
      aria-label="Record sections"
      data-dossier-tabs=""
      className="flex min-w-0"
    >
      <div ref={navRef} className={cn("record-tabs", OVERFLOW_FADE_X)}>
        {tabs.map(tabButton)}
      </div>
    </div>
  );
}
