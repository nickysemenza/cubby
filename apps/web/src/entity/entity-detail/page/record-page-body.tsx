import { dataQuality } from "@cubby/schemas/data-quality";
import { fieldEnvelopeFor } from "@cubby/schemas/field-envelope";
import {
  PAGE_DOM_IDS,
  type PageSurface,
  type ResolvedRecordPage,
  type ResolvedSection,
  sectionsOn,
  TAB_DOM_ID_PREFIX,
} from "@cubby/schemas/record-page";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";

import { useEntityActions } from "~/entity/actions/entity-actions";
import {
  type CompositionLens,
  EntityProvenanceInspector,
} from "~/entity/components/entity-provenance/entity-provenance-inspector";
import { isProvenanceSupportedEntity } from "~/entity/components/entity-provenance/provenance-helpers";
import { readRecordField } from "~/entity/entity-references";
import { useRecordNeedsYou } from "~/entity/machinery/record-needs-you";
import { entityMetadata } from "~/entity/metadata";
import { usePageDetailContext } from "~/entity/page/page";
import { negotiatedDetail } from "~/entity/presentation/negotiated-detail";
import { formatInstant } from "~/lib/date-format";
import { useDebug } from "~/lib/hooks/use-debug";
import { FactsAddProvider } from "~/ui/domain/facts";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import JsonRenderer from "~/ui/primitives/json-renderer";
import { SectionFrame } from "~/ui/surfaces/section-frame";

import type { DetailRecordOf, GenericDetailEntity } from "../detail-record";
import { detailSlotsFor, type SectionLoadReport } from "../detail-slots";
import { fieldRecorded } from "../entity-record-fields";
import { OperatorSection } from "../operator-section";
import {
  type DetailPagePlan,
  type MoreItem,
  planDetailPage,
  type PlannedSection,
} from "../plan/plan-detail-page";
import {
  PurchasePaymentFacts,
  purchaseSectionTabs,
  PurchaseStorySections,
  PurchaseStorySupplement,
  purchaseStoryTabs,
  STORED_RECORD_TAB,
} from "../purchase-story-tabs";
import { CHECKLIST_TAB, RecordChecklistTab } from "../record-checklist-tab";
import {
  aiSummaryOf,
  RecordAiSummary,
  recordOpeningOf,
} from "../record-header";
import {
  recordCheckCount,
  RecordHeaderScore,
  RecordQualityProvider,
  useQualityAssessment,
} from "../record-quality";
import { similarSection } from "../record-relations";
import { isTracedEntity } from "../record-trace-strip";
import { sectionActionsFor } from "../section-actions";
import { StoredRecordPanel } from "../stored-record-panel";
import {
  executePageAddAction,
  permittedEdit,
  resolvePageActionAllowed,
} from "./page-actions";
import { PageFigures } from "./page-figures";
import { fullViewTarget, type PageVisit, usePageLinks } from "./page-links";
import { usePageLoads } from "./page-loads";
import { PageLoadsProvider, usePublishPageLoads } from "./page-loads-context";
import { InspectorMore, PageMoreMenu, SIMILAR } from "./page-more";
import { PageNoticeProvider } from "./page-notice";
import type { PageOperations } from "./page-operations";
import { PageSection } from "./page-section";
import { PageTargetProvider } from "./page-target";
import { PurchaseReceiptStatus } from "./purchase-receipt";
import {
  type RecordTab,
  RecordTabs,
  HintLine,
  isHosted,
  useFineDesktop,
  useKeyTargets,
  useRecordKeys,
  useTitleGone,
} from "./record-chrome";
import {
  RailNeeds,
  RecordGapsSection,
  RecordMachineryDetails,
} from "./record-rail";
import { useActiveSection } from "./use-active-section";

import "./record-page.css";

const OVERVIEW = "overview";
const ALL = "all";

/** Facts a phone shows under the figures before "All details". */
const PHONE_FACTS = 4;

/** How many facts each side section shows on a phone, in page order. */
function allotPhoneFacts(recorded: readonly number[]): number[] {
  return recorded.map((facts, index) => {
    const before = recorded
      .slice(0, index)
      .reduce((total, count) => total + count, 0);
    return Math.min(facts, Math.max(PHONE_FACTS - before, 0));
  });
}

interface RecordPageBodyProps<E extends GenericDetailEntity> {
  entity: E;
  record: DetailRecordOf<E>;
  operations?: PageOperations;
  /** Opens the record's editor; null when it cannot be edited. */
  onEdit: (() => void) | null;
  /** The record's cover and title on the page's sticky line. */
  compact?: ReactNode;
  /** `inspector`: beside a list, with no page identity, tabs or keys. */
  surface: Extract<PageSurface, "page" | "inspector">;
}

