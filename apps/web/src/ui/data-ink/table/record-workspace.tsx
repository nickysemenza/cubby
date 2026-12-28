import { type ReactNode, useEffect, useId, useRef, useState } from "react";

import { useHydrated } from "~/lib/hooks/use-hydrated";

import { SectionIndexRegistryContext } from "./detail-section-state";
import {
  type IndexedSection,
  SectionBands,
  useIndexedSections,
} from "./indexed-sections";
import {
  type DossierTab,
  DossierTabs,
  HintLine,
  isHosted,
  useFineDesktop,
  useKeyTargets,
  useRecordKeys,
  useTitleGone,
} from "./record-chrome";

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
  if (id === OVERVIEW) return OVERVIEW;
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

function longSections(
  sections: readonly IndexedSection[],
  sectionStates: ReturnType<typeof useIndexedSections>["sectionStates"],
  hasActivity: boolean,
) {
  // Overview, Activity and All count toward the five-tab limit. Keep
  // additional lists in the document so links and browser find still work.
  return sections
    .filter((section) => {
      const count =
        section.count ??
        sectionStates.get(section.id)?.count ??
        section.knownCount;
      return (
        section.mountWhenVisible ||
        (!section.bare &&
          !section.overview &&
          !section.empty &&
          (count ?? 0) > 5)
      );
    })
    .slice(0, hasActivity ? 2 : 3);
}

