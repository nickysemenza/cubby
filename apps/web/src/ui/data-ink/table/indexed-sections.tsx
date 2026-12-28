import { useLocation, useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCount } from "~/lib/number-format";
import { CellBar } from "~/ui/data-ink/table/visuals/cell-visual";

import "./record-workspace.css";
import { Unfolded } from "~/ui/surfaces/disclosure";

import {
  BandContext,
  SectionCountContext,
  SectionEmptyContext,
  SectionIndexRegistryContext,
  type SectionIndexState,
  SectionPathContext,
  SectionTotalContext,
} from "./detail-section-state";

/**
 * One titled, anchored band: a gutter (title, count, total, path, actions,
 * the table's column cue) beside its content, or a one-line dashed ghost cell
 * when it holds nothing. Nothing folds: every band's content is on the page.
 */
export interface IndexedSection {
  /** Stable DOM id and fragment. */
  id: string;
  title: string;
  /** Quiet line over the content. */
  description?: ReactNode;
  content: ReactNode;
  /** Keep inactive tools from subscribing to live data or owning shortcuts. */
  mountWhenVisible?: boolean;
  /** The gutter's commands: Add, Open all, a toolbar, a rolled-up stat. */
  headerAction?: ReactNode;
  /** A dedicated table owns its actions and empty state, even with zero direct rows. */
  workbench?: boolean;
  /** Resolved emptiness for data already in the record: the band is a ghost. */
  empty?: boolean;
  /** Keep an empty relation visible when it can create its first entry. */
  createWhenEmpty?: boolean;
  /** Row count for rows already loaded; async lists report theirs through
   * `useSectionCount`. */
  count?: number;
  /**
   * Count from a batched read, shown until the mounted list reports its own.
   * Zero is a ghost that never mounts its content.
   */
  knownCount?: number;
  /** Waiting on the batched read: one quiet line, content not mounted. */
  pending?: boolean;
  /** The section has no title of its own: no gutter. */
  bare?: boolean;
  /** Primary domain content: stays on Overview instead of moving into its own tab. */
  overview?: boolean;
  /** Keep this band beside the collection when the entity leads with a relation. */
  featured?: boolean;
  /**
   * Pairs side by side with an adjacent small band, in reading order:
   * `always` (a short fact group), or `one-row` once it lists one record.
   */
  pairs?: "always" | "one-row";
  /** This band's share (0–1) of a whole, drawn in the gutter. */
  share?: number;
  /** A reserved band anchor this band also answers to (`evidence`). */
  anchor?: string;
}

/** A group heading and its bands. */
export interface IndexedSectionGroup {
  id: string;
  title: string;
  sections: IndexedSection[];
}

/** How a band sits in the 12-track band grid. */
export type BandSpan = "full" | "half" | "ghost";

function normalizedHash(hash: string) {
  return hash.startsWith("#") ? hash.slice(1) : hash;
}

const countOf = (
  section: IndexedSection,
  state: SectionIndexState | undefined,
) => section.count ?? state?.count ?? section.knownCount;

/** A band with nothing to show: a ghost cell, whatever its declaration. */
const bandEmpty = (
  section: IndexedSection,
  state: SectionIndexState | undefined,
) =>
  section.empty === true ||
  state?.empty === true ||
  countOf(section, state) === 0 ||
  section.content == null;

/**
 * Each band's place in the grid, in reading order. Consecutive small bands
 * pair two by two, a small band without a partner takes the full width, and
 * empty or pending bands are ghost cells. Nothing is back-filled: a band
 * never moves ahead of one declared before it.
 */
function bandSpans(
  sections: readonly IndexedSection[],
  states: ReadonlyMap<string, SectionIndexState>,
): ReadonlyMap<string, BandSpan> {
  const kinds = sections.map((section) => {
    const state = states.get(section.id);
    const count = countOf(section, state);
    if (section.bare) return "wide";
    if (bandEmpty(section, state) || (section.pending && count === undefined))
      return "ghost";
    return section.pairs === "always" ||
      (section.pairs === "one-row" && count === 1)
      ? "small"
      : "wide";
  });
  const spans = new Map<string, BandSpan>();
  for (let index = 0; index < sections.length; index++) {
    const section = sections[index];
    const kind = kinds[index];
    if (!section) continue;
    if (kind === "ghost") spans.set(section.id, "ghost");
    else if (kind === "small" && kinds[index + 1] === "small") {
      spans.set(section.id, "half");
      const partner = sections[index + 1];
      if (partner) spans.set(partner.id, "half");
      index++;
    } else spans.set(section.id, "full");
  }
  return spans;
}