/** Quality check ownership on this surface, read directly from the resolved page. */
function resolvedQualityOn(page: ResolvedRecordPage, surface: PageSurface) {
  const onSurface = sectionsOn(page, surface);
  const surfaceIds = new Set(onSurface.map(({ id }) => id));
  const resolvedOwners: Record<string, string | null> = {};
  for (const [check, owners] of Object.entries(page.quality)) {
    const owner = owners[surface];
    resolvedOwners[check] = owner && surfaceIds.has(owner) ? owner : null;
  }
  const fieldRowSections = new Set(
    onSurface
      .filter(
        ({ body }) =>
          body.kind === "facts" ||
          body.kind === "details" ||
          (body.kind === "relation" && body.contextFields.length > 0),
      )
      .map(({ id }) => id),
  );
  return { resolvedOwners, fieldRowSections };
}

/**
 * A record drawn from its resolved page: content in the main column, figures,
 * facts and links in the side column. `planDetailPage` decides what shows and
 * where; this only draws it.
 */
export function RecordPageBody<E extends GenericDetailEntity>(
  props: RecordPageBodyProps<E>,
) {
  const { entity, record, surface } = props;
  const presentation = negotiatedDetail(record, surface);
  const onEdit = permittedEdit(
    record,
    presentation?.actions.includes("edit") === false ? null : props.onEdit,
  );
  const queryClient = useQueryClient();
  const page: ResolvedRecordPage = entityMetadata(queryClient, entity).summary
    .page;
  const resolvedQuality = useMemo(
    () => resolvedQualityOn(page, surface),
    [page, surface],
  );
  return (
    <FactsAddProvider onAdd={onEdit}>
      <RecordQualityProvider
        entity={entity}
        id={record.id}
        quality={readRecordField(record, "dataQuality", dataQuality.nullish())}
        resolution={fieldEnvelopeFor(record, "dataQuality")}
        resolvedOwners={resolvedQuality.resolvedOwners}
        fieldRowSections={resolvedQuality.fieldRowSections}
      >
        <PageSheet key={record.id} {...props} onEdit={onEdit} page={page} />
      </RecordQualityProvider>
    </FactsAddProvider>
  );
}

/** Quality, provenance and operator evidence, folded until it needs a look. */
function MachineryFold<E extends GenericDetailEntity>({
  entity,
  record,
  domId,
  open,
  onOpenChange,
  onOpenTrace,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  domId: (section: string) => string;
  /** Null until opened or closed: then an alert decides. */
  open: boolean | null;
  onOpenChange: (open: boolean) => void;
  onOpenTrace: () => void;
}) {
  const { id } = record;
  // Questions that did not load are worth a look.
  const alert = useRecordNeedsYou(id).error !== null;
  const [lens, setLens] = useState<CompositionLens | null>(null);
  const quality = readRecordField(record, "dataQuality", dataQuality.nullish());
  const composed =
    isProvenanceSupportedEntity(entity) ||
    quality != null ||
    isTracedEntity(entity);
  return (
    <SectionFrame
      title="How Cubby knows this"
      place="side"
      fold={{ open: open ?? alert, onOpenChange }}
    >
      <RecordMachineryDetails
        entity={entity}
        record={record}
        onOpenTrace={
          composed
            ? () => {
                setLens("trace");
                onOpenTrace();
              }
            : undefined
        }
        diagnostics={
          <>
            {composed ? (
              <div
                id={domId("provenance")}
                tabIndex={-1}
                className="section-frame-anchor outline-none"
              >
                <EntityProvenanceInspector
                  entity={entity}
                  id={id}
                  quality={quality ?? null}
                  lens={lens}
                  onLensChange={setLens}
                />
              </div>
            ) : null}
            <div
              id={domId("operator")}
              tabIndex={-1}
              className="section-frame-anchor outline-none"
            >
              <OperatorSection entity={entity} id={id} />
            </div>
          </>
        }
      />
    </SectionFrame>
  );
}

function resolveViewForVisit(
  visit: PageVisit,
  current: string,
  fullViews: ReadonlyMap<string, PlannedSection>,
  plan: DetailPagePlan,
): string | null {
  switch (visit.kind) {
    case "overview":
      return OVERVIEW;
    case "all":
      return ALL;
    case "machinery":
    case "gaps":
      return null;
    case "full":
      if (visit.id === SIMILAR || fullViews.has(visit.id)) return visit.id;
      break;
    case "section":
      if (visit.id === SIMILAR) return SIMILAR;
      break;
  }
  if (current === ALL) return null;
  const place = plan.linkTargets[visit.id]?.place;
  if (place === "tab") return visit.id;
  return place === "main" ? OVERVIEW : null;
}

function buildRecordTabs(
  plan: DetailPagePlan,
  fullViews: ReadonlyMap<string, PlannedSection>,
  view: string,
  purchase: boolean,
  checkCount: number | undefined,
): RecordTab[] {
  const tabs: RecordTab[] = purchase
    ? purchaseStoryTabs(checkCount)
    : [
        { id: OVERVIEW, label: "Overview" },
        ...plan.tabs.map((section) => ({
          id: section.id,
          label: section.title,
          count: section.count || undefined,
        })),
      ];
  if (!purchase)
    tabs.push(
      { id: CHECKLIST_TAB, label: "Checklist", count: checkCount },
      { id: STORED_RECORD_TAB, label: "Stored record" },
    );
  // What More opened joins the strip while it is open.
  if (!tabs.some((tab) => tab.id === view)) {
    const section = fullViews.get(view);
    tabs.push(
      section
        ? {
            id: view,
            label: section.title,
            count: section.count || undefined,
          }
        : { id: view, label: view === ALL ? "All sections" : "Similar" },
    );
  }
  return tabs;
}