function dossierTabs(
  sections: readonly IndexedSection[],
  primary: IndexedSection | undefined,
  states: ReturnType<typeof useIndexedSections>["sectionStates"],
  hasActivity: boolean,
  desktop: boolean,
): DossierTab[] {
  const tabFor = (section: IndexedSection): DossierTab => ({
    id: section.id,
    label: section.title,
    count: section.count ?? states.get(section.id)?.count ?? section.knownCount,
    secondary:
      !!primary &&
      section !== primary &&
      !section.featured &&
      section.id !== "relations",
  });
  const others = sections.filter((section) => section !== primary);
  if (primary)
    others.sort((a, b) => Number(!!b.featured) - Number(!!a.featured));
  return [
    ...(primary ? [tabFor(primary)] : []),
    { id: OVERVIEW, label: "Overview", secondary: !!primary },
    ...others.map(tabFor),
    ...(hasActivity ? [{ id: ACTIVITY, label: "Activity" }] : []),
    { id: ALL, label: desktop ? "All sections" : "All" },
  ];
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
  primarySection,
  title,
  compact,
  figures,
  needs,
  leadingSections = [],
  facts,
  sections,
  machinery,
  strip,
  keys = false,
  tabs = false,
  activity,
  footer,
}: {
  primarySection?: string;
  /** The identity row: breadcrumb, cover, title, badges and commands. */
  title?: ReactNode;
  /** The record's cover, title and state on the sticky line. */
  compact?: ReactNode;
  /** The record's key figures. */
  figures?: ReactNode;
  /** What waits on the member; absent when nothing does. */
  needs?: ReactNode;
  /** Leading standalone workspace bands declared ahead of fact bands. */
  leadingSections?: IndexedSection[];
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
  /** The record's timeline: its own tab, or the last band untabbed. */
  activity?: ReactNode;
  /** Rendered after the last band. */
  footer?: ReactNode;
}) {
  const [hosted] = useState(isHosted);
  const fine = useFineDesktop();
  const hydrated = useHydrated();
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
  const bands = [...leadingSections, ...facts, ...sections];
  const current = bands.find((section) => section.id === activeId)?.title;
  const tabbed = longSections(sections, sectionStates, activity != null);
  const overviewBands = [
    ...leadingSections,
    ...facts,
    ...sections.filter((section) => !tabbed.includes(section)),
  ];
  const bandKey = [...overviewBands, ...tabbed]
    .map(
      (section) =>
        `${section.id}:${section.anchor ?? ""}:${tabbed.includes(section) ? "tab" : "overview"}`,
    )
    .join(",");
  const primary =
    fine && tabs
      ? tabbed.find((section) => section.id === primarySection)
      : undefined;
  const [selectedTab, setTab] = useState<string | null>(null);
  const tab =
    selectedTab &&
    (selectedTab === ALL ||
      selectedTab === ACTIVITY ||
      tabbed.some(({ id }) => id === selectedTab))
      ? selectedTab
      : (primary?.id ?? OVERVIEW);
  useEffect(() => {
    if (!tabs) return;
    const sync = () => {
      const next = tabForHash(window.location.hash, overviewBands, tabbed);
      setTab(next);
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
    if (id === OVERVIEW) {
      titleRef.current?.scrollIntoView({ block: "start" });
      return;
    }
    const frame = requestAnimationFrame(() => focusTarget(id));
    return () => cancelAnimationFrame(frame);
  }, [tabs, tab, focusTarget, bandKey]);
  const tabList = tabs
    ? dossierTabs(tabbed, primary, sectionStates, activity != null, fine)
    : [];
  const factIds = new Set([
    ...leadingSections.map((section) => section.id),
    ...facts.map((section) => section.id),
  ]);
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
  const showMachinery = machinery != null && (!fine || overviewShown);
  const railNeeds = tabs && needs != null && machinery != null;
  const tabPrefix = useId();
  const tabId = (id: string) => `${tabPrefix}-tab-${id}`;
  const panelId = `${tabPrefix}-panel`;
  const panelProps = tabs
    ? { role: "tabpanel" as const, id: panelId, "aria-labelledby": tabId(tab) }
    : {};
  return (
    <div
      ref={workspaceRef}
      data-record-workspace
      className="record-workspace @container/record"
    >
      <SectionIndexRegistryContext.Provider value={registerSection}>
        {keys && !hosted ? (
          <RecordStickyLine
            titleGone={titleGone}
            compact={compact}
            current={current}
          />
        ) : null}
        {title != null ? (
          <div ref={titleRef} className="record-title">
            {title}
          </div>
        ) : null}
        <div
          ref={bodyRef}
          className="record-sheet"
          data-machinery={showMachinery || undefined}
          // The server cannot tell a desktop from a phone, so it draws
          // Overview; a desktop holds that paint until its own tab is known.
          data-landing-pending={
            (tabs && primarySection !== undefined && !hydrated) || undefined
          }
        >
          {strip != null ? <div className="record-strip">{strip}</div> : null}
          <div className="record-bands">
            {tabs ? (
              <div className="record-tabs-slot">
                <DossierTabs
                  tabs={tabList}
                  active={tab}
                  tabId={tabId}
                  panelId={panelId}
                  onSelect={(id) => setTab(id)}
                />
              </div>
            ) : null}
            <div {...panelProps} className="contents">
              {figures != null && overviewShown ? (
                <div className="record-figures">{figures}</div>
              ) : null}
              {needs != null && !railNeeds && overviewShown ? (
                <div className="record-needs-slot">{needs}</div>
              ) : null}
              <SectionBands
                sections={bands}
                states={sectionStates}
                shown={tabs ? shown : undefined}
                soloId={
                  fine && tabs && tabbed.some((section) => section.id === tab)
                    ? tab
                    : undefined
                }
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
                >
                  <header className="record-band-gutter">
                    <h2 className="record-band-title">Activity</h2>
                  </header>
                  <div className="record-band-body">{activity}</div>
                </section>
              ) : null}
              {footer != null ? (
                <div className="record-footer">{footer}</div>
              ) : null}
            </div>
          </div>
          {showMachinery ? (
            <aside
              aria-label="Record details"
              data-record-machinery
              className="record-machinery"
            >
              {railNeeds ? <div className="mb-4">{needs}</div> : null}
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

function RecordStickyLine({
  titleGone,
  compact,
  current,
}: {
  titleGone: boolean;
  compact?: ReactNode;
  current?: string;
}) {
  return (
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
  );
}
