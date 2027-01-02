import { reportSlot } from "@cubby/schemas/entity-report-slots";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { ENTITY_TIMELINE_DEFAULT_PAGE_SIZE } from "@cubby/schemas/entity-timeline";
import { fieldEnvelopeFor } from "@cubby/schemas/field-envelope";
import type {
  PageSurface,
  ResolvedRecordPage,
} from "@cubby/schemas/record-page";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, Suspense, useEffect, useMemo, useState } from "react";

import {
  EntityEditDialog,
  type EntityEditDialogRequest,
} from "~/entity/editing/entity-edit-dialog";
import type { EditableEntity } from "~/entity/editing/types";
import { browserEntityDetailLink } from "~/entity/entity-identity";
import { entityTimelineFor } from "~/entity/entity-timeline";
import { WhyValue } from "~/entity/fields/explanation/why-value";
import type { TimelineEntity } from "~/entity/generated/entity-timelines.gen";
import { entityMetadata } from "~/entity/metadata";
import { supportsEntityGraph } from "~/entity/relationships/entity-relations";
import { formatPlainDate } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { DocumentViewerList } from "~/ui/domain/document-viewer-list";
import { FactsDensityProvider } from "~/ui/domain/facts";
import { AddIcon } from "~/ui/icons/add.gen";
import { Button } from "~/ui/primitives/button";
import { LoadingLine } from "~/ui/primitives/loading-line";
import {
  SectionFrame,
  type SectionFrameProps,
} from "~/ui/surfaces/section-frame";

import { EntityTimeline } from "../../timeline/entity-timeline";
import { DetailActivity } from "../detail-activity";
import type { DetailRecordOf, GenericDetailEntity } from "../detail-record";
import {
  type CustomSectionPlace,
  type DetailSlot,
  type DetailSlotComponent,
  type SectionLoadReport,
  detailSlotsFor,
} from "../detail-slots";
import { EntityRecordFields, fieldRecorded } from "../entity-record-fields";
import {
  EntityRelationTable,
  planRelationSection,
  relationCreateRequest,
  resolveCreateSeed,
} from "../entity-relation-table";
import { detailFiles } from "../generic-entity-summary";
import { overviewRows, type PlannedSection } from "../plan/plan-detail-page";
import { photosContent, PhotoStrip, WhyThisCover } from "../record-photos";
import { QualityOwnedChecks, QualityStatedChecks } from "../record-quality";
import { GraphLink, RecordConnectedPills } from "../record-relations";
import { SpendFigure } from "../record-signals";
import { EntityReportSlot } from "../report-slot";
import { FoldedFactsSummary, FoldedReportSummary } from "./folded-summary";
import { HeldRows, SectionViewAllProvider } from "./held-rows";
import { createActionOf } from "./page-actions";
import { fullViewTarget } from "./page-links";
import { PageSectionReporterProvider } from "./page-loads-context";
import type { PageOperations } from "./page-operations";

/** Bodies that draw their own loading rows while the section still counts. */
const LOADS_ITSELF: ReadonlySet<string> = new Set([
  "relation",
  "custom",
  "report",
  "timeline",
  "activity",
]);

interface PageSectionProps<E extends GenericDetailEntity> {
  entity: E;
  record: DetailRecordOf<E>;
  page: ResolvedRecordPage;
  surface: PageSurface;
  section: PlannedSection;
  place: "main" | "side";
  operations: PageOperations;
  domId: string;
  /** Whether the work was under way when the page opened. */
  opening: CustomSectionPlace["opening"];
  /** DOM ids for parts inside a custom section. */
  anchor: CustomSectionPlace["anchor"];
  /** Alone in its own tab, so a table may fill the page. */
  solo?: boolean;
  hidden?: boolean;
  fold?: SectionFrameProps["fold"];
  failure: { error: unknown; onRetry: () => void } | null;
  /** Reports self-loaded section state (custom sections, uncounted relations, paged reports). */
  reportLoad?: (load: SectionLoadReport) => void;
  /** Above 0 when More's Add asked this section to open its create dialog. */
  adding: number;
  /** The dialog opened, so mounting this section again must not reopen it. */
  onAdding: () => void;
  /** Whether a relation section also lists deeper levels; its overview and its tab share it. */
  descendants: { included: boolean; setIncluded: (include: boolean) => void };
  onOpenAll: () => void;
}