/** One mounted section: the only instance of it on the page. */
interface DrawnSection {
  section: PlannedSection;
  /** Everything it holds, unfolded: its own tab, or All. */
  full: boolean;
  hidden: boolean;
}

/**
 * Where every mounted section sits. A section has one home, the main or the
 * side column, and stays in that keyed list whether it shows or not, so its
 * state survives tabs, folds and emptiness. Only a side section's full view
 * is drawn in the main column, in place of the side copy; the generator keeps
 * workflows out of the side column for that reason.
 */
function placeSections({
  plan,
  sections,
  view,
  keeps,
  purchase,
  expandedSection,
}: {
  plan: DetailPagePlan;
  sections: ReadonlyMap<string, ResolvedSection>;
  view: string;
  /** Must stay mounted while nothing draws it. */
  keeps: (section: ResolvedSection) => boolean;
  purchase: boolean;
  expandedSection?: string;
}): { main: DrawnSection[]; side: DrawnSection[] } {
  const inMain = new Set(plan.main.map(({ id }) => id));
  const fullViews = [...plan.tabs, ...plan.moreTabs];
  const fullIds = new Set(fullViews.map(({ id }) => id));
  const isFull = (id: string) =>
    view === ALL || view === id || expandedSection === id;
  const kept = ({ id }: PlannedSection) => {
    const section = sections.get(id);
    return section !== undefined && keeps(section);
  };
  const isSide = ({ id }: PlannedSection) => {
    const section = sections.get(id);
    return section?.weight === "reference" && !section.tab;
  };

  const main = [
    ...plan.main,
    ...fullViews.filter(({ id }) => !inMain.has(id)),
  ].flatMap((section): DrawnSection[] => {
    const full = isFull(section.id);
    const story = purchase ? purchaseSectionTabs(section.id) : undefined;
    const shown =
      full ||
      (story
        ? story.includes(view)
        : view === OVERVIEW && inMain.has(section.id));
    if (
      !shown &&
      !story &&
      !inMain.has(section.id) &&
      (isSide(section) || !kept(section))
    )
      return [];
    return [
      {
        section: full
          ? { ...section, rows: null, viewAll: null, folded: false }
          : section,
        full,
        hidden: !shown,
      },
    ];
  });
  const side = plan.side
    .filter(
      ({ id, body }) =>
        body.kind !== "figures" && !(fullIds.has(id) && isFull(id)),
    )
    .map((section): DrawnSection => ({ section, full: false, hidden: false }));
  for (const section of plan.hidden.filter(kept))
    (isSide(section) ? side : main).push({
      section,
      full: false,
      hidden: true,
    });
  return { main, side };
}

/** The section being read, unless it has since turned out empty and closed. */
const sectionTitled = (
  drawn: readonly DrawnSection[],
  activeId: string | undefined,
  domId: (id: string) => string,
) =>
  drawn.find(({ section, hidden }) => !hidden && domId(section.id) === activeId)
    ?.section.title;

/** One line where the overview has no sections, so its card is never blank. */
function EmptyOverview({
  filled,
  main,
}: {
  /** Something other than a section already fills the overview. */
  filled: boolean;
  main: readonly DrawnSection[];
}) {
  if (filled || main.some(({ hidden }) => !hidden)) return null;
  return <p className="record-page-empty">Nothing else recorded yet.</p>;
}

/** Count recorded facts in a side section for the phone fact budget. */
function countSectionRecordedFacts<E extends GenericDetailEntity>(
  queryClient: ReturnType<typeof useQueryClient>,
  entity: E,
  record: DetailRecordOf<E>,
  section: PlannedSection,
): number {
  if (section.body.kind === "custom") return 1;
  if (section.body.kind !== "facts" && section.body.kind !== "details")
    return 0;
  const shown = section.body.fields;
  return entityMetadata(queryClient, entity).fields.fields.filter(
    (field) =>
      shown.includes(field.key) && fieldRecorded(entity, record, field),
  ).length;
}

/**
 * Relation sections that also list deeper levels, on the overview and in their
 * tab. A link to a full view says how wide the list was where it was followed,
 * which has to be known before the page plans whether there is a full view.
 */
function useWidenedSections(
  visit: PageVisit,
  open: ReturnType<typeof usePageLinks>["open"],
) {
  const [widened, setWidened] = useState<Readonly<Record<string, boolean>>>({});
  const widen = (sectionId: string, include: boolean) =>
    setWidened((previous) => ({ ...previous, [sectionId]: include }));
  const [followed, setFollowed] = useState<PageVisit | null>(null);
  if (visit !== followed) {
    setFollowed(visit);
    if (visit.kind === "full" && visit.descendants) widen(visit.id, true);
  }
  const openFull = (
    sectionId: string,
    how?: { focus?: boolean; replace?: boolean },
  ) => open(fullViewTarget(sectionId, widened[sectionId]), how);
  return { widened, widen, openFull };
}

