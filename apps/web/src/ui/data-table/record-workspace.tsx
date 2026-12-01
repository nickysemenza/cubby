import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { formatCount } from "~/lib/number-format";
import { Section } from "~/ui/layout/section";
import { Kbd } from "~/ui/primitives/kbd";

import {
  ContinuousDetailContext,
  SectionIndexRegistryContext,
} from "./detail-section-state";
import {
  type IndexedSection,
  type IndexedSectionGroup,
  type RecordSectionControls,
  RecordSectionControlsContext,
  SectionJumpMenu,
  SectionRows,
  SectionStack,
  useIndexedSections,
  useSectionOpenState,
} from "./indexed-sections";

const FINE_DESKTOP =
  "(min-width: 48rem) and (hover: hover) and (pointer: fine)";

const ROWS =
  '[data-slot="table-row"]:not(thead *), [data-slot="record-row"], [data-row-cursor-target]';

/** Sections whose rows J/K walk: open bands and opened rows. */
const OPEN_SECTIONS = "[data-detail-section]:not([data-folded]):not([hidden])";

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
 * Moves focus to the record's first editable property, opening the rail's
 * folded groups on the way. False when the record has none.
 */
export function focusFirstProperty(from: Element | null) {
  const rail = from
    ?.closest("[data-record-workspace]")
    ?.querySelector<HTMLElement>("[data-record-properties]");
  if (!rail) return false;
  rail.dispatchEvent(new CustomEvent("record-properties-reveal"));
  // A trigger inside a closed fold cannot take focus; skip to a visible one.
  const first = [
    ...rail.querySelectorAll<HTMLElement>(
      "[data-facts-group] :is([data-cell-edit-trigger], [data-row-editor] > button)",
    ),
  ].find((trigger) => trigger.checkVisibility());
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
 * The record page's keys: J/K move a row cursor through the open sections'
 * rows, Enter opens the row, H/L close and open the current section, E moves
 * focus to the first property, 1-9 reach the Needs you items and [ ] step to
 * the neighbouring record. A key that belongs to a field, a menu or a dialog
 * is left alone; Enter on a focused section row is the row's own button.
 */
function useRecordKeys(
  workspace: RefObject<HTMLElement | null>,
  enabled: boolean,
  controls: RecordSectionControls,
  activeId: string | undefined,
) {
  const [cursor, setCursor] = useState<Cursor | null>(null);
  const row = useRef<HTMLElement | null>(null);
  // The section the cursor last sat in: H closes it, and L needs it back.
  const lastSection = useRef<string | undefined>(undefined);
  const latest = useRef({ controls, activeId });
  latest.current = { controls, activeId };
  useEffect(() => {
    const root = workspace.current;
    if (!enabled || !root) return;
    const rows = () =>
      Array.from(root.querySelectorAll<HTMLElement>(OPEN_SECTIONS))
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
      const section = next.closest<HTMLElement>("[data-detail-section]");
      lastSection.current = section?.id;
      const peers = all.filter(
        (candidate) => candidate.closest("[data-detail-section]") === section,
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
    const currentSection = () => {
      const focused =
        document.activeElement instanceof HTMLElement &&
        root.contains(document.activeElement)
          ? document.activeElement.closest<HTMLElement>("[data-detail-section]")
          : null;
      const id =
        focused?.id ??
        row.current?.closest<HTMLElement>("[data-detail-section]")?.id ??
        lastSection.current ??
        latest.current.activeId;
      lastSection.current = id;
      return id && root.querySelector(`#${CSS.escape(id)}`) ? id : undefined;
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
        if (key === "h" || key === "l") {
          const id = currentSection();
          if (!id) return false;
          const open = key === "l";
          if (latest.current.controls.isOpen(id) === open) return true;
          if (!open) place(null, []);
          latest.current.controls.setOpen(id, open);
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
          <Key>H</Key> <Key>L</Key> close · open
        </span>
        <span>
          <Key>↵</Key> open row
        </span>
        <span>
          <Key>E</Key> properties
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

/** One of the page's bands, as the sticky line and "Jump to" name it. */
interface Band {
  id: string;
  title: string;
  count?: number;
  /** Listed only where the Properties rail stacks into the column. */
  stackedOnly?: boolean;
  sections: IndexedSection[];
}

const PROPERTIES_BAND = "properties";

/**
 * A record as one scrolling sheet on the page canvas. The identity row leads;
 * under it the glance strip runs across, then the Needs you bar when something
 * waits. Below, the main card reads the lead section, the standalone sections,
 * the notes, then the Relations, Evidence and Activity bands, beside a sticky
 * Properties rail. Every width is the record pane's: under 62rem of pane the
 * rail stacks after the lead, which is also how the inspector and a phone read
 * it. Once the title scrolls away a 28px line names the record and its bands.
 * A hosted native workspace keeps every section open.
 */
export function RecordWorkspace({
  title,
  compact,
  glance,
  needs,
  lead,
  standalone,
  notes,
  relations,
  relationSections,
  evidence,
  activity,
  properties,
  attention,
  storageKey,
  keys = false,
  footer,
}: {
  /** The identity row: breadcrumb, cover, title, badges and commands. */
  title?: ReactNode;
  /** The record's cover, title and state on the sticky line. */
  compact?: ReactNode;
  /** The record's key figures, across the full width. */
  glance?: ReactNode;
  /** What waits on the member; absent when nothing does. */
  needs?: ReactNode;
  /** The section the record opens on. */
  lead?: IndexedSection;
  /** Sections that start open, between the lead and Relations. */
  standalone: IndexedSection[];
  /** The record's prose, in the main column. */
  notes?: ReactNode;
  /** The Relations band's body. */
  relations?: ReactNode;
  /** Relation sections the band lists as rows above `relations`. */
  relationSections: IndexedSection[];
  /** Supporting sections: one closed line each. */
  evidence: IndexedSection[];
  /** The last band. */
  activity?: IndexedSection;
  /** Every singular fact, grouped: the Properties rail. */
  properties?: ReactNode;
  /** Sections holding something for the member: they start open. */
  attention?: ReadonlySet<string>;
  /** Where the member's open and closed sections are remembered. */
  storageKey?: string;
  /** The record owns the page: it takes the page's keys and sticky line. */
  keys?: boolean;
  /** Rendered after the last band. */
  footer?: ReactNode;
}) {
  const [hosted] = useState(isHosted);
  const rows = [...relationSections, ...evidence];
  const rowIds = new Set(rows.map((section) => section.id));
  const collapsed = new Set(
    [lead, ...standalone, ...rows, activity].flatMap((section) =>
      section?.collapsed ? [section.id] : [],
    ),
  );
  // Rows start closed unless they hold something for the member; the lead,
  // standalone sections, Activity and sections nested inside a section's body
  // start open.
  const defaultOpen = (id: string) =>
    hosted ||
    attention?.has(id) === true ||
    (!rowIds.has(id) && !collapsed.has(id));
  const fine = useFineDesktop();
  // Closed rows mount their bodies, hidden, only on a desktop page: a phone
  // would render every table to report one line each.
  const { controls, reveal } = useSectionOpenState(
    hosted ? null : (storageKey ?? null),
    defaultOpen,
    keys && fine,
  );
  // A link into a closed section or a folded property opens what holds it.
  const revealTarget = useCallback(
    (target: HTMLElement) => {
      const section = target.closest<HTMLElement>("[data-detail-section]");
      if (section) reveal(section.id);
      target
        .closest<HTMLElement>("[data-record-properties]")
        ?.dispatchEvent(new CustomEvent("record-properties-reveal"));
    },
    [reveal],
  );
  const bands: Band[] = [
    ...(lead
      ? [{ id: lead.id, title: lead.title, sections: [lead, ...standalone] }]
      : []),
    ...(properties != null
      ? [
          {
            id: PROPERTIES_BAND,
            title: "Properties",
            stackedOnly: true,
            sections: [],
          },
        ]
      : []),
    ...(relations != null || relationSections.length > 0
      ? [{ id: "relations", title: "Relations", sections: relationSections }]
      : []),
    ...(evidence.length > 0
      ? [{ id: "evidence", title: "Evidence", sections: evidence }]
      : []),
    ...(activity
      ? [{ id: "activity", title: "Activity", sections: [activity] }]
      : []),
  ];
  const groups: IndexedSectionGroup[] = bands.map((band) => ({
    id: band.id,
    title: band.title,
    sections: band.sections,
  }));
  const {
    workspaceRef,
    bodyRef,
    sectionStates,
    registerSection,
    unfolded,
    unfold,
    isFolded,
    isPending,
    activeId,
    selectSection,
    focusTarget,
  } = useIndexedSections(groups, revealTarget);
  const cursor = useRecordKeys(workspaceRef, keys && fine, controls, activeId);
  const targets = useKeyTargets(workspaceRef);
  const titleRef = useRef<HTMLDivElement>(null);
  const titleGone = useTitleGone(titleRef, keys && !hosted);
  const current =
    bands.find(
      (band) =>
        band.id === activeId ||
        band.sections.some((section) => section.id === activeId),
    ) ?? bands[0];
  const currentTitle = [lead, ...standalone, ...rows, activity].find(
    (section) => section?.id === activeId,
  )?.title;
  const shown = (sections: IndexedSection[]) =>
    sections.filter((section) => !isFolded(section) && !isPending(section));
  const counted = (band: Band) =>
    band.id === "relations" || band.id === "evidence"
      ? shown(band.sections).length
      : undefined;
  const rowsBand = (
    id: string,
    heading: string,
    sections: IndexedSection[],
    body?: ReactNode,
  ) => (
    <Section
      id={id}
      tabIndex={-1}
      data-detail-group
      headingAs="h2"
      title={heading}
      count={sections.length > 0 ? formatCount(shown(sections).length) : null}
      className="record-band"
    >
      {sections.length > 0 ? (
        <SectionRows
          sections={sections}
          folded={sections.filter(isFolded)}
          pending={sections.filter(isPending).length}
          unfolded={unfolded}
          onUnfold={unfold}
        />
      ) : null}
      {body}
    </Section>
  );
  const rest =
    standalone.length > 0 ||
    notes != null ||
    bands.some((band) => band.id !== lead?.id && band.id !== PROPERTIES_BAND) ||
    footer != null;
  return (
    <div
      ref={workspaceRef}
      data-record-workspace
      className="record-workspace @container/record"
    >
      <ContinuousDetailContext.Provider value>
        <SectionIndexRegistryContext.Provider value={registerSection}>
          <RecordSectionControlsContext.Provider value={controls}>
            {keys && !hosted ? (
              <div
                className="record-sticky"
                data-stuck={titleGone || undefined}
              >
                <nav
                  aria-label="Record sections"
                  // Out of the tab order until it shows.
                  inert={!titleGone}
                  className="record-sticky-line"
                >
                  {compact != null ? (
                    <span className="record-sticky-identity">{compact}</span>
                  ) : null}
                  {bands.map((band) => (
                    <a
                      key={band.id}
                      href={`#${band.id}`}
                      aria-current={
                        current?.id === band.id ? "location" : undefined
                      }
                      data-stacked-only={band.stackedOnly || undefined}
                      className="record-anchor"
                      onClick={(event) => {
                        event.preventDefault();
                        selectSection(band.id);
                      }}
                    >
                      {band.title}
                      {counted(band) ? (
                        <span className="font-mono text-xs font-normal tabular-nums">
                          {formatCount(counted(band) ?? 0)}
                        </span>
                      ) : null}
                    </a>
                  ))}
                </nav>
              </div>
            ) : null}
            {title != null ? (
              <div ref={titleRef} className="record-title">
                {title}
              </div>
            ) : null}
            {glance != null ? (
              <div className="record-glance-slot">{glance}</div>
            ) : null}
            {needs != null ? (
              <div className="record-needs-slot">{needs}</div>
            ) : null}
            {hosted || bands.length < 2 ? null : (
              <div className="record-jump">
                <SectionJumpMenu
                  groups={groups.map((group) => ({ ...group, sections: [] }))}
                  sectionStates={sectionStates}
                  activeId={current?.id}
                  onSelect={selectSection}
                  onFocusTarget={focusTarget}
                />
              </div>
            )}
            <div
              ref={bodyRef}
              className="record-columns"
              data-rail={properties != null || undefined}
            >
              {lead ? (
                <div
                  className="record-card record-main record-lead"
                  data-joined={rest || undefined}
                >
                  <div className="record-band">
                    <SectionStack sections={[lead]} unfolded={unfolded} />
                  </div>
                </div>
              ) : null}
              {properties != null ? (
                <aside
                  id={PROPERTIES_BAND}
                  tabIndex={-1}
                  aria-label="Properties"
                  data-detail-group
                  className="record-card record-rail"
                >
                  {properties}
                </aside>
              ) : null}
              {rest ? (
                <div
                  className="record-card record-main record-rest"
                  data-joined={lead ? true : undefined}
                >
                  {standalone.map((section) => (
                    <div key={section.id} className="record-band">
                      <SectionStack sections={[section]} unfolded={unfolded} />
                    </div>
                  ))}
                  {notes != null ? (
                    <div className="record-band">{notes}</div>
                  ) : null}
                  {relations != null || relationSections.length > 0
                    ? rowsBand(
                        "relations",
                        "Relations",
                        relationSections,
                        relations,
                      )
                    : null}
                  {evidence.length > 0
                    ? rowsBand("evidence", "Evidence", evidence)
                    : null}
                  {activity ? (
                    <div
                      id="activity"
                      tabIndex={-1}
                      data-detail-group
                      className="record-band"
                    >
                      <SectionStack sections={[activity]} unfolded={unfolded} />
                    </div>
                  ) : null}
                  {footer}
                </div>
              ) : null}
            </div>
            {keys ? (
              <HintLine
                cursor={cursor}
                current={currentTitle ?? current?.title}
                needs={targets.needs}
                stepper={targets.stepper}
              />
            ) : null}
          </RecordSectionControlsContext.Provider>
        </SectionIndexRegistryContext.Provider>
      </ContinuousDetailContext.Provider>
    </div>
  );
}