/**
 * A band's reported state: the count, emptiness and total its content reports
 * (or the batched read knew), and the providers its content reports through.
 */
function useSectionReport(section: IndexedSection) {
  const [reportedCount, setCount] = useState<number | undefined>(undefined);
  const [reportedEmpty, setEmpty] = useState(false);
  const [total, setTotal] = useState<string | undefined>(undefined);
  const [path, setPath] = useState<string | undefined>(undefined);
  const register = useContext(SectionIndexRegistryContext);
  const count = section.count ?? reportedCount ?? section.knownCount;
  const empty = bandEmpty(section, { empty: reportedEmpty, count });
  useEffect(() => {
    register?.(section.id, { empty, count });
    return () => register?.(section.id, undefined);
  }, [register, section.id, empty, count]);
  const provide = (node: ReactNode) => (
    <SectionEmptyContext.Provider value={setEmpty}>
      <SectionCountContext.Provider value={setCount}>
        <SectionTotalContext.Provider value={setTotal}>
          <SectionPathContext.Provider value={setPath}>
            <Unfolded>{node}</Unfolded>
          </SectionPathContext.Provider>
        </SectionTotalContext.Provider>
      </SectionCountContext.Provider>
    </SectionEmptyContext.Provider>
  );
  return {
    count,
    empty,
    total,
    path,
    // A batched read that proved no rows, or one still pending, mounts
    // nothing. A body that reported empty itself stays mounted, hidden, so it
    // can report again.
    mount:
      section.knownCount !== 0 &&
      section.empty !== true &&
      !(section.pending && count === undefined),
    provide,
  };
}

/**
 * One band. Its content sits on the band grid's single left edge beside the
 * gutter; while the band column (`record-bands`, not the whole pane) is under
 * 47.5rem the gutter is a stacked header over the content. An empty band
 * is a one-line dashed ghost cell holding its title and commands, so every
 * record of a type keeps the same shape. The element tree never changes with
 * state, so a band turning into a ghost keeps its content's state.
 */
function SectionBand({
  section,
  span = "full",
  order,
  headingAs: Heading = "h2",
  hidden = false,
  solo = false,
}: {
  section: IndexedSection;
  span?: BandSpan;
  /** The band's place in a one-column stack, among non-band siblings. */
  order?: number;
  headingAs?: "h2" | "h3";
  /** Out of the current tab: stays mounted (and counting), not drawn. */
  hidden?: boolean;
  /** The current tab draws this band alone. */
  solo?: boolean;
}) {
  const report = useSectionReport(section);
  const waiting = section.pending === true && report.count === undefined;
  const workbench = solo && section.workbench;
  const ghost = !workbench && !section.bare && (report.empty || waiting);
  const bareHidden = Boolean(
    report.empty &&
    !waiting &&
    !workbench &&
    (section.bare ||
      (!section.createWhenEmpty &&
        (!section.headerAction || section.workbench))),
  );
  const titleId = `${section.id}-title`;
  return report.provide(
    <BandContext
      value={{
        empty: report.empty,
        count: report.count,
        solo,
        toolbarActions: workbench ? section.headerAction : undefined,
      }}
    >
      <section
        id={section.id}
        tabIndex={-1}
        aria-labelledby={section.bare || workbench ? undefined : titleId}
        aria-label={section.bare || workbench ? section.title : undefined}
        aria-busy={waiting || undefined}
        data-detail-section
        data-solo={solo || undefined}
        data-section-title={section.title}
        data-band={
          section.bare ? "bare" : waiting ? "pending" : ghost ? "ghost" : "band"
        }
        data-span={solo ? "full" : span}
        data-anchor={section.anchor}
        style={order === undefined ? undefined : { order }}
        hidden={hidden || bareHidden}
        className="record-band"
      >
        {section.bare || workbench ? null : (
          <header className="record-band-gutter">
            <Heading id={titleId} className="record-band-title">
              {section.title}
            </Heading>
            <span className="record-band-count">
              {waiting ? (
                <output>Loading…</output>
              ) : ghost ? (
                "None"
              ) : report.count !== undefined ? (
                formatCount(report.count)
              ) : null}
            </span>
            {!ghost && report.total ? (
              <span className="record-band-total">{report.total}</span>
            ) : null}
            {!ghost && report.path ? (
              <span className="record-band-path">via {report.path}</span>
            ) : null}
            {!ghost && section.share !== undefined ? (
              <span className="record-band-share [--table-row-height:var(--table-cell-leading)]">
                <CellBar
                  value={section.share}
                  maximum={1}
                  label="Bar shows this band's share of the whole"
                >
                  {null}
                </CellBar>
              </span>
            ) : null}
            {section.headerAction != null ? (
              <div className="record-band-actions">{section.headerAction}</div>
            ) : null}
          </header>
        )}
        <div className="record-band-body" hidden={ghost}>
          {section.description != null ? (
            <p className="record-band-caption">{section.description}</p>
          ) : null}
          {(workbench || report.mount) && !(hidden && section.mountWhenVisible)
            ? section.content
            : null}
        </div>
      </section>
    </BandContext>,
  );
}