function wantedViewForVisit({
  visit,
  view,
  hash,
  owner,
  purchase,
  storyViews,
  fullViews,
  plan,
  drawable,
}: {
  visit: PageVisit;
  view: string;
  hash: string;
  owner: boolean;
  purchase: boolean;
  storyViews: ReadonlySet<string>;
  fullViews: ReadonlyMap<string, PlannedSection>;
  plan: DetailPagePlan;
  drawable: boolean;
}): string {
  const requested = "id" in visit ? visit.id : undefined;
  const targetStory =
    purchase && requested ? purchaseSectionTabs(requested) : undefined;
  if (purchase && visit.kind === "machinery") {
    return hash === "operator" ? "changes" : "evidence";
  }
  if (purchase && visit.kind === "gaps") return OVERVIEW;
  if (owner && requested && storyViews.has(requested)) return requested;
  if (targetStory) return targetStory.includes(view) ? view : targetStory[0]!;
  return (
    resolveViewForVisit(visit, view, fullViews, plan) ??
    (drawable ? view : OVERVIEW)
  );
}

function hasLoadedShipments(
  purchase: boolean,
  loadOf: ReturnType<typeof usePageLoads>["loadOf"],
): boolean | undefined {
  if (!purchase) return undefined;
  const shipmentLoad = loadOf("relation:shipments");
  if (shipmentLoad?.state === "ready") {
    return shipmentLoad.count !== undefined ? shipmentLoad.count > 0 : true;
  }
  return shipmentLoad?.state === "empty" ? false : undefined;
}

function computeGapsShown<E extends GenericDetailEntity>({
  page,
  surface,
  placed,
  foldOf,
  entity,
  record,
  opening,
}: {
  page: ResolvedRecordPage;
  surface: Extract<PageSurface, "page" | "inspector">;
  placed: { main: readonly DrawnSection[]; side: readonly DrawnSection[] };
  foldOf: (
    key: string,
    full: boolean,
  ) => { open: boolean; pinned: boolean } | undefined;
  entity: E;
  record: DetailRecordOf<E>;
  opening: ReturnType<typeof recordOpeningOf>;
}): ReadonlySet<string> {
  const slots = detailSlotsFor(entity);
  const inView = new Set(
    [...placed.main, ...placed.side]
      .filter(({ section, full, hidden }) => {
        if (hidden) return false;
        const fold = foldOf(section.id, full);
        if (fold && !fold.open && !fold.pinned) return false;
        if (section.body.kind !== "custom") return true;
        const slot = slots?.[section.id];
        return (
          slot?.useVisible === undefined &&
          slot?.applies?.(record as never, opening) !== false
        );
      })
      .map(({ section }) => section.id),
  );
  return new Set(
    Object.entries(page.quality).flatMap(([check, owner]) => {
      const section = owner[surface];
      return section && inView.has(section) ? [check] : [];
    }),
  );
}

