import { dataQuality } from "@cubby/schemas/data-quality";
import { fieldEnvelopeFor } from "@cubby/schemas/field-envelope";
import {
  type PageSurface,
  type ResolvedRecordPage,
  sectionsOn,
} from "@cubby/schemas/record-page";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";

import { useEntityActions } from "~/entity/actions/entity-actions";
import {
  type CompositionLens,
  EntityProvenanceInspector,
} from "~/entity/components/entity-provenance/entity-provenance-inspector";
import { isProvenanceSupportedEntity } from "~/entity/components/entity-provenance/provenance-helpers";
import { EntityEditDialog } from "~/entity/editing/entity-edit-dialog";
import type { EditableEntity } from "~/entity/editing/types";
import { readRecordField } from "~/entity/entity-references";
import { entityMetadata } from "~/entity/metadata";
import { usePageDetailContext } from "~/entity/page/page";
import { formatInstant } from "~/lib/date-format";
import { useDebug } from "~/lib/hooks/use-debug";
import { useActiveSection } from "~/ui/data-ink/table/indexed-sections";
import {
  type DossierTab,
  DossierTabs,
  HintLine,
  isHosted,
  useFineDesktop,
  useKeyTargets,
  useRecordKeys,
  useTitleGone,
} from "~/ui/data-ink/table/record-chrome";
import { FactsAddProvider } from "~/ui/domain/facts";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import JsonRenderer from "~/ui/primitives/json-renderer";
import { SectionFrame } from "~/ui/surfaces/section-frame";

import type { DetailRecordOf, GenericDetailEntity } from "../detail-record";
import { fieldRecorded } from "../entity-record-fields";
import { OperatorSection } from "../operator-section";
import {
  type MoreItem,
  planDetailPage,
  type PlannedSection,
} from "../plan/plan-detail-page";
import {
  aiSummaryOf,
  RecordAiSummary,
  recordOpeningOf,
} from "../record-header";
import {
  RailNeeds,
  RecordGapsSection,
  RecordMachineryDetails,
  useMachineryAlert,
} from "../record-machinery-column";
import { RecordQualityProvider, useQualityAssessment } from "../record-quality";
import { similarBand } from "../record-relations";
import { isTracedEntity } from "../record-trace-strip";
import { sectionActionsFor } from "../section-actions";
import { executePageAddAction, resolvePageActionAllowed } from "./page-actions";
import { PageFigures } from "./page-figures";
import { type PageVisit, TAB_PREFIX, usePageLinks } from "./page-links";
import { isPagedReportSlot, usePageLoads } from "./page-loads";
import { PageLoadsProvider } from "./page-loads-context";
import { InspectorMore, PageMoreMenu, SIMILAR } from "./page-more";
import type { PageOperations } from "./page-operations";
import { PageSection } from "./page-section";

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

export interface RecordPageBodyProps<E extends GenericDetailEntity> {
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
  const { entity, record, onEdit, surface } = props;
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
        <PageSheet key={record.id} {...props} page={page} />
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
  const queryClient = useQueryClient();
  const { id } = record;
  const headerShowsState =
    entityMetadata(queryClient, entity).summary.state !== null;
  const alert = useMachineryAlert(entity, record, {
    includeRecordState: !headerShowsState,
  });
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
        showState={!headerShowsState}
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
                className="outline-none"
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
            <div id={domId("operator")} tabIndex={-1} className="outline-none">
              <OperatorSection entity={entity} id={id} />
            </div>
          </>
        }
      />
    </SectionFrame>
  );
}

function hiddenSelfReportingSections(
  page: ResolvedRecordPage,
  plan: ReturnType<typeof planDetailPage>,
  surface: PageSurface,
  inMain: ReadonlySet<string>,
  inSide: ReadonlySet<string>,
  fullViews: ReadonlyMap<string, PlannedSection>,
  opening: "live" | "finished",
): PlannedSection[] {
  return page.sections.flatMap((section) => {
    if (
      !section.surfaces.includes(surface) ||
      section.body.kind !== "custom" ||
      plan.linkTargets[section.id]?.place !== "hidden" ||
      inMain.has(section.id) ||
      inSide.has(section.id) ||
      fullViews.has(section.id)
    ) {
      return [];
    }
    return [
      {
        id: section.id,
        title: section.title,
        state: "empty",
        body: section.body,
        retry: [],
        count: null,
        rows: section.limit,
        viewAll: null,
        folded: false,
        emptyActions: [],
        opening: section.body.workflow ? opening : null,
      },
    ];
  });
}