/**
 * Bands in reading order on one 12-track grid: each knows its span from the
 * page's registry, so pairing never remounts a band.
 */
export function SectionBands({
  sections,
  states,
  order,
  headingAs,
  shown,
  soloId,
}: {
  sections: readonly IndexedSection[];
  states: ReadonlyMap<string, SectionIndexState>;
  /** Each band's place in a one-column stack, by index. */
  order?: (index: number) => number;
  headingAs?: "h2" | "h3";
  /** The bands the current tab draws; every band when absent. */
  shown?: (id: string) => boolean;
  /** The band whose own tab is open, drawn alone. */
  soloId?: string;
}) {
  const visible = shown
    ? sections.filter((section) => shown(section.id))
    : sections;
  const spans = bandSpans(visible, states);
  return sections.map((section, index) => (
    <SectionBand
      key={section.id}
      section={section}
      span={spans.get(section.id)}
      order={order?.(index)}
      headingAs={headingAs}
      hidden={shown ? !shown(section.id) : false}
      solo={section.id === soloId}
    />
  ));
}

/**
 * The section the reading line is in: of those sharing the lowest top above
 * the line, prefer the first still running past it.
 */
function currentAtLine(targets: readonly HTMLElement[], line: number) {
  const above = targets
    .map((target) => ({ target, rect: target.getBoundingClientRect() }))
    .filter(({ rect }) => rect.top <= line);
  const lowest = Math.max(...above.map(({ rect }) => rect.top));
  const sharing = above.filter(({ rect }) => lowest - rect.top <= 1);
  return (
    sharing.find(({ rect }) => rect.bottom > line)?.target ?? sharing[0]?.target
  );
}

/** Scrolls a section into view, moves focus to it and marks it briefly. */
export function landOn(target: HTMLElement) {
  target.scrollIntoView({ behavior: "instant", block: "start" });
  target.focus({ preventScroll: true });
  // The instant jump needs a landmark: its destination fades from the info tint.
  if (!window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches)
    target.animate?.(
      [
        { backgroundColor: "var(--brand-info-surface)" },
        { backgroundColor: "transparent" },
      ],
      { duration: 240, easing: "cubic-bezier(0.2, 0, 0, 1)" },
    );
}

