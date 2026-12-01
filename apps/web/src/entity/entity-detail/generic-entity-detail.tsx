import { relationshipSources } from "@cubby/schemas/connected-view-definitions";
import type { CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/definition";
import { onDetailSurface } from "@cubby/schemas/entity-detail-summary";
import { type EntityFieldModel } from "@cubby/schemas/entity-fields";
import { isGalleryEntity } from "@cubby/schemas/entity-manifest";
import { entityAttachmentRead } from "@cubby/schemas/entity-read-media";
import { fieldEnvelopeFor } from "@cubby/schemas/field-envelope";
// Keep the catalog constructor and its universal metadata off the detail entry.
import { absorbedRecordNotice } from "@cubby/schemas/field-envelope-presentation";
import { imageOut, partitionEntityFiles } from "@cubby/schemas/image";
import { publicImageUrl } from "@cubby/schemas/image-summary";
import { parseShortcode } from "@cubby/shared";
import {
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useLocation, useSearch } from "@tanstack/react-router";
import { type ReactNode, Suspense, useState } from "react";
import { z } from "zod";

import { EntityCover } from "~/entity/components/entity-cover";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { RecordEmoji, recordEmojiOf } from "~/entity/components/record-emoji";
import { heroChipLabel } from "~/entity/display/enum-field-display";
import { detailEditRequest } from "~/entity/editing/editor-requests";
import {
  EntityEditDialog,
  type EntityEditDialogRequest,
} from "~/entity/editing/entity-edit-dialog";
import type { EditableEntity } from "~/entity/editing/types";
import { isGeneratedBrowserCrudEntity } from "~/entity/entity-contracts";
import {
  entityDisplayImageKey,
  useEntityDisplayImages,
  type EntityDisplayImagesQueryOptions,
} from "~/entity/entity-media/entity-display-images";
import { readRecordField } from "~/entity/entity-references";
import { featureRegistry } from "~/entity/feature-registry";
import {
  RecordImageChain,
  type ImageChainQueryOptions,
} from "~/entity/fields/explanation/image-chain";
import { WhyValue } from "~/entity/fields/explanation/why-value";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import type { DetailHeroActions } from "~/entity/page/entity-page-header";
import { Page } from "~/entity/page/page";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import type { IndexedSection } from "~/ui/data-table/indexed-sections";
import { focusFirstProperty } from "~/ui/data-table/record-workspace";
import { useHydrated } from "~/ui/hooks/use-hydrated";
import { VisibleContent } from "~/ui/hooks/visible-content";
import { Button } from "~/ui/primitives/button";
import { FactsAddProvider } from "~/ui/records/facts";
import { KindTag } from "~/ui/records/kind-tag";
import { Badge } from "~/ui/reui/badge";

import { DocumentViewerList } from "../../ui/media/document-viewer-list";
import {
  actionVerbs,
  type ActionVerbId,
  verbDef,
} from "../actions/action-verbs";
import { EntityActionButtons } from "../actions/entity-actions";
import EntityImageList from "../components/entity-image-list";
import { supportsEntityGraph } from "../relationships/entity-relations";
import { DetailSections } from "../table/detail-page";
import {
  EntityTimeline,
  type EntityTimelineOperations,
} from "../timeline/entity-timeline";
import { DetailActionProvider, DetailActionTarget } from "./detail-action-bar";
import { detailEditOverrideFor } from "./detail-edit-overrides";
import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";
import { detailSlotsFor } from "./detail-slots";
import { detailSectionFields, railFieldKeys } from "./detail-summary";
import { EntityRecordFields } from "./entity-record-fields";
import {
  EntityRelationTable,
  type EntityRelationTableOperations,
  planRelationSection,
  RelationSectionActions,
  RelationStaticSkeleton,
  relationSkeletonRows,
} from "./entity-relation-table";
import { factBandIds, factBands } from "./record-facts";
import {
  aiSummaryOf,
  RecordAiSummary,
  RecordContextLines,
  recordKindOf,
  recordStateOf,
} from "./record-header";
import {
  RecordMachineryColumn,
  RecordMachineryStrip,
} from "./record-machinery-column";
import { QualitySectionChecks, RecordQualityProvider } from "./record-quality";
import { connectionMapBand } from "./record-relations";
import { RecordGlance, RecordNeedsBar } from "./record-signals";

/** A fine-pointer desktop edits properties in place; a phone opens the form. */
const FINE_DESKTOP =
  "(min-width: 48rem) and (hover: hover) and (pointer: fine)";

/** What every detail read carries that the generic page reads by name. */
const detailRecordSchema = z.looseObject({
  id: z.string(),
  attachments: z.array(entityAttachmentRead).optional(),
});
type DetailRecordBag = z.output<typeof detailRecordSchema>;

type DeclaredSection = CompiledEntityPresentation["detail"]["sections"][number];
type DisplayField = EntityFieldModel["fields"][number];

/**
 * A declaration's presentation through the widened compiled shape: the
 * per-entity literal types are what the registries key on, but the page
 * itself walks every entity the same way.
 */
const presentationOf = (
  queryClient: QueryClient,
  entity: GenericDetailEntity,
): CompiledEntityPresentation & { singular: string } =>
  entityMetadata(queryClient, entity).summary;

/**
 * Beside the title: the kind tag, and the declared hero chip when the record
 * has no state. The state itself leads the machinery column.
 */
function headerStatus<E extends GenericDetailEntity>(
  queryClient: QueryClient,
  entity: E,
  record: DetailRecordOf<E>,
) {
  const kind = recordKindOf(queryClient, entity, record);
  const state = recordStateOf(queryClient, entity, record);
  const { hero } = presentationOf(queryClient, entity).detail;
  const fields: readonly DisplayField[] = entityMetadata(queryClient, entity)
    .fields.fields;
  const chipField =
    state !== null || hero.chip === null
      ? undefined
      : fields.find((candidate) => candidate.key === hero.chip);
  const chip = chipField
    ? heroChipLabel(queryClient, entity, record, chipField)
    : null;
  if (!kind && chip === null) return undefined;
  return (
    <>
      {kind ? <KindTag option={kind} /> : null}
      {chip !== null ? <Badge variant="secondary">{chip}</Badge> : null}
    </>
  );
}

/** A band's content on its way: one quiet line, never a grey box. */
function BandPending() {
  return (
    <output className="flex h-(--table-row-height) items-center text-xs text-muted-foreground">
      Loading…
    </output>
  );
}

/** The journal variant leads with its relation; the record's own fields follow. */
function orderSections(
  variant: CompiledEntityPresentation["detail"]["variant"],
  declared: readonly DeclaredSection[],
  built: IndexedSection[],
): IndexedSection[] {
  if (variant !== "journal") return built;
  const kindOf = new Map(declared.map((section) => [section.id, section.kind]));
  const relations = built.filter(
    (section) => kindOf.get(section.id) === "relation",
  );
  const rest = built.filter((section) => kindOf.get(section.id) !== "relation");
  return [...relations, ...rest];
}

/** Reads the relation tables and timeline section perform; a test seam. */
interface GenericEntityDetailOperations {
  list?: EntityRelationTableOperations;
  timeline?: EntityTimelineOperations;
  displayImages?: EntityDisplayImagesQueryOptions;
  imageChain?: ImageChainQueryOptions;
  graph?: Pick<typeof entityGraph, "graph">;
}

function declaredSections<E extends GenericDetailEntity>(
  queryClient: QueryClient,
  entity: E,
  record: DetailRecordOf<E>,
  bag: DetailRecordBag,
  operations: GenericEntityDetailOperations,
  relationCount: (relation: string) => number | undefined,
): IndexedSection[] {
  const { detail, singular } = presentationOf(queryClient, entity);
  const slots = detailSlotsFor(entity);
  const unsummarized = (keys: readonly string[]) =>
    detailSectionFields(queryClient, entity, record, keys, {
      omitTitle: true,
    });
  const sections = detail.sections.filter((section) =>
    onDetailSurface(section, "web"),
  );
  const built = sections.flatMap((section): IndexedSection[] => {
    switch (section.kind) {
      // Singular facts are the fact bands.
      case "fields":
        return [];
      case "relation": {
        const plan = planRelationSection(queryClient, entity, section);
        const contextFields = unsummarized(section.contextFields);
        const createLabel =
          section.createLabel ??
          (detail.variant === "journal"
            ? verbDef("logEntry").label
            : undefined);
        return [
          {
            id: section.id,
            title: section.title,
            pairs: "one-row",
            headerAction: (
              <RelationSectionActions
                plan={plan}
                recordId={bag.id}
                title={section.title}
                createLabel={createLabel}
              />
            ),
            content: (
              <div className="grid min-w-0 grid-cols-1 gap-3">
                {contextFields.length > 0 ? (
                  <EntityRecordFields
                    entity={entity}
                    record={record}
                    fields={contextFields}
                  />
                ) : null}
                <EntityRelationTable
                  plan={plan}
                  recordId={bag.id}
                  title={section.title}
                  expectedRows={relationCount(section.relation)}
                  operations={operations.list}
                  emptyLabel={
                    section.empty ??
                    (detail.variant === "journal"
                      ? "Nothing logged yet — the first entry starts the journal."
                      : undefined)
                  }
                />
              </div>
            ),
          },
        ];
      }
      case "timeline":
        // SAFETY: the compiler only admits a timeline section on an entity
        // with `capabilities.timeline`.
        return [
          {
            id: section.id,
            title: section.title,
            content: (
              <EntityTimeline
                entity={entity as never}
                ids={[bag.id]}
                mode={section.mode}
                operations={operations.timeline}
              />
            ),
          },
        ];
      case "slot": {
        const slot = slots?.[section.id];
        // SAFETY: `detailSlotsFor` hands back this entity's own slots, each
        // typed against the record this page received.
        if (slot === undefined || slot.applies?.(record as never) === false)
          return [];
        const Slot = slot.component;
        const title = section.title ?? slot.indexTitle ?? singular;
        // SAFETY: the slot is this entity's own (see above).
        return [
          {
            id: section.id,
            title,
            bare: section.title === null,
            headerAction: section.explanationField ? (
              <WhyValue
                entity={entity}
                id={bag.id}
                field={section.explanationField}
                resolution={fieldEnvelopeFor(record, section.explanationField)}
                label={title}
              />
            ) : undefined,
            content: (
              <Suspense fallback={<BandPending />}>
                <Slot record={record as never} />
              </Suspense>
            ),
          },
        ];
      }
    }
  });
  const ordered = orderSections(detail.variant, sections, built);
  let streamedRelation = false;
  return ordered.map((section) => {
    const declared = sections.find((candidate) => candidate.id === section.id);
    // Slots mount with the page so their text stays findable and deep links
    // into slot content have a destination.
    if (declared?.kind === "slot") return section;
    if (declared?.kind === "relation" && !streamedRelation) {
      streamedRelation = true;
      return section;
    }
    const expected =
      declared?.kind === "relation"
        ? relationCount(declared.relation)
        : undefined;
    return {
      ...section,
      content: (
        <VisibleContent
          fallback={
            // The skeleton reserves the table's known height, so resolving it
            // does not move the page.
            expected !== undefined && declared?.kind === "relation" ? (
              <RelationStaticSkeleton
                rows={relationSkeletonRows(
                  planRelationSection(queryClient, entity, declared),
                  expected,
                )}
              />
            ) : (
              <BandPending />
            )
          }
        >
          {section.content}
        </VisibleContent>
      ),
    };
  });
}

/**
 * Rows per declared relation from one batched graph read, so empty relations
 * can fold without mounting a table each. Only a loaded branch is a count: an
 * unanswered key or a failed read stays unknown and its table renders.
 */
/**
 * The graph counts local paths only, and a filter override points the table at a
 * different query, so otherwise its count can read 0 over rows the table shows.
 * Such a relation gets no count and never folds as empty.
 */
function graphCountsRelation(
  queryClient: QueryClient,
  entity: GenericDetailEntity,
  relation: string,
  detail: {
    relationFilterOverrides?: Readonly<Record<string, { descriptor: string }>>;
  },
) {
  if (detail.relationFilterOverrides?.[relation]) return false;
  const declared = entityMetadata(
    queryClient,
    entity,
  ).descriptor.relationships.find((candidate) => candidate.key === relation);
  return (
    declared !== undefined &&
    relationshipSources(declared).every(
      (source) => source.provenance.kind === "local-path",
    )
  );
}

function useRelationCounts(
  entity: GenericDetailEntity,
  id: string,
  relations: readonly string[],
  operations: Pick<typeof entityGraph, "graph"> = entityGraph,
) {
  const hydrated = useHydrated();
  const enabled =
    hydrated && relations.length > 0 && supportsEntityGraph(entity);
  const query = useQuery({
    ...operations.graph.queryOptions({
      roots: [{ entityKind: entity, entityId: id }],
      relationshipKeys: [...relations],
      limit: 0,
    }),
    enabled,
  });
  const counts = new Map(
    query.data?.branches.map((branch) => [
      branch.relationshipKey,
      branch.totalCount,
    ]),
  );
  return {
    count: (relation: string) => counts.get(relation),
    pending:
      relations.length > 0 &&
      supportsEntityGraph(entity) &&
      (!hydrated || query.isPending),
  };
}

/**
 * The entity's own `update:full` request, which the dialog resolves against
 * the editing registry at runtime.
 */
function editRequestFor<E extends GenericDetailEntity>(
  queryClient: QueryClient,
  entity: E,
  record: DetailRecordOf<E>,
): EntityEditDialogRequest<EditableEntity> {
  // SAFETY: the caller proved `isGeneratedBrowserCrudEntity(entity)`, i.e.
  // the entity has the standard update contract this request names.
  const request: unknown = detailEditRequest(
    queryClient,
    entity as EditableEntity,
    record as never,
  );
  // SAFETY: `detailEditRequest` returns exactly the `update:full` member of
  // the dialog's request union for this entity.
  return request as EntityEditDialogRequest<EditableEntity>;
}

/** Keep the complete attachment list separate from Product's item gallery. */
function detailFiles<E extends GenericDetailEntity>(
  entity: E,
  record: DetailRecordOf<E>,
  bag: DetailRecordBag,
) {
  const attachments = partitionEntityFiles(bag.attachments ?? []);
  // Product's domain gallery excludes confirmed labels; the universal
  // attachment list remains complete for documents and write preconditions.
  // An empty outcome has no local gallery; the canonical cover can still apply.
  const images =
    entity === "product"
      ? partitionEntityFiles(
          readRecordField(record, "images", z.array(imageOut).nullish()) ?? [],
        ).images
      : attachments.images;
  const toDisplayFile = (image: z.output<typeof imageOut>) => {
    const url = publicImageUrl(image);
    return url ? [{ ...image, url }] : [];
  };
  return {
    images: images.flatMap(toDisplayFile),
    documents: attachments.documents.flatMap(toDisplayFile),
  };
}

function detailWayfinding<E extends GenericDetailEntity>(
  entity: E,
  record: DetailRecordOf<E>,
) {
  if (entity !== "run") return undefined;
  return readRecordField(record, "purpose", z.string().optional()) ===
    "photo_inventory"
    ? { label: "Photos", domain: null }
    : undefined;
}

/**
 * The one detail page: every section, the hero and the edit affordance come
 * from `entityMetadata(queryClient, entity).summary.detail`; a slot is the only hand-written fill
 * and renders only where `detailSlots` provides it.
 */
type GenericEntityDetailProps<E extends GenericDetailEntity> = {
  entity: E;
  record: DetailRecordOf<E>;
  operations?: GenericEntityDetailOperations;
};

export function GenericEntityDetail<E extends GenericDetailEntity>(
  props: GenericEntityDetailProps<E>,
) {
  return <FullEntityDetail {...props} />;
}

/**
 * The record's declared bands in reading order, then the generic Images and
 * Documents every record carries, each knowing its batched count and carrying
 * the quality results its evidence owns.
 */
function useRecordSections<E extends GenericDetailEntity>(
  entity: E,
  record: DetailRecordOf<E>,
  operations: GenericEntityDetailOperations,
) {
  const queryClient = useQueryClient();
  const { detail } = presentationOf(queryClient, entity);
  const bag = detailRecordSchema.parse(record);
  const { images, documents } = detailFiles(entity, record, bag);
  const declaredRelations = detail.sections.flatMap((section) =>
    section.kind === "relation" &&
    onDetailSurface(section, "web") &&
    graphCountsRelation(queryClient, entity, section.relation, detail)
      ? [section.relation]
      : [],
  );
  const relationCounts = useRelationCounts(
    entity,
    bag.id,
    declaredRelations,
    operations.graph,
  );
  const sections = declaredSections(
    queryClient,
    entity,
    record,
    bag,
    operations,
    relationCounts.count,
  );
  const imageChain = (
    <RecordImageChain
      entity={entity}
      id={bag.id}
      explain={operations.imageChain}
    />
  );
  // Derived from capabilities, never declared: a gallery's photos edit
  // inline, so its band keeps its own Add while empty; a cover or logo shows
  // what is attached; documents get a viewer.
  if (isGalleryEntity(entity) && isGeneratedBrowserCrudEntity(entity)) {
    const { EntityPhotosSection } = featureRegistry().components;
    // SAFETY: `isGalleryEntity` proves the entity stores a gallery, and a
    // gallery entity's detail id is its own branded shortcode; the record
    // schema above only widens it to string.
    sections.push({
      id: "images",
      title: "Images",
      count: images.length > 0 ? images.length : undefined,
      content: (
        <>
          {imageChain}
          <EntityPhotosSection
            entity={entity as never}
            id={bag.id as never}
            images={images}
          />
        </>
      ),
    });
  } else {
    sections.push({
      id: "images",
      title: "Images",
      knownCount: images.length,
      content: (
        <>
          {imageChain}
          <EntityImageList images={images} />
        </>
      ),
    });
  }
  sections.push({
    id: "documents",
    title: "Documents",
    knownCount: documents.length,
    content: <DocumentViewerList documents={documents} />,
  });
  const relationOf = new Map(
    detail.sections.flatMap((section) =>
      section.kind === "relation" ? [[section.id, section.relation]] : [],
    ),
  );
  // Match declaredSections: the first relation streams immediately, so a
  // fragment naming it has a mounted destination before counts load.
  const firstRelation = sections.find((section) => relationOf.has(section.id));
  const placed = sections.map((section): IndexedSection => {
    const relation = relationOf.get(section.id);
    const count = relation && relationCounts.count(relation);
    return {
      ...section,
      knownCount: typeof count === "number" ? count : section.knownCount,
      pending:
        relation !== undefined &&
        section !== firstRelation &&
        relationCounts.pending,
      content: (
        <>
          <QualitySectionChecks section={section.id} />
          {section.content}
        </>
      ),
    };
  });
  const renderedFields = [
    ...railFieldKeys(queryClient, entity, record),
    ...detail.sections.flatMap((section) =>
      section.kind === "relation" && onDetailSurface(section, "web")
        ? detailSectionFields(
            queryClient,
            entity,
            record,
            section.contextFields,
            { omitTitle: true },
          )
        : [],
    ),
  ];
  return {
    sections: placed,
    renderedSections: [
      ...factBandIds(queryClient, entity, record),
      ...placed.map((section) => section.id),
    ],
    renderedFields,
  };
}

/**
 * A record's sheet below its identity row: the figures, Needs you, the fact
 * bands, the connection map and every declared band, beside the machinery
 * column. The full page and the inspector draw the same body; the pane's
 * width alone decides its layout.
 */
export function RecordDetailBody<E extends GenericDetailEntity>({
  entity,
  record,
  operations = {},
  onEdit,
  compact,
  page = true,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  operations?: GenericEntityDetailOperations;
  /** Where Add on an empty fact goes; null when the record cannot be edited. */
  onEdit: (() => void) | null;
  /** The record's cover, title and state on the page's sticky line. */
  compact?: ReactNode;
  /** False beside a list: no page identity or keys. */
  page?: boolean;
}) {
  const queryClient = useQueryClient();
  const { sections, renderedSections, renderedFields } = useRecordSections(
    entity,
    record,
    operations,
  );
  const bag = detailRecordSchema.parse(record);
  const { detail } = presentationOf(queryClient, entity);
  const map = connectionMapBand(queryClient, {
    entity,
    recordId: bag.id,
    relations: detail.sections.flatMap((section) =>
      section.kind === "relation" && onDetailSurface(section, "web")
        ? [section]
        : [],
    ),
  });
  return (
    <FactsAddProvider onAdd={onEdit}>
      <RecordQualityProvider
        entity={entity}
        id={record.id}
        renderedSections={renderedSections}
        visibleFields={renderedFields}
      >
        <DetailSections
          facts={factBands(queryClient, entity, record)}
          sections={map ? [map, ...sections] : sections}
          rawData={record}
          compact={compact}
          figures={<RecordGlance entity={entity} record={record} />}
          needs={
            <RecordNeedsBar
              entity={entity}
              record={record}
              // A declared section may already own the `suggestions` fragment.
              reviewAnchor={
                detail.sections.some((section) => section.id === "suggestions")
                  ? "pending-suggestions"
                  : "suggestions"
              }
            />
          }
          machinery={<RecordMachineryColumn entity={entity} record={record} />}
          strip={<RecordMachineryStrip entity={entity} record={record} />}
          page={page}
        />
      </RecordQualityProvider>
    </FactsAddProvider>
  );
}

function FullEntityDetail<E extends GenericDetailEntity>({
  entity,
  record,
  operations = {},
}: {
  entity: E;
  record: DetailRecordOf<E>;
  operations?: GenericEntityDetailOperations;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata(entity);
  const { detail, titleField, singular } = presentationOf(queryClient, entity);
  const bag = detailRecordSchema.parse(record);
  const title =
    readRecordField(record, titleField, z.string().catch("")) || bag.id;
  const status = headerStatus(queryClient, entity, record);
  const summary = aiSummaryOf(queryClient, entity, record);
  // A hosted native workspace confines navigation to this record; list links
  // in the trail would be dead there.
  const hosted = useSearch({
    from: "__root__",
    select: (search) => search.nativeWorkspace !== undefined,
  });
  // An absorbed code opens its survivor (ADR 0029 section 9); say so.
  const requested = useLocation({
    select: (location) =>
      decodeURIComponent(location.pathname.split("/").pop() ?? ""),
  });
  const absorbed =
    parseShortcode(requested)?.type === entity && requested !== bag.id
      ? requested
      : null;
  const [editing, setEditing] = useState(false);
  const EditOverride = detailEditOverrideFor(entity);
  const heroActions: readonly string[] = detail.hero.actions;
  const editable =
    heroActions.includes("edit") &&
    (EditOverride !== undefined || isGeneratedBrowserCrudEntity(entity));

  const { images } = detailFiles(entity, record, bag);
  const heroImages = detail.hero.images ? images : undefined;
  // A local gallery is not the canonical cover: logos and related-record
  // fallbacks are resolved at this page boundary, just as for record pills.
  const imageRef = { entityKind: entity, entityId: bag.id };
  // A chosen emoji is the record's mark: it replaces the canonical cover, while
  // the record's own gallery stays in the hero.
  const emoji = recordEmojiOf(entity, record);
  const displayImages = useEntityDisplayImages(
    entityMetadata(queryClient, entity).descriptor.displayImages &&
      !heroImages?.length &&
      !emoji
      ? [imageRef]
      : [],
    undefined,
    operations.displayImages,
  );
  const heroDisplayImage = emoji
    ? undefined
    : displayImages[entityDisplayImageKey(imageRef)];
  // `edit` is the page's own affordance (the hero button); every other
  // declared verb is offered from the registry, on the plate.
  const declaredVerbs = heroActions.filter(
    (verb): verb is ActionVerbId => verb !== "edit" && verb in actionVerbs,
  );
  // SAFETY: `detailEditOverrideFor` hands back this entity's own override,
  // typed against the record this page received.
  const overrideRecord = record as never;
  const plateActions: DetailHeroActions = {
    // Visible text stays "Edit"; the name carries the entity so the
    // control reads "Edit Ingredient" to assistive tech and tests.
    // On a desktop the record edits in place, so Edit moves focus to its
    // first property; a phone, or an entity with its own editor (a
    // recipe's ingredients and steps), opens the whole form.
    primary: editable ? (
      <Button
        variant="outline"
        size="sm"
        aria-label={`Edit ${singular}`}
        aria-keyshortcuts="E"
        title="Edit (E)"
        onClick={(event) => {
          if (
            EditOverride !== undefined ||
            !window.matchMedia?.(FINE_DESKTOP).matches ||
            !focusFirstProperty(event.currentTarget)
          )
            setEditing(true);
        }}
      >
        Edit
      </Button>
    ) : undefined,
    secondary: (
      <EntityActionButtons
        entity={entity}
        // The whole record, not just its id: a verb's availability
        // reads the fields it gates on (a planting's status hides
        // "Start planting" once it has started).
        record={{ ...record, id: bag.id }}
        verbs={declaredVerbs}
        quickVerbs={detail.quickActions}
        overflow="panel"
        additionalActions={
          <>
            {editable ? (
              <Button
                variant="ghost"
                size="sm"
                className="justify-start"
                onClick={() => setEditing(true)}
              >
                Edit all
              </Button>
            ) : null}
            <DetailActionTarget entity={entity} record={record} />
          </>
        }
      />
    ),
  };

  return (
    <DetailActionProvider>
      <Page
        variant="detail"
        workspace
        entity={entity}
        wayfinding={hosted ? false : detailWayfinding(entity, record)}
        title={
          <span className="flex min-w-0 items-center gap-2">
            {((!heroImages?.length && !heroDisplayImage) || emoji) && (
              <RecordEmoji
                entity={entity}
                record={record}
                emoji={emoji}
                size={24}
              />
            )}
            <span className="min-w-0">{title}</span>
          </span>
        }
        rawData={record}
        heroImages={heroImages}
        heroDisplayImage={heroDisplayImage}
        heroNo={bag.id}
        status={status}
        summary={
          <>
            <RecordContextLines entity={entity} record={record} />
            {absorbed ? (
              <p className="basis-full text-sm text-foreground">
                {absorbedRecordNotice(absorbed)}{" "}
                <EntityRefLink entity={entity} id={bag.id} name={title} />
              </p>
            ) : null}
            {summary ? (
              <div className="basis-full">
                <RecordAiSummary
                  text={summary.text}
                  attribution={`AI-written summary · ${summary.model}, after the ${singular.toLocaleLowerCase()} ended`}
                />
              </div>
            ) : null}
          </>
        }
        heroActions={plateActions}
      >
        <RecordDetailBody
          entity={entity}
          record={record}
          operations={operations}
          onEdit={editable ? () => setEditing(true) : null}
          compact={
            <>
              {emoji ? (
                <RecordEmoji
                  entity={entity}
                  record={record}
                  emoji={emoji}
                  size={16}
                />
              ) : heroImages?.length || heroDisplayImage ? (
                <EntityCover
                  images={
                    heroImages?.length
                      ? heroImages
                      : heroDisplayImage
                        ? [heroDisplayImage]
                        : []
                  }
                  entity={entity}
                  alt=""
                  size={20}
                />
              ) : null}
              <span className="min-w-0 truncate">{title}</span>
            </>
          }
        />
        {editable && editing ? (
          EditOverride ? (
            <EditOverride
              record={overrideRecord}
              onClose={() => setEditing(false)}
            />
          ) : (
            <EntityEditDialog<EditableEntity>
              open
              onOpenChange={setEditing}
              request={editRequestFor<E>(queryClient, entity, record)}
            />
          )
        ) : null}
      </Page>
    </DetailActionProvider>
  );
}