function resolveViewForVisit(
  visit: PageVisit,
  current: string,
  fullViews: ReadonlyMap<string, PlannedSection>,
  plan: ReturnType<typeof planDetailPage>,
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

function buildDossierTabs(
  plan: ReturnType<typeof planDetailPage>,
  fullViews: ReadonlyMap<string, PlannedSection>,
  view: string,
): DossierTab[] {
  const tabs: DossierTab[] = [
    { id: OVERVIEW, label: "Overview" },
    ...plan.tabs.map((section) => ({
      id: section.id,
      label: section.title,
      count: section.count ?? undefined,
    })),
  ];
  // What More opened joins the strip while it is open.
  if (!tabs.some((tab) => tab.id === view)) {
    const section = fullViews.get(view);
    tabs.push(
      section
        ? {
            id: view,
            label: section.title,
            count: section.count ?? undefined,
          }
        : { id: view, label: view === ALL ? "All sections" : "Similar" },
    );
  }
  return tabs;
}

/** Sections whose loader reports its own state must stay mounted when folded. */
function isSelfReportingSection(section: {
  body: PlannedSection["body"];
}): boolean {
  return (
    section.body.kind === "custom" ||
    section.body.kind === "relation" ||
    (section.body.kind === "report" &&
      isPagedReportSlot(section.body.report as never))
  );
}

/** Decide which main-column / tab-only / hidden-self-reporting sections mount. */
function collectMainSections(
  planMain: readonly PlannedSection[],
  fullViews: Map<string, PlannedSection>,
  hiddenSelfReporting: readonly PlannedSection[],
  inMain: Set<string>,
  view: string,
): Array<{ section: PlannedSection; solo: boolean; hidden: boolean }> {
  const hiddenIds = new Set(hiddenSelfReporting.map((section) => section.id));
  const candidates = [
    ...planMain,
    ...[...fullViews.values()].filter((section) => !inMain.has(section.id)),
    ...hiddenSelfReporting,
  ];
  const entries: Array<{
    section: PlannedSection;
    solo: boolean;
    hidden: boolean;
  }> = [];
  for (const section of candidates) {
    const isHiddenSelf = hiddenIds.has(section.id);
    const full = !isHiddenSelf && (view === ALL || view === section.id);
    const shown =
      !isHiddenSelf && (full || (view === OVERVIEW && inMain.has(section.id)));
    const keepWorkflow =
      section.body.kind === "custom" && section.body.workflow;
    if (!shown && !isHiddenSelf && !inMain.has(section.id) && !keepWorkflow)
      continue;
    entries.push({
      section: full
        ? (fullViews.get(section.id) ?? {
            ...section,
            rows: null,
            viewAll: null,
            folded: false,
          })
        : section,
      solo: view === section.id,
      hidden: !shown,
    });
  }
  return entries;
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
  const { id } = record;
  const workspaceRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLDivElement>(null);
  const assessment = useQualityAssessment();
  const quality = readRecordField(record, "dataQuality", dataQuality.nullish());

  // An inspector may sit on the page of the same record.
  const domId = useCallback(
    (section: string) => (owner ? section : `inspector-${id}-${section}`),
    [id, owner],
  );
  const anchorOf = (hash: string): PageVisit | null => {
    const check = assessment?.all.find(
      (candidate) => assessment.anchor(candidate) === hash,
    );
    if (!assessment || !check) return null;
    if (!assessment.checks.includes(check))
      return { kind: check.state === "gap" ? "gaps" : "machinery" };
    const section = page.quality[check.check]?.[surface];
    return section ? { kind: "section", id: section } : null;
  };
  const tabId = useCallback((tab: string) => domId(`tab-${tab}`), [domId]);
  const panelId = domId("tabpanel");
  const similar = similarBand(queryClient, { entity, recordId: id });
  const { visit, open } = usePageLinks({
    page,
    surface,
    extra: similar ? SIMILAR : undefined,
    allTarget: owner ? panelId : undefined,
    workspace: workspaceRef,
    domId,
    anchorOf,
  });

  const [adding, setAdding] = useState<{ id: string; seq: number } | null>(
    null,
  );
  const [descendantsTrigger, setDescendantsTrigger] = useState<{
    id: string;
    seq: number;
  } | null>(null);
  const [creatingEntity, setCreatingEntity] = useState<EditableEntity | null>(
    null,
  );
  const {
    detailActions,
    inspectorActions,
    dialogs: actionDialogs,
  } = useEntityActions(entity);
  const registeredActions =
    surface === "inspector" ? inspectorActions : detailActions;
  const sectionActions = sectionActionsFor(entity);
  const {
    loadOf,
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
  });
  const plan = planDetailPage({
    page,
    surface,
    loadOf,
    can: (action) =>
      resolvePageActionAllowed({
        action,
        entity,
        record,
        pageActions: page.actions,
        onEdit,
        registeredActions,
        sectionActions,
      }),
    opening,
    reveal: "id" in visit ? visit.id : (adding?.id ?? undefined),
  });

  const fullViews = new Map(
    [...plan.tabs, ...plan.moreTabs].map((section) => [section.id, section]),
  );
  const [view, setView] = useState(OVERVIEW);
  // Until counts say a section overflows, its full view is the overview.
  const drawable =
    view === OVERVIEW ||
    view === ALL ||
    view === SIMILAR ||
    fullViews.has(view);
  const wanted =
    resolveViewForVisit(visit, view, fullViews, plan) ??
    (drawable ? view : OVERVIEW);
  if (wanted !== view) setView(wanted);

  // The side column's folds, opened by a link that lands inside them.
  const [machineryOpen, setMachineryOpen] = useState<boolean | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [folds, setFolds] = useState<Readonly<Record<string, boolean>>>({});
  const [followed, setFollowed] = useState<PageVisit | null>(null);
  if (visit !== followed) {
    setFollowed(visit);
    if (visit.kind === "machinery") setMachineryOpen(true);
    const target = "id" in visit ? plan.linkTargets[visit.id] : undefined;
    if (
      visit.kind === "machinery" ||
      visit.kind === "gaps" ||
      target?.place === "side"
    )
      setDetailsOpen(true);
    if ("id" in visit && target?.folded)
      setFolds((previous) => ({ ...previous, [visit.id]: true }));
  }

  const onAdd = (item: Extract<MoreItem, { kind: "add" }>) =>
    executePageAddAction({
      item,
      sections: page.sections,
      record,
      onEdit,
      registeredActions,
      onOpenSection: (sectionId) => open(sectionId),
      onTriggerRelationCreate: (sectionId) =>
        setAdding((previous) => ({
          id: sectionId,
          seq: (previous?.seq ?? 0) + 1,
        })),
      onTriggerDescendants: (sectionId) =>
        setDescendantsTrigger((previous) => ({
          id: sectionId,
          seq: (previous?.seq ?? 0) + 1,
        })),
      onCreateEntity: setCreatingEntity,
    });
  const reportLoaders = useMemo(
    () =>
      Object.fromEntries(
        page.sections.map((section) => [
          section.id,
          (load: Parameters<typeof reportSectionLoad>[1]) =>
            reportSectionLoad(section.id, load),
        ]),
      ),
    [page.sections, reportSectionLoad],
  );
  const draw = (
    section: PlannedSection,
    place: "main" | "side",
    { solo = false, hidden = false } = {},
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
      solo={solo}
      hidden={hidden}
      fold={
        section.folded
          ? {
              open: folds[section.id] ?? false,
              onOpenChange: (next) =>
                setFolds((previous) => ({ ...previous, [section.id]: next })),
              keepMounted: isSelfReportingSection(section),
            }
          : undefined
      }
      failure={failureOf(section.retry)}
      reportLoad={reportLoaders[section.id]}
      adding={adding?.id === section.id ? adding.seq : 0}
      descendantsTrigger={
        descendantsTrigger?.id === section.id ? descendantsTrigger.seq : 0
      }
      onOpenAll={() => open(`${TAB_PREFIX}${section.id}`)}
    />
  );

  const inMain = new Set(plan.main.map((section) => section.id));
  const inSide = new Set(plan.side.map((section) => section.id));
  // Hidden custom sections stay mounted so their loaders can report state transitions
  // (e.g. pending -> ready or refetch error) without vanishing permanently.
  const hiddenSelfReporting = hiddenSelfReportingSections(
    page,
    plan,
    surface,
    inMain,
    inSide,
    fullViews,
    opening,
  );
  // A section with its own view is the same instance wherever it is drawn.
  const mainSections = collectMainSections(
    plan.main,
    fullViews,
    hiddenSelfReporting,
    inMain,
    view,
  ).map(({ section, solo, hidden }) => draw(section, "main", { solo, hidden }));
  const drawnInMain = (section: PlannedSection) =>
    fullViews.has(section.id) && (view === ALL || view === section.id);

  const figures = plan.side.flatMap(({ id: key, title, body }) =>
    body.kind === "figures" ? [{ id: key, title, figures: body.figures }] : [],
  );
  const recordedFacts = (section: PlannedSection) =>
    countSectionRecordedFacts(queryClient, entity, record, section);
  const besideMain = plan.side.filter(
    (section) => section.body.kind !== "figures" && !drawnInMain(section),
  );
  const phoneFacts = allotPhoneFacts(besideMain.map(recordedFacts));
  const sideSections = besideMain.map((section, index) => (
    <div
      key={section.id}
      className="record-page-side-item"
      data-phone-facts={phoneFacts[index]}
    >
      {draw(section, "side")}
    </div>
  ));

  const tabs = buildDossierTabs(plan, fullViews, view);

  const fine = useFineDesktop();
  const [hosted] = useState(isHosted);
  const cursor = useRecordKeys(workspaceRef, owner && fine);
  const targets = useKeyTargets(workspaceRef);
  const titleGone = useTitleGone(titleRef, owner && !hosted);
  const [activeId] = useActiveSection(mainRef);
  const current = page.sections.find(
    (section) => domId(section.id) === activeId,
  )?.title;
  const summary = owner ? aiSummaryOf(queryClient, entity, record) : null;

  return (
    <PageLoadsProvider value={loadsContext}>
      <div
        ref={workspaceRef}
        data-record-workspace
        data-record-page-body={surface}
        className="record-workspace record-page @container/record"
      >
        {owner && !hosted ? (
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
        {owner && identity != null ? (
          <div ref={titleRef} className="record-title">
            {identity}
          </div>
        ) : null}
        <div className="record-page-columns">
          <aside
            aria-label="Record details"
            className="record-page-side"
            data-collapsed={detailsOpen ? undefined : ""}
          >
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
            <div className="record-page-side-block">
              <RailNeeds entity={entity} record={record} />
            </div>
            <div id={domId("side-details")} className="contents">
              {sideSections}
              <div
                className="record-page-side-block"
                data-phone-facts={0}
                data-side-gaps
              >
                <RecordGapsSection />
              </div>
              <div className="record-page-side-item" data-phone-facts={0}>
                <MachineryFold
                  entity={entity}
                  record={record}
                  domId={domId}
                  open={machineryOpen}
                  onOpenChange={setMachineryOpen}
                  onOpenTrace={() => open("provenance")}
                />
              </div>
            </div>
            <button
              type="button"
              className="record-page-details-toggle"
              aria-expanded={detailsOpen}
              aria-controls={domId("side-details")}
              onClick={() => setDetailsOpen((value) => !value)}
            >
              <ChevronRightIcon aria-hidden className="size-3" />
              {detailsOpen ? "Fewer details" : "All details"}
            </button>
          </aside>
          <div ref={mainRef} className="record-page-main">
            {owner ? (
              <div className="record-tabs-slot record-page-tabs">
                <DossierTabs
                  tabs={tabs}
                  active={view}
                  tabId={tabId}
                  panelId={panelId}
                  onSelect={(tab, how) =>
                    open(fullViews.has(tab) ? `${TAB_PREFIX}${tab}` : tab, {
                      focus: false,
                      replace: how === "keys",
                    })
                  }
                />
                <PageMoreMenu
                  entity={entity}
                  recordId={id}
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
              {mainSections}
              {similar && (view === SIMILAR || view === ALL) ? (
                <SectionFrame id={domId(SIMILAR)} title={similar.title}>
                  {similar.content}
                </SectionFrame>
              ) : null}
              {isDebugEnabled ? (
                <SectionFrame title="Raw details">
                  <JsonRenderer input={record} pretty />
                </SectionFrame>
              ) : null}
            </div>
          </div>
        </div>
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
        {creatingEntity ? (
          <EntityEditDialog
            open
            onOpenChange={(next) => {
              if (!next) setCreatingEntity(null);
            }}
            request={
              {
                entity: creatingEntity,
                operation: "create",
                intent: "full",
              } as never
            }
          />
        ) : null}
      </div>
    </PageLoadsProvider>
  );
}