function Command({
  children,
  onClick,
  pressed,
  label,
}: {
  children: ReactNode;
  onClick: () => void;
  pressed?: boolean;
  label?: string;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      aria-label={label}
      aria-pressed={pressed}
      onClick={onClick}
      className="text-xs text-link aria-pressed:bg-well aria-pressed:text-foreground"
    >
      {children}
    </Button>
  );
}

/**
 * The one Add a section has. The planner lists the create action only for a
 * member allowed it, so the heading, an empty or revealed section and More all
 * offer the same thing or nothing.
 */
function SectionAdd({
  section,
  request,
  text = "Add",
  label,
  adding,
  onAdding,
}: Pick<
  PageSectionProps<GenericDetailEntity>,
  "section" | "adding" | "onAdding"
> & {
  request: EntityEditDialogRequest | null;
  text?: string;
  label: string;
}) {
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    if (adding === 0) return;
    setCreating(true);
    onAdding();
  }, [adding, onAdding]);
  if (
    request === null ||
    createActionOf(section.emptyActions) !== `create:${request.entity}`
  )
    return null;
  return (
    <>
      <Command label={label} onClick={() => setCreating(true)}>
        <AddIcon aria-hidden />
        {text}
      </Command>
      <EntityEditDialog
        open={creating}
        onOpenChange={setCreating}
        request={request}
      />
    </>
  );
}

/** The rest of a section: its own tab, or the full page from an inspector. */
function ViewAll<E extends GenericDetailEntity>({
  entity,
  record,
  section,
  descendants,
  onOpenAll,
  text = section.body.kind === "photos" ? "Show all" : "View all",
}: Pick<
  PageSectionProps<E>,
  "entity" | "record" | "section" | "descendants" | "onOpenAll"
> & { text?: string }) {
  if (section.viewAll === null) return null;
  const label = `${text} ${section.title.toLocaleLowerCase()}`;
  return section.viewAll === "tab" ? (
    <Command onClick={onOpenAll} label={label}>
      {text}
    </Command>
  ) : (
    <Button
      variant="ghost"
      size="xs"
      nativeButton={false}
      className="text-xs text-link"
      render={
        <Link
          {...browserEntityDetailLink(entity, record.id)}
          hash={fullViewTarget(section.id, descendants.included)}
          aria-label={label}
        />
      }
    >
      {text}
    </Button>
  );
}

type RelationSectionBody = Extract<
  PlannedSection["body"],
  { kind: "relation" }
>;

