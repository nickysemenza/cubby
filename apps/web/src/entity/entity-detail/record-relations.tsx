import type { ConnectedRecordsPreviewOutput } from "@cubby/schemas/connected-records";
import type { CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/definition";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { embeddableEntitySchema } from "@cubby/schemas/search";
import { ArrowRightIcon } from "@phosphor-icons/react/dist/csr/ArrowRight";
import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Fragment,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useState,
} from "react";

import { EntityDisplayImagesProvider } from "~/entity/entity-media/entity-display-images";
import { useEntityMetadata } from "~/entity/metadata";
import {
  ambiguousConnectionLabels,
  connectionRefs,
  ConnectionPaths,
  ConnectionRecordLink,
} from "~/entity/relationships/connection-paths";
import { supportsEntityGraph } from "~/entity/relationships/entity-relations";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { Picker } from "~/ui/combobox/picker";
import type { IndexedSection } from "~/ui/data-table/indexed-sections";
import { ErrorDisplay } from "~/ui/feedback/error-display";
import { Button } from "~/ui/primitives/button";
import { Skeleton } from "~/ui/primitives/skeleton";
import { RecordList, RecordRow } from "~/ui/records/record-list";

import type { GenericDetailEntity } from "./detail-record";
import {
  EntityRelationTable,
  type EntityRelationTableOperations,
  planRelationSection,
  type RelationSectionPlan,
  type RelationSummary,
  useRelationCreateDialog,
} from "./entity-relation-table";

const RelatednessRail = lazy(() =>
  import("~/entity/relatedness/relatedness-rail").then((module) => ({
    default: module.RelatednessRail,
  })),
);
const EntityRelations = lazy(() =>
  import("~/entity/relationships/entity-relations").then((module) => ({
    default: module.EntityRelations,
  })),
);

/** Rows each group previews; "All N →" opens the rest. */
const PREVIEW_ROWS = 3;

/** One compiled relation section of the record's declaration. */
type RecordRelationSection = Extract<
  CompiledEntityPresentation["detail"]["sections"][number],
  { kind: "relation" }
>;

export interface RecordRelationsProps {
  entity: GenericDetailEntity;
  recordId: string;
  /**
   * The record's web relation sections except the lead, in declared order.
   * Declared sections draw before derived ones.
   */
  relations: readonly RecordRelationSection[];
  /**
   * Relation keys the page already lists (the lead); their connected-records
   * views are not repeated.
   */
  listedRelations?: readonly string[];
  /** The page's batched relation counts; undefined is unknown and the group loads its rows. */
  relationCount?: (relation: string) => number | undefined;
  /** Test seams; production uses the generated operations. */
  operations?: {
    list?: EntityRelationTableOperations;
    connectedRecordsPreview?: typeof entityGraph.connectedRecordsPreview;
  };
}

type View = "list" | "map";
const VIEW_OPTIONS = [
  { value: "list", label: "List" },
  { value: "map", label: "Map" },
] as const;

type ConnectedView = ConnectedRecordsPreviewOutput["views"][number];