function RecordPageHeader<E extends GenericDetailEntity>({
  entity,
  record,
  quality,
  owner,
  hosted,
  titleGone,
  titleRef,
  compact,
  current,
  identity,
  onOpenChecklist,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  quality: ReturnType<typeof dataQuality.nullish>["_output"];
  owner: boolean;
  hosted: boolean;
  titleGone: boolean;
  titleRef: React.RefObject<HTMLDivElement | null>;
  compact?: ReactNode;
  current: string | undefined;
  identity: ReactNode;
  onOpenChecklist: () => void;
}) {
  if (!owner) return null;
  return (
    <>
      {!hosted ? (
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
      <div ref={titleRef} className="record-title record-page-heading">
        {identity}
        <RecordHeaderScore
          entity={entity}
          record={record}
          quality={quality}
          resolution={fieldEnvelopeFor(record, "dataQuality")}
          onOpen={onOpenChecklist}
        />
      </div>
    </>
  );
}

function RecordPageSideRail<E extends GenericDetailEntity>({
  entity,
  record,
  purchase,
  view,
  requested,
  plan,
  figures,
  sideSections,
  sideId,
  domId,
  loadOf,
  failureOf,
  open,
  gapsShown,
  machineryOpen,
  onMachineryOpenChange,
  detailsOpen,
  onToggleDetails,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  purchase: boolean;
  view: string;
  requested: string | undefined;
  plan: DetailPagePlan;
  figures: readonly {
    id: string;
    title: string;
    figures: Extract<PlannedSection["body"], { kind: "figures" }>["figures"];
  }[];
  sideSections: ReactNode;
  sideId: string;
  domId: (section: string) => string;
  loadOf: ReturnType<typeof usePageLoads>["loadOf"];
  failureOf: ReturnType<typeof usePageLoads>["failureOf"];
  open: ReturnType<typeof usePageLinks>["open"];
  gapsShown: ReadonlySet<string>;
  machineryOpen: boolean | null;
  onMachineryOpenChange: (open: boolean) => void;
  detailsOpen: boolean;
  onToggleDetails: () => void;
}) {
  const hidden =
    purchase &&
    view !== OVERVIEW &&
    view !== ALL &&
    !plan.side.some(({ id }) => requested === id);
  return (
    <aside
      aria-label="Record details"
      className="record-page-side"
      data-collapsed={detailsOpen ? undefined : ""}
      hidden={hidden}
    >
      {/* First, so a phone and a screen reader meet it before the facts. */}
      <div className="record-page-side-block record-page-needs">
        <RailNeeds record={record} />
      </div>
      {figures.map((group) => (
        <div
          key={group.id}
          id={domId(group.id)}
          tabIndex={-1}
          className="record-page-figures"
        >
          <PageFigures
            entity={entity}
            record={record}
            title={group.title}
            figures={group.figures}
            loadOf={loadOf}
            failureOf={failureOf}
            onJump={open}
          />
        </div>
      ))}
      <div id={sideId} className="contents">
        {sideSections}
        <div
          className="record-page-side-block"
          data-phone-facts={0}
          data-side-gaps
        >
          <RecordGapsSection shownElsewhere={(check) => gapsShown.has(check)} />
        </div>
        {!purchase ? (
          <div className="record-page-side-item" data-phone-facts={0}>
            <MachineryFold
              entity={entity}
              record={record}
              domId={domId}
              open={machineryOpen}
              onOpenChange={onMachineryOpenChange}
              onOpenTrace={() => open("provenance")}
            />
          </div>
        ) : null}
      </div>
      <button
        type="button"
        className="record-page-details-toggle"
        aria-expanded={detailsOpen}
        aria-controls={sideId}
        onClick={onToggleDetails}
      >
        <ChevronRightIcon aria-hidden className="size-3" />
        {detailsOpen ? "Fewer details" : "All details"}
      </button>
    </aside>
  );
}

function RecordPageMainPanel<E extends GenericDetailEntity>({
  entity,
  record,
  quality,
  owner,
  purchase,
  mainRef,
  tabs,
  view,
  tabId,
  panelId,
  domId,
  fullViews,
  storyViews,
  plan,
  similar,
  summary,
  hasShipments,
  placedMain,
  isDebugEnabled,
  open,
  openFull,
  onAdd,
  drawMain,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  quality: ReturnType<typeof dataQuality.nullish>["_output"];
  owner: boolean;
  purchase: boolean;
  mainRef: React.RefObject<HTMLDivElement | null>;
  tabs: readonly RecordTab[];
  view: string;
  tabId: (tab: string) => string;
  panelId: string;
  domId: (section: string) => string;
  fullViews: ReadonlyMap<string, PlannedSection>;
  storyViews: ReadonlySet<string>;
  plan: DetailPagePlan;
  similar: ReactNode;
  summary: ReturnType<typeof aiSummaryOf>;
  hasShipments: boolean | undefined;
  placedMain: readonly DrawnSection[];
  isDebugEnabled: boolean;
  open: ReturnType<typeof usePageLinks>["open"];
  openFull: ReturnType<typeof useWidenedSections>["openFull"];
  onAdd: (item: Extract<MoreItem, { kind: "add" }>) => void;
  drawMain: (section: DrawnSection) => ReactNode;
}) {
  return (
    <div ref={mainRef} className="record-page-main">
      {owner ? (
        <div className="record-tabs-slot record-page-tabs">
          <RecordTabs
            tabs={tabs}
            active={view}
            tabId={tabId}
            panelId={panelId}
            onSelect={(tab, how) =>
              (fullViews.has(tab) || (storyViews.has(tab) && tab !== OVERVIEW)
                ? openFull
                : open)(tab, {
                focus: false,
                replace: how === "keys",
              })
            }
          />
          <PageMoreMenu
            entity={entity}
            recordId={record.id}
            items={plan.more}
            similar={similar !== null}
            onOpen={open}
            onAdd={onAdd}
          />
        </div>
      ) : null}
      <div
        {...(owner
          ? {
              role: "tabpanel" as const,
              id: panelId,
              "aria-labelledby": tabId(view),
              tabIndex: -1,
            }
          : {})}
        className="min-w-0 outline-none"
      >
        {summary && (view === OVERVIEW || view === ALL) ? (
          <div className="record-page-summary">
            <RecordAiSummary
              text={summary.text}
              attribution={
                summary.writtenAt
                  ? `Summary by Cubby · ${formatInstant(summary.writtenAt, "monthDay")}`
                  : "Summary by Cubby"
              }
            />
          </div>
        ) : null}
        {purchase ? (
          <>
            {view === OVERVIEW ? (
              <>
                <PurchaseReceiptStatus
                  record={record}
                  hasShipments={hasShipments}
                />
                <PurchasePaymentFacts record={record} />
              </>
            ) : null}
            <PurchaseStorySections
              sections={placedMain}
              view={view}
              render={drawMain}
            />
            <PurchaseStorySupplement
              record={record}
              view={view}
              quality={quality}
            />
          </>
        ) : (
          placedMain.map(drawMain)
        )}
        {view === CHECKLIST_TAB || view === STORED_RECORD_TAB ? (
          <div
            id={view}
            tabIndex={-1}
            className="section-frame-anchor min-w-0 p-4 outline-none"
          >
            {view === CHECKLIST_TAB ? (
              <RecordChecklistTab
                entity={entity}
                record={record}
                quality={quality}
              />
            ) : (
              <StoredRecordPanel entity={entity} record={record} />
            )}
          </div>
        ) : null}
        {view === OVERVIEW && !purchase ? (
          <EmptyOverview filled={summary !== null} main={placedMain} />
        ) : null}
        {similar && (view === SIMILAR || view === ALL) ? (
          <SectionFrame id={domId(SIMILAR)} title="Similar">
            {similar}
          </SectionFrame>
        ) : null}
        {isDebugEnabled ? (
          <SectionFrame title="Raw details">
            <JsonRenderer input={record} pretty />
          </SectionFrame>
        ) : null}
      </div>
    </div>
  );
}

function resolveAnchorTarget({
  target,
  owner,
  purchase,
  storyViews,
  assessment,
  page,
  surface,
}: {
  target: string;
  owner: boolean;
  purchase: boolean;
  storyViews: ReadonlySet<string>;
  assessment: ReturnType<typeof useQualityAssessment>;
  page: ResolvedRecordPage;
  surface: Extract<PageSurface, "page" | "inspector">;
}): PageVisit | null {
  if (owner && storyViews.has(target))
    return { kind: "full", id: target, descendants: false };
  if (purchase && target === "activity")
    return { kind: "full", id: "changes", descendants: false };
  if (purchase && target === "gaps") return { kind: "gaps" };
  const check = assessment?.all.find(
    (candidate) => assessment.anchor(candidate) === target,
  );
  if (!assessment || !check) return null;
  if (!assessment.checks.includes(check))
    return { kind: check.state === "gap" ? "gaps" : "machinery" };
  const section = page.quality[check.check]?.[surface];
  return section ? { kind: "section", id: section } : null;
}

function useVisitFoldSync(
  visit: PageVisit,
  plan: DetailPagePlan,
  setMachineryOpen: (open: boolean) => void,
  setDetailsOpen: (open: boolean) => void,
  setFolds: React.Dispatch<
    React.SetStateAction<Readonly<Record<string, boolean>>>
  >,
) {
  const [followed, setFollowed] = useState<PageVisit | null>(null);
  if (visit === followed) return;
  setFollowed(visit);
  if (visit.kind === "machinery") setMachineryOpen(true);
  const target = "id" in visit ? plan.linkTargets[visit.id] : undefined;
  if (
    visit.kind === "machinery" ||
    visit.kind === "gaps" ||
    target?.place === "side"
  ) {
    setDetailsOpen(true);
  }
  if ("id" in visit && target?.folded) {
    setFolds((previous) => ({ ...previous, [visit.id]: true }));
  }
}

function PageSheet<E extends GenericDetailEntity>({
  entity,
  record,
  operations = {},
  onEdit,
  compact,
  surface,
  page,
}: RecordPageBodyProps<E> & { page: ResolvedRecordPage }) {
  const queryClient = useQueryClient();
  // Work that finishes while the page is open does not move the page.
  const [opening] = useState(() =>
    recordOpeningOf(queryClient, entity, record),
  );
  const { isDebugEnabled } = useDebug();
  const identity = usePageDetailContext()?.identity;
  const owner = surface === "page";
  const purchase = owner && entity === "purchase";
  const hash = useLocation({
    select: (location) => location.hash.replace(/^#/u, ""),
  });
  const { id } = record;
  const workspaceRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLDivElement>(null);
  const [noticeHost, setNoticeHost] = useState<HTMLElement | null>(null);
  const assessment = useQualityAssessment();
  const quality = readRecordField(record, "dataQuality", dataQuality.nullish());
  const checkCount = recordCheckCount(entity, quality);
  const storyViews = useMemo(
    () =>
      new Set(
        purchase
          ? purchaseStoryTabs(checkCount).map((tab) => tab.id)
          : [CHECKLIST_TAB, STORED_RECORD_TAB],
      ),
    [purchase, checkCount],
  );

  // An inspector may sit on the page of the same record.
  const domId = useCallback(
    (section: string) => (owner ? section : `inspector-${id}-${section}`),
    [id, owner],
  );
  const anchorOf = (target: string) =>
    resolveAnchorTarget({
      target,
      owner,
      purchase,
      storyViews,
      assessment,
      page,
      surface,
    });
  const tabId = useCallback(
    (tab: string) => domId(`${TAB_DOM_ID_PREFIX}${tab}`),
    [domId],
  );
  const panelId = domId(PAGE_DOM_IDS.tabPanel);
  const sideId = domId(PAGE_DOM_IDS.sideDetails);
  const similar = similarSection(queryClient, { entity, recordId: id });
  const { visit, open, hrefOf } = usePageLinks({
    entity,
    recordId: id,
    page,
    surface,
    extra: similar ? SIMILAR : undefined,
    allTarget: owner ? panelId : undefined,
    workspace: workspaceRef,
    domId,
    anchorOf,
  });

  const pageTargets = useMemo(() => ({ hrefOf, open }), [hrefOf, open]);

  const [adding, setAdding] = useState<{ id: string; seq: number } | null>(
    null,
  );
  const { widened, widen, openFull } = useWidenedSections(visit, open);
  const onAdding = useCallback(
    () => setAdding((previous) => previous && { ...previous, seq: 0 }),
    [],
  );
  const {
    detailActions,
    inspectorActions,
    dialogs: actionDialogs,
  } = useEntityActions(entity);
  const registeredActions =
    surface === "inspector" ? inspectorActions : detailActions;
  const sectionActions = sectionActionsFor(entity);
  const [view, setView] = useState(OVERVIEW);
  const [folds, setFolds] = useState<Readonly<Record<string, boolean>>>({});
  const {
    loadOf,
    watches,
    failureOf,
    reportSectionLoad,
    context: loadsContext,
  } = usePageLoads({
    entity,
    record,
    page,
    surface,
    quality,
    operations,
    isOpen: (sectionId) =>
      view === ALL ||
      view === sectionId ||
      (purchase && purchaseSectionTabs(sectionId)?.includes(view)) ||
      (visit.kind === "full" && visit.id === sectionId) ||
      folds[sectionId] === true,
  });
  usePublishPageLoads(owner ? loadsContext : null);
  const presentation = negotiatedDetail(record, surface);
  if (!presentation) {
    throw new Error(
      `Missing DetailPresentation for ${entity} on ${surface} surface`,
    );
  }
  const plan = planDetailPage({
    page,
    surface,
    presentation,
    loadOf,
    can: (action) =>
      resolvePageActionAllowed({
        action,
        entity,
        record,
        onEdit,
        registeredActions,
        sectionActions,
      }),
    applies: (sectionId) =>
      detailSlotsFor(entity)?.[sectionId]?.applies?.(
        record as never,
        opening,
      ) !== false,
    opening,
    reveal: "id" in visit ? visit.id : (adding?.id ?? undefined),
  });

  const fullViews = new Map(
    [...plan.tabs, ...plan.moreTabs].map((section) => [section.id, section]),
  );
  const tabs = owner
    ? buildRecordTabs(plan, fullViews, view, purchase, checkCount)
    : [];
  // Until counts say a section overflows, its full view is the overview.
  const drawable =
    view === ALL ||
    view === SIMILAR ||
    view === OVERVIEW ||
    fullViews.has(view) ||
    (owner && storyViews.has(view));
  const requested = "id" in visit ? visit.id : undefined;
  const wanted = wantedViewForVisit({
    visit,
    view,
    hash,
    owner,
    purchase,
    storyViews,
    fullViews,
    plan,
    drawable,
  });
  if (wanted !== view) setView(wanted);

  // The side column's folds, opened by a link that lands inside them.
  const [machineryOpen, setMachineryOpen] = useState<boolean | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  useVisitFoldSync(visit, plan, setMachineryOpen, setDetailsOpen, setFolds);

  const onAdd = (item: Extract<MoreItem, { kind: "add" }>) =>
    executePageAddAction({
      item,
      record,
      onEdit,
      registeredActions,
      onOpenSection: (sectionId) => open(sectionId),
      onTriggerCreate: (sectionId) =>
        setAdding((previous) => ({
          id: sectionId,
          seq: (previous?.seq ?? 0) + 1,
        })),
      onIncludeDescendants: (sectionId) => widen(sectionId, true),
    });
  const reportLoaders = useMemo(
    () =>
      Object.fromEntries(
        page.sections.map(({ id: key }) => {
          const reportAs = (full: boolean) => (load: SectionLoadReport) =>
            reportSectionLoad(key, load, full);
          return [key, { overview: reportAs(false), full: reportAs(true) }];
        }),
      ),
    [page.sections, reportSectionLoad],
  );
  const sectionById = useMemo(
    () => new Map(page.sections.map((section) => [section.id, section])),
    [page.sections],
  );
  /**
   * Which sections stay mounted while closed or hidden. Every other one mounts,
   * and reads, when it is opened.
   */
  const keeps = (section: ResolvedSection) =>
    (section.body.kind === "custom" && section.body.workflow) ||
    section.selfReporting ||
    watches(section);
  const foldOf = (key: string, full: boolean) => {
    const section = sectionById.get(key);
    const target = plan.linkTargets[key];
    // A tab-only section never folds.
    if (!section || !target?.folded) return undefined;
    return {
      open: folds[key] ?? false,
      onOpenChange: (next: boolean) =>
        setFolds((previous) => ({ ...previous, [key]: next })),
      keepMounted: keeps(section),
      pinned: full,
    };
  };
  const draw = (
    { section, full, hidden }: DrawnSection,
    place: "main" | "side",
  ) => (
    <PageSection
      key={section.id}
      entity={entity}
      record={record}
      page={page}
      surface={surface}
      section={section}
      place={place}
      operations={operations}
      domId={domId(section.id)}
      opening={opening}
      anchor={domId}
      solo={view === section.id}
      hidden={hidden}
      fold={foldOf(section.id, full)}
      failure={failureOf(section.retry)}
      reportLoad={reportLoaders[section.id]?.[full ? "full" : "overview"]}
      adding={adding?.id === section.id ? adding.seq : 0}
      onAdding={onAdding}
      descendants={{
        included: widened[section.id] ?? false,
        setIncluded: (include) => widen(section.id, include),
      }}
      onOpenAll={() => openFull(section.id)}
    />
  );

  const placed = placeSections({
    plan,
    sections: sectionById,
    view,
    keeps,
    purchase,
    expandedSection: purchase && visit.kind === "full" ? visit.id : undefined,
  });
  const hasShipments = hasLoadedShipments(purchase, loadOf);
  const figures = plan.side.flatMap(({ id: key, title, body }) =>
    body.kind === "figures" ? [{ id: key, title, figures: body.figures }] : [],
  );
  const phoneFacts = allotPhoneFacts(
    placed.side.map(({ section, hidden }) =>
      hidden
        ? 0
        : countSectionRecordedFacts(queryClient, entity, record, section),
    ),
  );
  const sideSections = placed.side.map((drawn, index) => (
    <div
      key={drawn.section.id}
      className="record-page-side-item"
      data-phone-facts={phoneFacts[index]}
    >
      {draw(drawn, "side")}
    </div>
  ));

  // A check drawn beside its evidence is not repeated under Gaps. A section
  // that may draw nothing, or sits folded or out of view, does not count.
  const gapsShown = computeGapsShown({
    page,
    surface,
    placed,
    foldOf,
    entity,
    record,
    opening,
  });

  const [hosted] = useState(isHosted);
  const fine = useFineDesktop(hosted);
  const cursor = useRecordKeys(workspaceRef, owner && fine);
  const targets = useKeyTargets(workspaceRef);
  const titleGone = useTitleGone(titleRef, owner && !hosted);
  const [activeId] = useActiveSection(mainRef);
  const current = sectionTitled(placed.main, activeId, domId);
  const summary = owner ? aiSummaryOf(queryClient, entity, record) : null;

  return (
    <PageLoadsProvider value={loadsContext}>
      <PageTargetProvider value={pageTargets}>
        <div
          ref={workspaceRef}
          data-record-workspace
          data-record-entity={entity}
          data-record-page-body={surface}
          className="record-workspace record-page @container/record"
        >
          <RecordPageHeader
            entity={entity}
            record={record}
            quality={quality}
            owner={owner}
            hosted={hosted}
            titleGone={titleGone}
            titleRef={titleRef}
            compact={compact}
            current={current}
            identity={identity}
            onOpenChecklist={() => openFull(CHECKLIST_TAB)}
          />
          <PageNoticeProvider value={noticeHost}>
            <div className="record-page-columns">
              <div ref={setNoticeHost} className="record-page-notices" />
              <RecordPageSideRail
                entity={entity}
                record={record}
                purchase={purchase}
                view={view}
                requested={requested}
                plan={plan}
                figures={figures}
                sideSections={sideSections}
                sideId={sideId}
                domId={domId}
                loadOf={loadOf}
                failureOf={failureOf}
                open={open}
                gapsShown={gapsShown}
                machineryOpen={machineryOpen}
                onMachineryOpenChange={setMachineryOpen}
                detailsOpen={detailsOpen}
                onToggleDetails={() => setDetailsOpen((value) => !value)}
              />
              <RecordPageMainPanel
                entity={entity}
                record={record}
                quality={quality}
                owner={owner}
                purchase={purchase}
                mainRef={mainRef}
                tabs={tabs}
                view={view}
                tabId={tabId}
                panelId={panelId}
                domId={domId}
                fullViews={fullViews}
                storyViews={storyViews}
                plan={plan}
                similar={similar}
                summary={summary}
                hasShipments={hasShipments}
                placedMain={placed.main}
                isDebugEnabled={isDebugEnabled}
                open={open}
                openFull={openFull}
                onAdd={onAdd}
                drawMain={(section) => draw(section, "main")}
              />
            </div>
          </PageNoticeProvider>
          {owner ? (
            <HintLine
              cursor={cursor}
              current={current}
              needs={targets.needs}
              stepper={targets.stepper}
              editable={onEdit !== null}
            />
          ) : (
            <InspectorMore
              entity={entity}
              recordId={id}
              items={plan.more}
              onAdd={onAdd}
            />
          )}
          {actionDialogs}
        </div>
      </PageTargetProvider>
    </PageLoadsProvider>
  );
}