/** A direct relation: its rows here, the rest behind View all. */
function RelationPageSection<E extends GenericDetailEntity>(
  props: PageSectionProps<E> & { body: RelationSectionBody },
) {
  const {
    entity,
    record,
    section,
    body,
    operations,
    solo,
    adding,
    onAdding,
    descendants,
  } = props;
  const queryClient = useQueryClient();
  const { id, rows, count } = section;
  // A fact that does not apply, such as stock on a service, has no row.
  const contextFields = body.contextFields.filter((key) => {
    const field = entityMetadata(queryClient, entity).fields.fields.find(
      (candidate) => candidate.key === key,
    );
    return field !== undefined && fieldRecorded(entity, record, field);
  });
  const plan = useMemo(() => {
    const declared = planRelationSection(queryClient, entity, {
      id,
      relation: body.relation,
      plan: body.plan,
    });
    return { ...declared, limit: null };
  }, [body.plan, body.relation, entity, id, queryClient]);
  return (
    <Frame
      {...props}
      actions={
        <>
          {plan.subtree !== null && !solo ? (
            <Command
              pressed={descendants.included}
              onClick={() => descendants.setIncluded(!descendants.included)}
            >
              Include descendants
            </Command>
          ) : null}
          <SectionAdd
            section={section}
            request={relationCreateRequest(plan, record)}
            text={body.createLabel}
            label={
              body.createLabel ?? `Add ${section.title.toLocaleLowerCase()}`
            }
            adding={adding}
            onAdding={onAdding}
          />
          <ViewAll {...props} />
        </>
      }
    >
      {contextFields.length > 0 ? (
        <EntityRecordFields
          entity={entity}
          record={record}
          fields={contextFields}
        />
      ) : null}
      <EntityRelationTable
        fillViewport={solo}
        plan={plan}
        recordId={record.id}
        title={section.title}
        overviewLimit={rows}
        purchaseReceipt={
          entity === "purchase" && id === "expenses" ? record : undefined
        }
        expectedRows={
          count === null ? undefined : (overviewRows(rows, count) ?? count)
        }
        descendants={descendants}
        declaredOnly
        operations={operations.list}
        emptyLabel={body.empty ?? "None yet."}
      />
    </Frame>
  );
}

/** The frame every section shares: heading, count, checks, load state. */
function Frame<E extends GenericDetailEntity>(
  props: PageSectionProps<E> & {
    untitled?: boolean;
    statedChecks?: readonly string[];
    summary?: ReactNode;
    actions?: ReactNode;
    children: ReactNode;
  },
) {
  const {
    section,
    place,
    page,
    surface,
    domId,
    hidden,
    fold,
    failure,
    reportLoad,
    untitled = false,
    statedChecks,
    summary,
    actions,
    children,
  } = props;
  const { id, state, body, count } = section;
  const [total, setTotal] = useState<string>();
  const reporter = useMemo(
    () =>
      reportLoad
        ? {
            sectionId: id,
            reportLoad,
            handledFailure: failure !== null,
            reportTotal: setTotal,
          }
        : null,
    [failure, id, reportLoad],
  );
  const checks = useMemo(
    () =>
      Object.entries(page.quality).flatMap(([check, owner]) =>
        owner[surface] === id ? [check] : [],
      ),
    [id, page.quality, surface],
  );
  // Fact rows carry their own checks.
  const rows = body.kind === "facts" || body.kind === "details";
  // A failed body stays mounted out of sight: it is what sees a retry work.
  // A custom body reads its own data, so only its count may have failed.
  const inner = (
    <>
      {rows ? null : (
        <QualityOwnedChecks checks={checks} stated={statedChecks} />
      )}
      {body.kind === "custom" ? (
        children
      ) : (
        <div className={state === "error" ? "hidden" : "contents"}>
          {children}
        </div>
      )}
    </>
  );
  return (
    <SectionFrame
      id={domId}
      title={section.title}
      place={place}
      count={
        count === null || count === 0
          ? null
          : [formatCount(count), total].filter(Boolean).join(" · ")
      }
      summary={summary}
      actions={actions}
      loading={state === "pending" && !LOADS_ITSELF.has(body.kind)}
      failure={failure}
      fold={fold}
      hidden={hidden}
      // The connected pills name and count themselves.
      untitled={untitled || (body.kind === "connected" && state === "ready")}
    >
      <SectionViewAllProvider
        value={(text) => <ViewAll {...props} text={text} />}
      >
        {reporter ? (
          <PageSectionReporterProvider value={reporter}>
            {inner}
          </PageSectionReporterProvider>
        ) : (
          inner
        )}
      </SectionViewAllProvider>
    </SectionFrame>
  );
}

const EMPTY = (
  <p className="text-sm text-muted-foreground">Nothing recorded yet.</p>
);