/** Each connected record once, in the first view that lists it. */
function dedupeConnected(views: readonly ConnectedView[]) {
  const seen = new Set<string>();
  return views.map((view) => ({
    ...view,
    items: view.items.filter((item) => {
      const key = `${item.target.entityKind}:${item.target.entityId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  }));
}

/**
 * The record page's one Relations band: declared relations, derived
 * relations, connected records reached through other records, then Similar.
 * Each group with records shows its count, money total, create action, first
 * rows and a link to all of them; groups with none fold into one
 * "Nothing in: …" line whose names keep their create action. Map swaps the
 * groups for the graph explorer.
 */
export function RecordRelations({
  entity,
  recordId,
  relations,
  listedRelations = [],
  relationCount,
  operations,
}: RecordRelationsProps) {
  const queryClient = useQueryClient();
  const metadata = useEntityMetadata(entity);
  const [view, setView] = useState<View>("list");
  const [resolved, setResolved] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const report = useCallback((relation: string, count: number) => {
    setResolved((current) =>
      current.get(relation) === count
        ? current
        : new Map(current).set(relation, count),
    );
  }, []);
  const planned = [
    ...relations.filter((section) => !section.derived),
    ...relations.filter((section) => section.derived),
  ].map((section) => ({
    section,
    plan: planRelationSection(queryClient, entity, section),
  }));
  const countOf = (relation: string) =>
    relationCount?.(relation) ?? resolved.get(relation);
  const shown = planned.filter(
    ({ section }) => countOf(section.relation) !== 0,
  );
  const emptyRelations = planned.filter(
    ({ section }) => countOf(section.relation) === 0,
  );

  const connectedQuery = useQuery(
    (
      operations?.connectedRecordsPreview ?? entityGraph.connectedRecordsPreview
    ).queryOptions({
      source: { entityKind: entity, entityId: recordId },
      limit: PREVIEW_ROWS,
    }),
  );
  const listed = new Set(
    [...listedRelations, ...relations.map((section) => section.relation)].map(
      (relation) => `relation:${relation}`,
    ),
  );
  const connected = dedupeConnected(
    (connectedQuery.data?.views ?? []).filter(
      (candidate) => !listed.has(candidate.viewKey),
    ),
  );
  const connectedFound = connected.filter((group) => group.totalCount > 0);
  const connectedEmpty = connected.filter((group) => group.totalCount === 0);

  const similar = embeddableEntitySchema.safeParse(entity);
  const hasSimilar =
    similar.success && metadata.descriptor.relatednessSignals.length > 0;
  const hasMap = supportsEntityGraph(entity);

  return (
    <div className="grid min-w-0 gap-4">
      {hasMap ? (
        <div className="flex justify-end">
          <Picker
            mode="segmented"
            label="Show relations as"
            options={VIEW_OPTIONS}
            value={view}
            onValueChange={(value) => setView(value === "map" ? "map" : "list")}
          />
        </div>
      ) : null}
      {view === "map" && hasMap ? (
        <Suspense fallback={<Skeleton className="h-64 w-full" />}>
          <EntityRelations
            entity={entity}
            sourceId={recordId}
            placement="detail"
          />
        </Suspense>
      ) : (
        <>
          {shown.map(({ section, plan }) => (
            <RelationGroup
              key={section.id}
              section={section}
              plan={plan}
              recordId={recordId}
              count={countOf(section.relation)}
              onCount={report}
              operations={operations?.list}
            />
          ))}
          {connectedQuery.isError ? (
            <ErrorDisplay
              title="connected records"
              error={connectedQuery.error}
              onRetry={() => void connectedQuery.refetch()}
            />
          ) : connectedQuery.isPending ? (
            <Skeleton className="h-16 w-full" />
          ) : (
            <EntityDisplayImagesProvider
              refs={connectedFound.flatMap((group) => [
                ...group.items.map((item) => item.target),
                ...connectionRefs(group.items),
              ])}
            >
              {connectedFound.map((group) => (
                <ConnectedGroup
                  key={group.viewKey}
                  group={group}
                  entity={entity}
                  recordId={recordId}
                />
              ))}
            </EntityDisplayImagesProvider>
          )}
          {hasSimilar && similar.success ? (
            <section aria-label="Similar" className="grid min-w-0 gap-2">
              <GroupHeading title="Similar" />
              <Suspense fallback={<Skeleton className="h-12 w-full" />}>
                <RelatednessRail entity={similar.data} id={recordId} />
              </Suspense>
            </section>
          ) : null}
          <NothingIn
            relations={emptyRelations}
            connected={connectedEmpty}
            recordId={recordId}
          />
        </>
      )}
    </div>
  );
}

function GroupHeading({
  title,
  count,
  total,
  action,
}: {
  title: string;
  count?: number;
  total?: number;
  action?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <h3 className="text-sm font-semibold">{title}</h3>
      {count !== undefined ? (
        <span className="text-xs text-muted-foreground tabular-nums">
          {formatCount(count)}
        </span>
      ) : null}
      {total !== undefined ? (
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {formatCurrency(total)}
        </span>
      ) : null}
      <span className="ml-auto">{action}</span>
    </div>
  );
}

function AllLink({
  count,
  search,
}: {
  count: number;
  search: { source: RelationSectionPlan["source"]; id: string; view: string };
}) {
  return (
    <Link
      to="/connections"
      search={{ ...search, mode: "records" }}
      className="inline-flex items-center gap-0.5 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
    >
      All {formatCount(count)}
      <ArrowRightIcon aria-hidden className="size-3" />
    </Link>
  );
}

function RelationGroup({
  section,
  plan,
  recordId,
  count,
  onCount,
  operations,
}: {
  section: RecordRelationSection;
  plan: RelationSectionPlan;
  recordId: string;
  count: number | undefined;
  onCount: (relation: string, count: number) => void;
  operations?: EntityRelationTableOperations;
}) {
  const [summary, setSummary] = useState<RelationSummary>();
  const onSummary = useCallback(
    (next: RelationSummary) => {
      setSummary(next);
      onCount(section.relation, next.count);
    },
    [onCount, section.relation],
  );
  const total = summary?.count ?? count;
  const { setCreating, dialog } = useRelationCreateDialog(plan, recordId);
  const { singular } = entityRoster[plan.target];
  return (
    <section
      id={section.id}
      aria-label={section.title}
      className="grid min-w-0 scroll-mt-16 gap-2"
    >
      <GroupHeading
        title={section.title}
        count={total}
        total={summary?.total}
        action={
          plan.seed !== null ? (
            <Button
              variant="ghost"
              size="sm"
              aria-label={
                section.createLabel ?? `New ${singular.toLocaleLowerCase()}`
              }
              onClick={() => setCreating(true)}
            >
              <PlusIcon />
              {section.createLabel ?? "Add"}
            </Button>
          ) : null
        }
      />
      <EntityRelationTable
        plan={{ ...plan, limit: PREVIEW_ROWS, pageSize: PREVIEW_ROWS }}
        recordId={recordId}
        title={section.title}
        expectedRows={count}
        emptyLabel={section.empty ?? undefined}
        onSummary={onSummary}
        operations={operations}
      />
      {total !== undefined && total > PREVIEW_ROWS ? (
        <AllLink
          count={total}
          search={{
            source: plan.source,
            id: recordId,
            view: `relation:${plan.relation}`,
          }}
        />
      ) : null}
      {dialog}
    </section>
  );
}

function ConnectedGroup({
  group,
  entity,
  recordId,
}: {
  group: ConnectedView;
  entity: GenericDetailEntity;
  recordId: string;
}) {
  const ambiguous = ambiguousConnectionLabels(
    group.items.map((item) => item.target),
  );
  return (
    <section aria-label={group.title} className="grid min-w-0 gap-2">
      <GroupHeading title={group.title} count={group.totalCount} />
      {group.items.length > 0 ? (
        <RecordList
          aria-label={group.title}
          columns={[{ id: "via", label: "Via" }]}
        >
          {group.items.map((item) => (
            <RecordRow
              key={item.target.entityId}
              primary={
                <ConnectionRecordLink
                  node={item.target}
                  disambiguate={ambiguous.has(item.target.label)}
                />
              }
              clip={false}
              facts={[
                {
                  id: "via",
                  label: "Via",
                  value: <ConnectionPaths paths={item.paths} compact />,
                },
              ]}
            />
          ))}
        </RecordList>
      ) : null}
      {group.totalCount > group.items.length ? (
        <AllLink
          count={group.totalCount}
          search={{ source: entity, id: recordId, view: group.viewKey }}
        />
      ) : null}
    </section>
  );
}

/** The zero-count groups as one line; a relation name with a create intent opens it. */
function NothingIn({
  relations,
  connected,
  recordId,
}: {
  relations: readonly {
    section: RecordRelationSection;
    plan: RelationSectionPlan;
  }[];
  connected: readonly ConnectedView[];
  recordId: string;
}) {
  if (relations.length === 0 && connected.length === 0) return null;
  const names = [
    ...relations.map(({ section, plan }) => (
      <EmptyRelationName
        key={section.id}
        section={section}
        plan={plan}
        recordId={recordId}
      />
    )),
    ...connected.map((group) => <span key={group.viewKey}>{group.title}</span>),
  ];
  return (
    <p className="text-xs text-muted-foreground">
      Nothing in:{" "}
      {names.map((name, index) => (
        <Fragment key={name.key}>
          {index > 0 ? ", " : null}
          {name}
        </Fragment>
      ))}
    </p>
  );
}

function EmptyRelationName({
  section,
  plan,
  recordId,
}: {
  section: RecordRelationSection;
  plan: RelationSectionPlan;
  recordId: string;
}) {
  const { setCreating, dialog } = useRelationCreateDialog(plan, recordId);
  if (plan.seed === null) return <span id={section.id}>{section.title}</span>;
  return (
    <span id={section.id}>
      <button
        type="button"
        className="underline-offset-2 hover:text-foreground hover:underline"
        aria-label={section.createLabel ?? `Add to ${section.title}`}
        onClick={() => setCreating(true)}
      >
        {section.title}
      </button>
      {dialog}
    </span>
  );
}

/**
 * The record's connection map as its band; null for an entity without a
 * graph. Placeholder until the connection map replaces the groups above.
 */
export function connectionMapBand(
  _queryClient: QueryClient,
  {
    entity,
    recordId,
    relations,
  }: {
    entity: GenericDetailEntity;
    recordId: string;
    relations: readonly RecordRelationSection[];
  },
): IndexedSection | null {
  if (!supportsEntityGraph(entity)) return null;
  return {
    id: "connections",
    title: "Connections",
    content: (
      <RecordRelations
        entity={entity}
        recordId={recordId}
        relations={[]}
        listedRelations={relations.map((section) => section.relation)}
      />
    ),
  };
}
