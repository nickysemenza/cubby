import { cn } from "cn";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";

import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";
import { formatCount } from "~/lib/number-format";
import { Kbd } from "~/ui/primitives/kbd";
import {
  SunroomSheet,
  Tray,
  TrayHeader,
  TrayTitle,
} from "~/ui/surfaces/sunroom";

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

/** Enter and the digits belong to a focused link or button, not the page. */
const isActivationKey = (event: KeyboardEvent) =>
  event.key === "Enter" || /^[1-9]$/u.test(event.key);

/**
 * The record page's keys: J/K move a row cursor through the bands' rows in
 * reading order, Enter opens the row, E moves focus to the first fact, 1-9
 * reach the Needs you items and [ ] step to the neighbouring record. A key
 * that belongs to a field, a menu or a dialog is left alone, and a focused
 * link or button keeps its own Enter.
 */
function useRecordKeys(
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

const OVERVIEW = "overview";
const ACTIVITY = "activity";
const ALL = "all";

/**
 * The dossier's tab from the URL fragment: a band's own id opens its tab, a
 * fact band or an unknown anchor opens All so the target is drawn.
 */
function tabForHash(
  hash: string,
  overviewBands: readonly IndexedSection[],
  tabbed: readonly IndexedSection[],
): string | null {
  const id = hash.replace(/^#/u, "");
  if (!id) return null;
  if (id === ACTIVITY) return ACTIVITY;
  const tabMatch = tabbed.find(
    (section) => section.id === id || section.anchor === id,
  );
  if (tabMatch) return tabMatch.id;
  if (
    overviewBands.some((section) => section.id === id || section.anchor === id)
  )
    return OVERVIEW;
  return ALL;
}

/**
 * Counted tabs over the dossier's bands: Overview (figures, Needs you and the
 * fact bands), one tab per declared band with its live count, Activity, and
 * All — the whole stacked dossier, so ⌘F reaches every band. Switching is
 * instant and keeps every band mounted, so counts stay live.
 */
function DossierTabs({
  tabs,
  active,
  onSelect,
}: {
  tabs: readonly { id: string; label: string; count?: number }[];
  active: string;
  onSelect: (id: string) => void;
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
    onSelect(id);
  };
  return (
    <nav
      aria-label="Record sections"
      data-dossier-tabs=""
      className="record-tabs"
    >
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          aria-pressed={tab.id === active}
          data-dossier-tab={tab.id}
          onClick={() => onSelect(tab.id)}
          onKeyDown={onKeyDown}
          className={cn("record-tab", tab.id === active && "record-tab-active")}
        >
          {tab.label}
          {tab.count !== undefined ? (
            <span className="record-tab-count">{formatCount(tab.count)}</span>
          ) : null}
        </button>
      ))}
    </nav>
  );
}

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
  tabs = false,
  lifecycle,
  activity,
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
  /** Counted tabs over the bands (Overview, each band, Activity, All). */
  tabs?: boolean;
  /** The stateful record's lifecycle stepper, under its identity. */
  lifecycle?: ReactNode;
  /** The record's timeline: its own tab, or the last band untabbed. */
  activity?: ReactNode;
  /** Rendered after the last band. */
  footer?: ReactNode;
}) {
  const [hosted] = useState(isHosted);
  const fine = useFineDesktop();
  const {
    workspaceRef,
    bodyRef,
    sectionStates,
    registerSection,
    activeId,
    focusTarget,
  } = useIndexedSections();
  const cursor = useRecordKeys(workspaceRef, keys && fine);
  const targets = useKeyTargets(workspaceRef);
  const titleRef = useRef<HTMLDivElement>(null);
  const titleGone = useTitleGone(titleRef, keys && !hosted);
  const bands = [...facts, ...sections];
  const current = bands.find((section) => section.id === activeId)?.title;
  // Untitled and primary domain slot bands stay on Overview; relation and
  // secondary bands get counted tabs.
  const tabbed = sections.filter(
    (section) => !section.bare && !section.overview,
  );
  const overviewBands = [
    ...facts,
    ...sections.filter((section) => section.bare || section.overview),
  ];
  const bandKey = bands
    .map((section) => `${section.id}:${section.anchor ?? ""}`)
    .join(",");
  const [tab, setTab] = useState(OVERVIEW);
  useEffect(() => {
    if (!tabs) return;
    const sync = () => {
      const next = tabForHash(window.location.hash, overviewBands, tabbed);
      if (next) setTab(next);
    };
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
    // oxlint-disable-next-line react/exhaustive-deps -- the band ids, not their content, decide a fragment's tab
  }, [tabs, bandKey]);
  // A fragment that opens a previously hidden tab needs a scroll pass once
  // React removes `hidden` from the target band.
  useEffect(() => {
    if (!tabs) return;
    const id = window.location.hash.replace(/^#/u, "");
    if (!id) return;
    const frame = requestAnimationFrame(() => focusTarget(id));
    return () => cancelAnimationFrame(frame);
  }, [tabs, tab, focusTarget]);
  const tabList = tabs
    ? [
        { id: OVERVIEW, label: "Overview" },
        ...tabbed.map((section) => ({
          id: section.id,
          label: section.title,
          count:
            section.count ??
            sectionStates.get(section.id)?.count ??
            section.knownCount,
        })),
        ...(activity != null ? [{ id: ACTIVITY, label: "Activity" }] : []),
        { id: ALL, label: "All" },
      ]
    : [];
  const factIds = new Set(facts.map((section) => section.id));
  const shown = (id: string) =>
    !tabs ||
    tab === ALL ||
    (tab === OVERVIEW
      ? factIds.has(id) || !tabbed.some((section) => section.id === id)
      : tab === id);
  const overviewShown = !tabs || tab === OVERVIEW || tab === ALL;
  const activityShown = !tabs || tab === ACTIVITY || tab === ALL;
  // The full dossier's rail leads with what needs to happen; the inspector
  // keeps Needs you at the top of its single column.
  const railNeeds = tabs && needs != null && machinery != null;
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
        {lifecycle != null ? (
          <div className="record-lifecycle">{lifecycle}</div>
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
            {tabs ? (
              <div className="record-tabs-slot" style={{ order: 1 }}>
                <DossierTabs tabs={tabList} active={tab} onSelect={setTab} />
              </div>
            ) : null}
            {figures != null && overviewShown ? (
              <div className="record-figures" style={{ order: ORDER.figures }}>
                {figures}
              </div>
            ) : null}
            {needs != null && !railNeeds && overviewShown ? (
              <div className="record-needs-slot" style={{ order: ORDER.needs }}>
                {needs}
              </div>
            ) : null}
            <SectionBands
              sections={bands}
              states={sectionStates}
              order={(index) => ORDER.bands + index * 2}
              shown={tabs ? shown : undefined}
            />
            {activity != null ? (
              <section
                id={ACTIVITY}
                tabIndex={-1}
                aria-label="Activity"
                data-detail-section
                data-section-title="Activity"
                hidden={!activityShown}
                className="record-band"
                style={{ order: 9000 }}
              >
                <header className="record-band-gutter">
                  <h2 className="record-band-title">Activity</h2>
                </header>
                <div className="record-band-body">{activity}</div>
              </section>
            ) : null}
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
              {/* The validation & action rail leads with what needs to happen. */}
              {railNeeds ? (
                <Tray className="record-rail-needs">
                  <TrayHeader>
                    <TrayTitle>
                      <span aria-hidden="true" className="text-link">
                        ✦
                      </span>
                      What needs to happen
                    </TrayTitle>
                  </TrayHeader>
                  <SunroomSheet>{needs}</SunroomSheet>
                </Tray>
              ) : null}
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