const isFoldedClosed = (fold: SectionFrameProps["fold"]) =>
  fold !== undefined && !fold.pinned && !fold.open;

function VisibleCustomSection<E extends GenericDetailEntity>({
  useVisible,
  record,
  opening,
  children,
}: {
  useVisible: NonNullable<DetailSlot<never>["useVisible"]>;
  record: DetailRecordOf<E>;
  opening: CustomSectionPlace["opening"];
  children: ReactNode;
}) {
  return useVisible(record as never, opening) ? children : null;
}

function CustomPageSection<E extends GenericDetailEntity>(
  props: PageSectionProps<E> & { explains: string | null },
) {
  const { entity, record, section, explains, onOpenAll, reportLoad } = props;
  const { adding, onAdding } = props;
  const { surface, opening, anchor } = props;
  // SAFETY: `detailSlotsFor` hands back this entity's own slots, each typed
  // against the record this page received.
  const slot = detailSlotsFor(entity)?.[section.id];
  if (slot === undefined)
    throw new Error(`${entity}.${section.id} has no web component`);
  const { rows } = section;
  const [summary, setSummary] = useState<string | null>(null);
  const place = useMemo(
    () => ({
      surface,
      rows,
      opening,
      anchor,
      onOpenAll,
      reportLoad: (load: SectionLoadReport) => {
        setSummary(load.summary ?? null);
        reportLoad?.(load);
      },
    }),
    [surface, rows, opening, anchor, onOpenAll, reportLoad],
  );
  if (slot.applies?.(record as never, opening) === false) return null;
  const Body = slot.component as unknown as DetailSlotComponent<E>;
  const HeaderAction = slot.headerAction as unknown as
    | DetailSlotComponent<E>
    | undefined;
  const create = slot.create?.(record as never);
  const content = (
    <Frame
      {...props}
      untitled={slot.untitled}
      statedChecks={slot.statedChecks}
      summary={isFoldedClosed(props.fold) ? summary : null}
      actions={
        <>
          {slot.statedChecks ? (
            <QualityStatedChecks stated={slot.statedChecks} />
          ) : null}
          {explains ? (
            <WhyValue
              entity={entity}
              id={record.id}
              field={explains}
              resolution={fieldEnvelopeFor(record, explains)}
              label={section.title}
            />
          ) : null}
          {HeaderAction ? (
            <Suspense fallback={null}>
              <HeaderAction record={record} place={place} />
            </Suspense>
          ) : null}
          {create ? (
            <SectionAdd
              section={section}
              request={create}
              text={slot.createLabel}
              label={
                slot.createLabel ??
                `Add ${entityRoster[create.entity].singular.toLocaleLowerCase()}`
              }
              adding={adding}
              onAdding={onAdding}
            />
          ) : null}
          <ViewAll {...props} />
        </>
      }
    >
      <Suspense fallback={<LoadingLine />}>
        <Body record={record} place={place} />
      </Suspense>
    </Frame>
  );
  if (slot.useVisible) {
    return (
      <VisibleCustomSection
        useVisible={slot.useVisible}
        record={record}
        opening={opening}
      >
        {content}
      </VisibleCustomSection>
    );
  }
  return content;
}