/** The section at the reading line of `body`, tracked while the page scrolls. */
export function useActiveSection(body: RefObject<HTMLElement | null>) {
  const hydrated = useHydrated();
  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  useEffect(() => {
    const region = body.current;
    if (!region || !hydrated) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const targets = Array.from(
        region.querySelectorAll<HTMLElement>("[data-detail-section]"),
      );
      const top = targets[0]
        ? parseFloat(getComputedStyle(targets[0]).scrollMarginTop) || 88
        : 88;
      // Only a page scrolled to its end is at its last section; one that fits
      // the window is still at its first.
      const scrolled =
        targets[0] !== undefined &&
        targets[0].getBoundingClientRect().top < top - 1;
      const current =
        scrolled &&
        region.getBoundingClientRect().bottom <= window.innerHeight + 1
          ? targets.at(-1)
          : (currentAtLine(targets, top + 1) ?? targets[0]);
      if (current) setActiveId(current.id);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    document.addEventListener("scroll", schedule, {
      capture: true,
      passive: true,
    });
    window.addEventListener("resize", schedule);
    return () => {
      document.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      cancelAnimationFrame(frame);
    };
  }, [body, hydrated]);
  return [activeId, setActiveId] as const;
}

/**
 * Band state for one page: the registry of counts and emptiness, the
 * scroll-tracked current band and the URL fragment that selects one.
 */
export function useIndexedSections() {
  const hydrated = useHydrated();
  const workspaceRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [sectionStates, setSectionStates] = useState<
    Map<string, SectionIndexState>
  >(new Map());
  const registerSection = useCallback(
    (id: string, state: SectionIndexState | undefined) => {
      setSectionStates((previous) => {
        const prior = previous.get(id);
        if (prior?.empty === state?.empty && prior?.count === state?.count)
          return previous;
        const next = new Map(previous);
        if (state) next.set(id, state);
        else next.delete(id);
        return next;
      });
    },
    [],
  );
  const [activeId, setActiveId] = useActiveSection(bodyRef);
  const locationHash = useLocation({ select: (location) => location.hash });
  const navigate = useNavigate();
  const focusTarget = useCallback(
    (id: string) => {
      const target =
        document.getElementById(id) ??
        workspaceRef.current?.querySelector<HTMLElement>(
          `[data-anchor="${CSS.escape(id)}"]`,
        );
      if (!target || !workspaceRef.current?.contains(target)) return;
      landOn(target);
      setActiveId(id);
    },
    [setActiveId],
  );
  const selectSection = (id: string) => {
    focusTarget(id);
    void navigate({
      to: ".",
      search: true,
      hash: id,
      replace: false,
      resetScroll: false,
      hashScrollIntoView: false,
    });
  };
  // A fragment selects a band. Back/forward and repeated links preserve
  // mounted editors; invalid fragments leave the page readable.
  useEffect(() => {
    if (hydrated && locationHash) focusTarget(normalizedHash(locationHash));
  }, [hydrated, locationHash, focusTarget]);
  return {
    workspaceRef,
    bodyRef,
    sectionStates,
    registerSection,
    activeId,
    selectSection,
    focusTarget,
  };
}

/**
 * One continuous page of grouped bands: Settings, Account, the analytical
 * pages and the Work queue's Summary. Each group is a sheet of bands on one
 * gutter edge, and the gutter titles are the page's only index: every band is
 * open, and a fragment selects one. A lone group's heading is for assistive
 * technology only; the page title already names it.
 */
export function IndexedSections({
  groups,
  footer,
  className,
}: {
  groups: IndexedSectionGroup[];
  /** Rendered after the last group. */
  footer?: ReactNode;
  className?: string;
}) {
  const { workspaceRef, bodyRef, sectionStates, registerSection } =
    useIndexedSections();
  return (
    <div
      ref={workspaceRef}
      className={cn("@container/record min-w-0", className)}
    >
      <SectionIndexRegistryContext.Provider value={registerSection}>
        <div ref={bodyRef} className="record-band-groups">
          {groups.map((group) => (
            <section
              key={group.id}
              id={group.id}
              tabIndex={-1}
              aria-labelledby={`${group.id}-heading`}
              data-detail-group
              className="record-band-group"
            >
              <h2
                id={`${group.id}-heading`}
                className={cn(
                  "record-band-group-title",
                  groups.length === 1 && "sr-only",
                )}
              >
                {group.title}
              </h2>
              <div className="record-bands">
                <SectionBands
                  sections={group.sections}
                  states={sectionStates}
                  headingAs="h3"
                />
              </div>
            </section>
          ))}
          {footer}
        </div>
      </SectionIndexRegistryContext.Provider>
    </div>
  );
}
