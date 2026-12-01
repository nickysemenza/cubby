import {
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";

import { Kbd } from "~/ui/primitives/kbd";

import { SectionIndexRegistryContext } from "./detail-section-state";
import {
  type IndexedSection,
  SectionBands,
  useIndexedSections,
} from "./indexed-sections";

const FINE_DESKTOP =
  "(min-width: 48rem) and (hover: hover) and (pointer: fine)";

const ROWS =
  '[data-slot="table-row"]:not(thead *), [data-slot="record-row"], [data-row-cursor-target]';

/** Bands whose rows J/K walk; a ghost's hidden content has none to walk. */
const BANDS = "[data-detail-section]";

const isHosted = () =>
  typeof document !== "undefined" &&
  document.documentElement.hasAttribute("data-hosted-workspace");

const isEditableTarget = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    target.closest(
      "input, textarea, select, [contenteditable=''], [contenteditable=true], [role=combobox], [role=listbox], [role=menu], [role=dialog], [role=alertdialog]",
    ) !== null);

/** A fine-pointer desktop outside a hosted native workspace: the page has keys. */
function useFineDesktop() {
  const [fine, setFine] = useState(false);
  useEffect(() => {
    const media = window.matchMedia?.(FINE_DESKTOP);
    const update = () => setFine((media?.matches ?? true) && !isHosted());
    media?.addEventListener("change", update);
    update();
    return () => media?.removeEventListener("change", update);
  }, []);
  return fine;
}

/**
 * Moves focus to the record's first editable fact. False when the record has
 * none.
 */
export function focusFirstProperty(from: Element | null) {
  const facts = from
    ?.closest("[data-record-workspace]")
    ?.querySelectorAll<HTMLElement>(
      "[data-record-facts] :is([data-cell-edit-trigger], [data-row-editor] > button)",
    );
  const first = [...(facts ?? [])].find((trigger) => trigger.checkVisibility());
  if (!first) return false;
  first.scrollIntoView({ block: "nearest" });
  first.focus();
  return document.activeElement === first;
}

interface Cursor {
  section: string;
  label: string;
  index: number;
  total: number;
}

/**
 * The record page's keys: J/K move a row cursor through the bands' rows in
 * reading order, Enter opens the row, E moves focus to the first fact, 1-9
 * reach the Needs you items and [ ] step to the neighbouring record. A key
 * that belongs to a field, a menu or a dialog is left alone.
 */
function useRecordKeys(
  workspace: RefObject<HTMLElement | null>,
  enabled: boolean,
) {
  const [cursor, setCursor] = useState<Cursor | null>(null);
  const row = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const root = workspace.current;
    if (!enabled || !root) return;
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
        label: (next.querySelector("a")?.textContent ?? next.textContent ?? "")
          .trim()
          .slice(0, 80),
        index: peers.indexOf(next) + 1,
        total: peers.length,
      });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isEditableTarget(event.target) ||
        // A modal on top owns its keys; a docked, non-modal panel does not.
        document.querySelector('[aria-modal="true"], [role=alertdialog]')
      )
        return;
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      const handled = (() => {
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
          const target =
            row.current.querySelector<HTMLElement>("a[href], button") ??
            row.current;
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
        if (key === "e") return focusFirstProperty(root);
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
      })();
      if (handled) event.preventDefault();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      row.current?.removeAttribute("data-row-cursor");
      row.current = null;
    };
  }, [workspace, enabled]);
  return cursor;
}

const Key = ({ children }: { children: ReactNode }) => (
  <Kbd className="h-auto min-w-0 bg-transparent px-0 font-mono font-semibold text-foreground">
    {children}
  </Kbd>
);