/** One-line summary for a folded timeline section, sharing the timeline's query cache. */
function FoldedTimelineSummary<E extends GenericDetailEntity>({
  entity,
  id,
  operations,
}: {
  entity: E;
  id: string;
  operations?: PageOperations["timeline"];
}) {
  // A closed fold reads nothing: it sums up what the page has already loaded.
  const query = useQuery({
    ...entityTimelineFor(
      // SAFETY: the compiler only admits a timeline section on an
      // entity with `capabilities.timeline`.
      entity as TimelineEntity,
      operations?.timeline,
    ).queryOptions({
      filters: {},
      window: { order: "desc", ids: [id] },
      pagination: {
        pageIndex: 0,
        pageSize: ENTITY_TIMELINE_DEFAULT_PAGE_SIZE,
      },
    }),
    enabled: false,
  });
  const data = query.data;
  if (!data) return null;
  const eventCount = data.groups.reduce(
    (sum, group) => sum + group.events.length,
    0,
  );
  const movementStat = data.stats.find((stat) => stat.key === "movements");
  const movementCount = movementStat ? Number(movementStat.value) : null;
  const count =
    movementCount !== null && Number.isFinite(movementCount)
      ? movementCount
      : eventCount;
  const countText =
    movementStat !== undefined
      ? countLabel(count, "movement")
      : countLabel(count, "event");
  const range =
    data.extent && count > 0
      ? data.extent.from === data.extent.to
        ? formatPlainDate(data.extent.from)
        : `${formatPlainDate(data.extent.from)} – ${formatPlainDate(data.extent.to)}`
      : null;
  const text =
    count === 0
      ? movementStat !== undefined
        ? "No movements recorded"
        : "No events recorded"
      : range
        ? `${countText} · ${range}`
        : countText;
  return text;
}

type ReportBody = Extract<PlannedSection["body"], { kind: "report" }>;

function reportCreateRequest(
  record: object,
  createSpec: ReportBody["create"],
): EntityEditDialogRequest | null {
  if (!createSpec) return null;
  // SAFETY: the entity compiler validates that `createSpec.entity` and
  // `createSpec.intent` match a declared create intent and seed keys.
  return {
    entity: createSpec.entity as EditableEntity,
    operation: "create",
    intent: createSpec.intent ?? "capture",
    seed: resolveCreateSeed(record, createSpec.seed),
  } as EntityEditDialogRequest;
}

function ReportPageSection<E extends GenericDetailEntity>(
  props: PageSectionProps<E> & { body: ReportBody },
) {
  const { entity, record, page, section, fold, body } = props;
  const { id } = record;
  const foldedClosed = isFoldedClosed(fold);
  const slot = reportSlot.parse(body.report);
  const createSpec = body.create;
  const createRequest = reportCreateRequest(record, createSpec);
  return (
    <Frame
      {...props}
      statedChecks={body.statedChecks}
      summary={
        foldedClosed ? (
          <FoldedReportSummary slot={slot}>
            {/* A section that loads on opening has no digest yet. */}
            <FoldedFactsSummary
              entity={entity}
              record={record}
              fields={
                page.sections.find(({ id: key }) => key === section.id)
                  ?.loadOnOpen?.summary ?? []
              }
              none={null}
            />
          </FoldedReportSummary>
        ) : null
      }
      actions={
        <>
          {body.statedChecks ? (
            <QualityStatedChecks stated={body.statedChecks} />
          ) : null}
          {body.explains ? (
            <WhyValue
              entity={entity}
              id={id}
              field={body.explains}
              resolution={fieldEnvelopeFor(record, body.explains)}
              label={section.title}
            />
          ) : null}
          {createRequest && createSpec ? (
            <SectionAdd
              section={section}
              request={createRequest}
              text={createSpec.label}
              label={
                createSpec.label ??
                `Add ${entityRoster[createSpec.entity as keyof typeof entityRoster].singular.toLocaleLowerCase()}`
              }
              adding={props.adding}
              onAdding={props.onAdding}
            />
          ) : null}
          <ViewAll {...props} />
        </>
      }
    >
      <EntityReportSlot
        slot={slot}
        id={id}
        record={record}
        entity={entity}
        raiseWarnings={body.raiseWarnings}
        limit={section.rows}
      />
    </Frame>
  );
}

/** Draws one planned section. Whether it shows, and how much, is decided. */
export function PageSection<E extends GenericDetailEntity>(
  props: PageSectionProps<E>,
) {
  const { entity, record, section, operations, place, fold } = props;
  const { body, state, rows } = section;
  const { id } = record;
  const foldedClosed = isFoldedClosed(fold);
  switch (body.kind) {
    case "figures":
      return null;
    case "relation":
      return <RelationPageSection {...props} body={body} />;
    case "custom":
      return <CustomPageSection {...props} explains={body.explains} />;
    case "facts":
    case "details":
      return (
        <Frame
          {...props}
          summary={
            foldedClosed ? (
              <FoldedFactsSummary
                entity={entity}
                record={record}
                fields={body.fields}
              />
            ) : null
          }
        >
          <FactsDensityProvider density="compact">
            <EntityRecordFields
              entity={entity}
              record={record}
              fields={body.fields}
              sectionTitle={section.title}
            />
          </FactsDensityProvider>
        </Frame>
      );
    case "report":
      return <ReportPageSection {...props} body={body} />;
    case "chart": {
      const part = (name: "figure" | "spark" | "context") => (
        <SpendFigure
          entity={entity}
          id={id}
          title={section.title}
          viewKey={body.view}
          part={name}
        />
      );
      return (
        <Frame {...props}>
          <div className="flex min-w-0 flex-wrap items-end gap-3">
            <span className="font-mono text-lg tabular-nums">
              {part("figure")}
            </span>
            {part("spark")}
            <span className="text-xs">{part("context")}</span>
          </div>
        </Frame>
      );
    }
    case "timeline":
      return (
        <Frame
          {...props}
          summary={
            foldedClosed ? (
              <FoldedTimelineSummary
                entity={entity}
                id={id}
                operations={operations.timeline}
              />
            ) : null
          }
        >
          <EntityTimeline
            // SAFETY: the compiler only admits a timeline section on an
            // entity with `capabilities.timeline`.
            entity={entity as never}
            ids={[id]}
            mode={body.mode}
            operations={operations.timeline}
          />
        </Frame>
      );
    case "connected":
      return (
        <Frame
          {...props}
          // The pills carry their own way to the graph; without them this does.
          actions={
            state !== "ready" && supportsEntityGraph(entity) ? (
              <GraphLink entity={entity} recordId={id} />
            ) : null
          }
        >
          {/* The page watches this read; the pills only draw what it found. */}
          {state === "ready" ? (
            <RecordConnectedPills
              entity={entity}
              recordId={id}
              allowedRelations={body.relations}
              allowedViews={body.views}
            />
          ) : (
            EMPTY
          )}
        </Frame>
      );
    case "photos": {
      const strip = place === "side";
      return (
        <Frame
          {...props}
          actions={
            <>
              {/* The full set explains its cover; a strip only when it is all there is. */}
              {strip && section.viewAll !== null ? null : (
                <WhyThisCover
                  entity={entity}
                  id={id}
                  explain={operations.imageChain}
                />
              )}
              <ViewAll {...props} />
            </>
          }
        >
          {strip && state === "ready" ? (
            <PhotoStrip
              entity={entity}
              record={record}
              limit={rows ?? 4}
              explainImageChain={operations.imageChain}
            />
          ) : (
            (photosContent({
              entity,
              record,
              explainImageChain: operations.imageChain,
            }) ?? EMPTY)
          )}
        </Frame>
      );
    }
    case "documents": {
      const { documents } = detailFiles(entity, record);
      const drawn = overviewRows(rows, documents.length);
      return (
        <Frame {...props} actions={<ViewAll {...props} />}>
          {documents.length > 0 ? (
            <>
              <DocumentViewerList
                documents={documents.slice(0, drawn ?? undefined)}
              />
              {drawn === null ? null : (
                <HeldRows drawn={drawn} total={documents.length} />
              )}
            </>
          ) : (
            EMPTY
          )}
        </Frame>
      );
    }
    case "activity":
      return (
        <Frame {...props}>
          {state === "empty" ? (
            EMPTY
          ) : (
            <DetailActivity entity={entity} id={id} />
          )}
        </Frame>
      );
    default: {
      const unreachable: never = body;
      return unreachable;
    }
  }
}