/** The page's key legend, led by where the row cursor is. */
function HintLine({
  cursor,
  current,
  needs,
  stepper,
}: {
  cursor: Cursor | null;
  current: string | undefined;
  needs: boolean;
  stepper: boolean;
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
        <span>
          <Key>E</Key> edit
        </span>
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
function useKeyTargets(workspace: RefObject<HTMLElement | null>) {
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
function useTitleGone(title: RefObject<HTMLElement | null>, enabled: boolean) {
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

/** Stack order on a narrow pane: the strip, figures, Needs you, then bands. */
const ORDER = { strip: 0, figures: 2, needs: 4, bands: 10 } as const;

/**
 * A record as one dossier you scroll. The identity row leads. Below it the
 * bands run in reading order on one shared gutter edge: the figures, Needs
 * you, the fact bands, then every other band in declared order; small
 * adjacent bands pair and empty ones are ghost cells. The machinery column
 * (state, inputs, quality, provenance, activity) is pinned beside the bands
 * and scrolls on its own. Every width is the record pane's: under 47.5rem the
 * bands stack, gutters become inline headings, a one-line status strip leads
 * and the machinery column follows the facts. That is also how the inspector
 * and a phone read it. Once the title scrolls away a 28px line names the
 * record and the band in view.
 */
export function RecordWorkspace({
  title,
  compact,
  figures,
  needs,
  facts,
  sections,
  machinery,
  strip,
  keys = false,
  footer,
}: {
  /** The identity row: breadcrumb, cover, title, badges and commands. */
  title?: ReactNode;
  /** The record's cover, title and state on the sticky line. */
  compact?: ReactNode;
  /** The record's key figures. */
  figures?: ReactNode;
  /** What waits on the member; absent when nothing does. */
  needs?: ReactNode;
  /** The record's fact bands, in declared order. */
  facts: IndexedSection[];
  /** Every other band, in reading order. */
  sections: IndexedSection[];
  /** The machinery column. */
  machinery?: ReactNode;
  /** The narrow pane's one-line machinery status. */
  strip?: ReactNode;
  /** The record owns the page: it takes the page's keys and sticky line. */
  keys?: boolean;
  /** Rendered after the last band. */
  footer?: ReactNode;
}) {
  const [hosted] = useState(isHosted);
  const fine = useFineDesktop();
  const { workspaceRef, bodyRef, sectionStates, registerSection, activeId } =
    useIndexedSections();
  const cursor = useRecordKeys(workspaceRef, keys && fine);
  const targets = useKeyTargets(workspaceRef);
  const titleRef = useRef<HTMLDivElement>(null);
  const titleGone = useTitleGone(titleRef, keys && !hosted);
  const bands = [...facts, ...sections];
  const current = bands.find((section) => section.id === activeId)?.title;
  return (
    <div
      ref={workspaceRef}
      data-record-workspace
      className="record-workspace @container/record"
    >
      <SectionIndexRegistryContext.Provider value={registerSection}>
        {keys && !hosted ? (
          <div className="record-sticky" data-stuck={titleGone || undefined}>
            <div
              aria-hidden={!titleGone}
              // Out of the tab order until it shows.
              inert={!titleGone}
              className="record-sticky-line"
            >
              {compact != null ? (
                <span className="record-sticky-identity">{compact}</span>
              ) : null}
              {current ? (
                <span className="record-sticky-current">{current}</span>
              ) : null}
            </div>
          </div>
        ) : null}
        {title != null ? (
          <div ref={titleRef} className="record-title">
            {title}
          </div>
        ) : null}
        <div
          ref={bodyRef}
          className="record-sheet"
          data-machinery={machinery != null || undefined}
        >
          {strip != null ? (
            <div className="record-strip" style={{ order: ORDER.strip }}>
              {strip}
            </div>
          ) : null}
          <div className="record-bands">
            {figures != null ? (
              <div className="record-figures" style={{ order: ORDER.figures }}>
                {figures}
              </div>
            ) : null}
            {needs != null ? (
              <div className="record-needs-slot" style={{ order: ORDER.needs }}>
                {needs}
              </div>
            ) : null}
            <SectionBands
              sections={bands}
              states={sectionStates}
              order={(index) => ORDER.bands + index * 2}
            />
            {footer != null ? (
              <div className="record-footer" style={{ order: 9999 }}>
                {footer}
              </div>
            ) : null}
          </div>
          {machinery != null ? (
            <aside
              aria-label="Machinery"
              data-record-machinery
              className="record-machinery"
              // On a narrow pane the machinery follows the last fact band.
              style={{ order: ORDER.bands + facts.length * 2 - 1 }}
            >
              {machinery}
            </aside>
          ) : null}
        </div>
        {keys ? (
          <HintLine
            cursor={cursor}
            current={current}
            needs={targets.needs}
            stepper={targets.stepper}
          />
        ) : null}
      </SectionIndexRegistryContext.Provider>
    </div>
  );
}
