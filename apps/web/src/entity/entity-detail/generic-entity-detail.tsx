import { dataQuality } from "@cubby/schemas/data-quality";
import { type EntityRef, entitySchema } from "@cubby/schemas/entity";
import type { CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/presentation-types";
import { onDetailSurface } from "@cubby/schemas/entity-detail-summary";
import { type EntityFieldModel } from "@cubby/schemas/entity-fields";
import {
  entityManifest,
  isGalleryEntity,
} from "@cubby/schemas/entity-manifest";
import { entityAttachmentRead } from "@cubby/schemas/entity-read-media";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { fieldEnvelopeFor, fieldValueOf } from "@cubby/schemas/field-envelope";
// Keep the catalog constructor and its universal metadata off the detail entry.
import { absorbedRecordNotice } from "@cubby/schemas/field-envelope-presentation";
import {
  locationShortcode,
  plantingShortcode,
} from "@cubby/schemas/identifiers";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import {
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import { type ReactNode, Suspense, useEffect, useMemo, useState } from "react";
import { z } from "zod";

import { EntityCover } from "~/entity/components/entity-cover";
import {
  type CompositionLens,
  EntityProvenanceInspector,
} from "~/entity/components/entity-provenance/entity-provenance-inspector";
import { isProvenanceSupportedEntity } from "~/entity/components/entity-provenance/provenance-helpers";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { MemberAvatar } from "~/entity/components/member-avatar";
import {
  RecordEmoji,
  recordEmojiOf,
  recordGlyphOf,
} from "~/entity/components/record-emoji";
import { heroChipLabel } from "~/entity/display/enum-field-display";
import { detailEditRequest } from "~/entity/editing/editor-requests";
import {
  EntityEditDialog,
  type EntityEditDialogRequest,
} from "~/entity/editing/entity-edit-dialog";
import { hostedDraftKey, readHostedDraft } from "~/entity/editing/hosted-draft";
import type { EditableEntity } from "~/entity/editing/types";
import { isGeneratedBrowserCrudEntity } from "~/entity/entity-contracts";
import {
  entityIdentity,
  isBrowserRoutedEntity,
} from "~/entity/entity-identity";
import {
  EntityDisplayImagesProvider,
  extractSeededDisplayImages,
} from "~/entity/entity-media/entity-display-images";
import {
  BorrowedMediaGallery,
  SingularMediaTile,
} from "~/entity/entity-media/entity-media-section";
import { readRecordField } from "~/entity/entity-references";
import { featureRegistry } from "~/entity/feature-registry";
import {
  ImageChainPopover,
  type ImageChainQueryOptions,
} from "~/entity/fields/explanation/image-chain";
import { WhyValue } from "~/entity/fields/explanation/why-value";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import {
  rowDisplayCover,
  rowDisplayFallbacks,
  rowDisplayImages,
} from "~/entity/model/row-display-cover";
import type { DetailHeroActions } from "~/entity/page/entity-page-header";
import { Page, usePageDetailContext } from "~/entity/page/page";
import { getPreloadedDetailSummary } from "~/entity/plugin-loader-core";
import { getEntityWebPlugin } from "~/entity/plugin-registry";
import { readPathValue } from "~/entity/read-path";
import {
  countedDetailRelations,
  relationCountsQueryOptions,
} from "~/entity/routing/detail-loader";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { formatInstant } from "~/lib/date-format";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { isHostedRecords } from "~/lib/native-workspace/records";
import type { IndexedSection } from "~/ui/data-ink/table/indexed-sections";
import { DocumentViewerList } from "~/ui/domain/document-viewer-list";
import { FactsAddProvider } from "~/ui/domain/facts";
import { IconTile } from "~/ui/domain/icon-tile";
import { KindTag, OptionGlyph } from "~/ui/domain/option-glyph";
import { Picker } from "~/ui/forms/picker";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { domainForEntity } from "~/ui/surfaces/domain-wayfinding";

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
import { DetailActivity } from "./detail-activity";
import { detailEditOverrideFor } from "./detail-edit-overrides";
import { useDetailLens } from "./detail-lens";
import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";
import { detailSlotsFor } from "./detail-slots";
import { detailSectionFields, railFieldKeys } from "./detail-summary";
import { EntityRecordFields } from "./entity-record-fields";
import {
  EntityRelationTable,
  type EntityRelationTableOperations,
  planRelationSection,
  RelationSectionActions,
} from "./entity-relation-table";
import {
  detailFiles,
  GenericEntitySummary,
  RecordStatus,
} from "./generic-entity-summary";
import { OperatorSection } from "./operator-section";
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
import { connectionMapBand, similarBand } from "./record-relations";
import { RecordGlance, RecordNeedsBar } from "./record-signals";
import { isTracedEntity } from "./record-trace-strip";
import type {
  EntitySummaryComponent,
  FullRecordBridgeItem,
} from "./summary-contract";
import {
  entitySummaryAction,
  entitySummaryHasCover,
  entitySummaryIsAppended,
  resolveEntitySummaryComponent,
} from "./summary-registry";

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
      {chip !== null ? (
        <Badge variant="secondary" radius="full">
          {chip}
        </Badge>
      ) : null}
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
            workbench: true,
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
            overview: !detail.primarySection || !section.explanationField,
            featured: !!section.explanationField,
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
      default: {
        const unreachable: never = section;
        return unreachable;
      }
    }
  });
  // The native Run evidence workspace opens `#evidence`: the first slot or
  // timeline the native apps draw in their Evidence band.
  const evidence = built.find((band) => {
    const declared = sections.find((section) => section.id === band.id);
    return (
      (declared?.kind === "slot" || declared?.kind === "timeline") &&
      declared.group !== "standalone"
    );
  });
  if (evidence) evidence.anchor = "evidence";
  // Every band mounts with the page: a dossier reads, prints and searches
  // whole. A relation the batched count proved empty never mounts.
  return orderSections(detail.variant, sections, built);
}

const EMPTY_RELATION_COUNTS = new Map<string, number>();
const EMPTY_DISPLAY_IMAGE_REFS: readonly EntityRef[] = [];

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
    ...relationCountsQueryOptions(entity, id, relations, operations),
    enabled,
  });
  // Gate read-out on `hydrated` so SSR-prefetched counts keep initial
  // hydration markup identical to SSR, then settle on the next tick with 0 RPCs.
  const counts = hydrated
    ? new Map(
        query.data?.branches.map((branch) => [
          branch.relationshipKey,
          branch.totalCount,
        ]),
      )
    : EMPTY_RELATION_COUNTS;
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
 * The record's declared bands in reading order, then Similar and the generic
 * Images and Documents every record carries, each knowing its batched count and carrying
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
  const { images, documents } = detailFiles(entity, record);
  const declaredRelations = countedDetailRelations(queryClient, entity);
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
  const similar = similarBand(queryClient, { entity, recordId: bag.id });
  if (similar) sections.push(similar);
  const policy = entityManifest[entity].images;
  const cover = rowDisplayCover(record);
  const borrowedImages = rowDisplayImages(record);
  const borrowedFallbacks = rowDisplayFallbacks(record);
  const hasMediaPolicy =
    policy.storage !== false || policy.displaySources.length > 0;
  const whyCoverAction = (
    <ImageChainPopover
      entity={entity}
      id={bag.id}
      explain={operations.imageChain}
    >
      <span className="text-xs text-muted-foreground hover:text-foreground hover:underline">
        Why this cover
      </span>
    </ImageChainPopover>
  );
  const plantingLocationId =
    entity === "planting"
      ? readRecordField(record, "locationId", locationShortcode.nullish())
      : undefined;
  const parsedPlantingId =
    entity === "planting" ? plantingShortcode.safeParse(bag.id) : null;
  const borrowerHeaderAction = parsedPlantingId?.success ? (
    <span className="inline-flex items-center gap-3">
      <AddJournalPhotoButton
        plantingId={parsedPlantingId.data}
        locationId={plantingLocationId ?? undefined}
      />
      {whyCoverAction}
    </span>
  ) : (
    whyCoverAction
  );

  // Archetype-driven Photos band: ImageChain moves out of the band into the
  // calm "Why this cover" header popover, and non-media entities omit the band.
  if (isGalleryEntity(entity) && isGeneratedBrowserCrudEntity(entity)) {
    const { EntityPhotosSection } = featureRegistry();
    sections.push({
      id: "images",
      title: "Photos",
      count: images.length > 0 ? images.length : undefined,
      headerAction: whyCoverAction,
      content: (
        <Suspense fallback={<BandPending />}>
          <EntityPhotosSection
            entity={entity}
            id={bag.id}
            images={images}
            coverImageId={cover.image?.id ?? null}
            coverMode={cover.coverMode}
            explainImageChain={operations.imageChain}
          />
        </Suspense>
      ),
    });
  } else if (policy.storage === "logo" || policy.storage === "cover") {
    const primary = images[0];
    const singularRepresentations =
      (primary?.fields.representations
        ? fieldValueOf(primary.fields.representations)
        : undefined) ?? undefined;
    sections.push({
      id: "images",
      title: policy.storage === "logo" ? "Logo" : "Cover",
      knownCount: images.length || cover.count,
      headerAction: whyCoverAction,
      content: primary ? (
        <SingularMediaTile
          entity={entity}
          recordId={bag.id}
          image={{
            id: primary.id,
            url: primary.url,
            filename: primary.filename,
            representations: singularRepresentations,
          }}
          explainImageChain={operations.imageChain}
        />
      ) : borrowedImages.length > 0 || borrowedFallbacks.length > 0 ? (
        <BorrowedMediaGallery
          entity={entity}
          recordId={bag.id}
          images={borrowedImages}
          fallbacks={borrowedFallbacks}
          coverImageId={cover.image?.id ?? null}
          coverMode={cover.coverMode}
          explainImageChain={operations.imageChain}
        />
      ) : null,
    });
  } else if (hasMediaPolicy || images.length > 0) {
    sections.push({
      id: "images",
      title: "Photos",
      knownCount: images.length || borrowedImages.length || cover.count,
      headerAction: borrowerHeaderAction,
      content:
        images.length > 0 ? (
          <EntityImageList
            images={images}
            showViewAllButton={false}
            entity={entity}
            recordId={bag.id}
            coverImageId={cover.image?.id ?? null}
            coverMode={cover.coverMode}
            explainImageChain={operations.imageChain}
          />
        ) : (
          <BorrowedMediaGallery
            entity={entity}
            recordId={bag.id}
            images={borrowedImages}
            fallbacks={borrowedFallbacks}
            coverImageId={cover.image?.id ?? null}
            coverMode={cover.coverMode}
            explainImageChain={operations.imageChain}
          />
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

function AddJournalPhotoButton({
  plantingId,
  locationId,
}: {
  plantingId: z.infer<typeof plantingShortcode>;
  locationId?: z.infer<typeof locationShortcode>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="text-xs font-medium text-link hover:underline"
      >
        + Add journal photo
      </button>
      {open ? (
        <EntityEditDialog
          open={open}
          onOpenChange={setOpen}
          request={{
            entity: "gardenEntry",
            operation: "create",
            intent: "full",
            seed: {
              plantingIds: [plantingId],
              ...(locationId ? { locationId } : {}),
            },
          }}
        />
      ) : null}
    </>
  );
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
  onOpenSummary,
  page = true,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  operations?: GenericEntityDetailOperations;
  /** Where Add on an empty fact goes; null when the record cannot be edited. */
  onEdit: (() => void) | null;
  /** The record's cover, title and state on the page's sticky line. */
  compact?: ReactNode;
  onOpenSummary?: () => void;
  /** False beside a list: no page identity or keys. */
  page?: boolean;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [provenanceLens, setProvenanceLens] = useState<CompositionLens | null>(
    null,
  );
  const { sections, renderedSections, renderedFields } = useRecordSections(
    entity,
    record,
    operations,
  );
  const bag = detailRecordSchema.parse(record);
  useEffect(() => {
    setProvenanceLens(null);
  }, [bag.id]);
  const { detail } = presentationOf(queryClient, entity);
  const summary = page ? aiSummaryOf(queryClient, entity, record) : null;
  const map = connectionMapBand(queryClient, {
    entity,
    recordId: bag.id,
    relations: detail.sections.flatMap((section) =>
      section.kind === "relation" && onDetailSurface(section, "web")
        ? [section]
        : [],
    ),
  });
  const recordQuality = readRecordField(
    record,
    "dataQuality",
    dataQuality.nullish(),
  );
  // Record composition & quality: the score strip draws from the record at
  // once; the lenses load provenance, explanation and trace only when opened.
  const provenanceSection: IndexedSection | null =
    isProvenanceSupportedEntity(entity) ||
    recordQuality ||
    isTracedEntity(entity)
      ? {
          id: "provenance",
          title: "Composition & quality",
          content: (
            <EntityProvenanceInspector
              entity={entity}
              id={bag.id}
              quality={recordQuality ?? null}
              lens={provenanceLens}
              onLensChange={setProvenanceLens}
            />
          ),
        }
      : null;
  const onOpenTrace = () => {
    setProvenanceLens("trace");
    void navigate({
      to: ".",
      search: true,
      hash: "provenance",
      resetScroll: false,
      hashScrollIntoView: false,
    }).then(() => {
      window.dispatchEvent(new Event("hashchange"));
      document
        .getElementById("provenance")
        ?.scrollIntoView({ behavior: "instant", block: "start" });
    });
  };
  // On its own page the record's timeline is the dossier's Activity tab.
  const timeline =
    page &&
    (entityMetadata(queryClient, entity).descriptor.auditable ||
      detail.activityRelations.length > 0);
  // Last on the sheet: folded while healthy, open when its pipeline warns, fails or stalls.
  const operatorSection: IndexedSection = {
    id: "operator",
    title: "Operator",
    content: <OperatorSection entity={entity} id={bag.id} />,
  };
  const overview = getEntityWebPlugin(entity)?.recordOverview;
  // The registry erases the entity parameter. Both values belong to this entity.
  const Overview =
    overview?.applies?.(record as never) === false
      ? undefined
      : overview?.component;
  const firstFieldsIndex = detail.sections.findIndex(
    (section) => section.kind === "fields" && onDetailSurface(section, "web"),
  );
  const leadingIds = new Set(
    firstFieldsIndex > 0
      ? detail.sections
          .slice(0, firstFieldsIndex)
          .filter(
            (section) =>
              section.kind === "slot" &&
              section.group === "standalone" &&
              !(detail.primarySection && section.explanationField) &&
              onDetailSurface(section, "web"),
          )
          .map((section) => section.id)
      : [],
  );
  const leadingSections = sections.filter((section) =>
    leadingIds.has(section.id),
  );
  const tool = getEntityWebPlugin(entity)?.recordToolTab;
  // The registry erases the entity parameter. The tool and its record belong to this entity.
  const toolSection: IndexedSection | null =
    tool && onOpenSummary
      ? {
          id: tool.id,
          title: tool.title,
          mountWhenVisible: true,
          content: (
            <Suspense fallback={<BandPending />}>
              <tool.component
                record={record as never}
                onOpenSummary={onOpenSummary}
              />
            </Suspense>
          ),
        }
      : null;
  const bodySections = [
    ...(toolSection ? [toolSection] : []),
    ...(map ? [map] : []),
    ...sections.filter((section) => !leadingIds.has(section.id)),
    ...(provenanceSection ? [provenanceSection] : []),
    operatorSection,
  ];
  return (
    <FactsAddProvider onAdd={onEdit}>
      <RecordQualityProvider
        entity={entity}
        id={record.id}
        quality={recordQuality}
        resolution={fieldEnvelopeFor(record, "dataQuality")}
        renderedSections={renderedSections}
        visibleFields={renderedFields}
      >
        <DetailSections
          primarySection={detail.primarySection}
          onOpenSummary={onOpenSummary}
          leadingSections={leadingSections}
          facts={factBands(queryClient, entity, record)}
          sections={bodySections}
          rawData={record}
          compact={compact}
          figures={
            <>
              {summary ? (
                <div className="basis-full">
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
              {Overview ? (
                <>
                  <Suspense fallback={<BandPending />}>
                    <Overview record={record as never} />
                  </Suspense>
                  <Disclosure summary="Progress, budget and other metrics">
                    <RecordGlance entity={entity} record={record} />
                  </Disclosure>
                </>
              ) : (
                <RecordGlance entity={entity} record={record} />
              )}
            </>
          }
          needs={
            page ? undefined : (
              <RecordNeedsBar entity={entity} record={record} />
            )
          }
          machinery={
            <RecordMachineryColumn
              entity={entity}
              record={record}
              activity={!timeline}
              includeNeeds={page}
              onOpenTrace={provenanceSection ? onOpenTrace : undefined}
            />
          }
          activity={
            timeline ? (
              <DetailActivity entity={entity} id={record.id} />
            ) : undefined
          }
          strip={<RecordMachineryStrip entity={entity} record={record} />}
          page={page}
        />
      </RecordQualityProvider>
    </FactsAddProvider>
  );
}

/** The Summary's bridge footer never lists more bands than this. */
const BRIDGE_LINKS = 8;

/**
 * The Full Record bands a Summary leaves out, in declared order: each
 * relation the batched count proved non-empty, each slot and timeline, the
 * Photos and Documents the record carries, and Activity. Each id is a band
 * anchor the dossier opens from its fragment.
 */
function useFullRecordLinks<E extends GenericDetailEntity>(
  entity: E,
  record: DetailRecordOf<E>,
  operations: GenericEntityDetailOperations,
): FullRecordBridgeItem[] {
  const queryClient = useQueryClient();
  const { detail } = presentationOf(queryClient, entity);
  const bag = detailRecordSchema.parse(record);
  const declared = detail.sections.filter((section) =>
    onDetailSurface(section, "web"),
  );
  const counted = countedDetailRelations(queryClient, entity);
  const counts = useRelationCounts(entity, bag.id, counted, operations.graph);
  const slots = detailSlotsFor(entity);
  const links = declared.flatMap((section): FullRecordBridgeItem[] => {
    switch (section.kind) {
      case "fields":
        return [];
      case "relation": {
        if (!counted.includes(section.relation))
          return [{ id: section.id, label: section.title }];
        const count = counts.count(section.relation);
        // A relation the count proved empty, or one still counting, waits.
        return count === undefined || count === 0
          ? []
          : [{ id: section.id, label: section.title, count }];
      }
      case "timeline":
        return [{ id: section.id, label: section.title }];
      case "slot": {
        const slot = slots?.[section.id];
        // SAFETY: `detailSlotsFor` hands back this entity's own slots, each
        // typed against the record this page received.
        if (slot === undefined || slot.applies?.(record as never) === false)
          return [];
        const label = section.title ?? slot.indexTitle;
        if (!label) return [];
        return [
          {
            id: section.id,
            label,
          },
        ];
      }
      default: {
        const unreachable: never = section;
        return unreachable;
      }
    }
  });
  const { images, documents } = detailFiles(entity, record);
  const tail: FullRecordBridgeItem[] = [
    ...(images.length > 0
      ? [{ id: "images", label: "Photos", count: images.length }]
      : []),
    ...(documents.length > 0
      ? [{ id: "documents", label: "Documents", count: documents.length }]
      : []),
    ...(entityMetadata(queryClient, entity).descriptor.auditable ||
    detail.activityRelations.length > 0
      ? [{ id: "activity", label: "Activity" }]
      : []),
  ];
  const tool = getEntityWebPlugin(entity)?.recordToolTab;
  if (tool) links.unshift({ id: tool.id, label: tool.title });
  return [...links.slice(0, BRIDGE_LINKS - tail.length), ...tail];
}

/**
 * The Summary lens body: the page's identity row on the canvas, then the
 * shared Summary with any domain content on the record sheet,
 * matching where Full Record draws the same identity and sheet.
 */
function RecordSummaryLens<E extends GenericDetailEntity>({
  entity,
  record,
  operations,
  onOpenFullRecord,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  operations: GenericEntityDetailOperations;
  onOpenFullRecord: (sectionId?: string) => void;
}) {
  const queryClient = useQueryClient();
  const identity = usePageDetailContext()?.identity;
  const { detail } = presentationOf(queryClient, entity);
  const fullRecordLinks = useFullRecordLinks(entity, record, operations);
  const preloadedSummary = getPreloadedDetailSummary(entity);
  // SAFETY: `registerPreloadedDetailSummary` only stores `entity`'s own `EntitySummaryComponent<E>`.
  const Specialized =
    (preloadedSummary as EntitySummaryComponent<E> | undefined) ??
    resolveEntitySummaryComponent(entity);
  const props = {
    entity,
    record,
    layout: detail.summaryLayout,
    onOpenFullRecord,
    fullRecordLinks,
  };
  return (
    <div className="record-workspace" data-detail-lens="summary">
      {identity != null ? <div className="record-title">{identity}</div> : null}
      <div className="record-sheet">
        <GenericEntitySummary
          {...props}
          ownCover={entitySummaryHasCover(entity)}
          appended={entitySummaryIsAppended(entity)}
        >
          {Specialized ? (
            <Suspense fallback={<BandPending />}>
              {/* oxlint-disable-next-line react/static-components -- resolves a stable component from a module-level registry */}
              <Specialized {...props} />
            </Suspense>
          ) : null}
        </GenericEntitySummary>
      </div>
    </div>
  );
}

const LENS_OPTIONS = [
  { value: "summary", label: "Summary" },
  { value: "record", label: "Full Record" },
] as const;

/**
 * Leading identity badge for a record header: explicit emoji wins, people
 * render Rich Orchard `PersonAvatar` orbs via `MemberAvatar`, domain entities
 * elevate onto solid Rich Orchard `IconTile` badges, and unclassified entities
 * fall back to their record glyph.
 */
function DetailIdentityMark<E extends GenericDetailEntity>({
  entity,
  record,
  id,
  title,
  emoji,
  compact = false,
}: {
  entity: E;
  record: DetailRecordOf<E>;
  id: string;
  title: string;
  emoji: string | null;
  compact?: boolean;
}) {
  if (emoji) {
    return (
      <RecordEmoji
        entity={entity}
        record={record}
        emoji={emoji}
        size={compact ? 16 : 24}
      />
    );
  }
  if (entity === "ledgerParty") {
    return (
      <MemberAvatar
        ledgerPartyId={id}
        name={title}
        size={compact ? "default" : "sm"}
        className={compact ? undefined : "size-7 text-xs"}
      />
    );
  }
  const domain = domainForEntity(entity);
  if (domain) {
    const glyph = recordGlyphOf(entity, record);
    const iconField = entityRoster[entity]?.recordIconEntityField;
    const parsedIconEntity = entitySchema.safeParse(
      iconField ? readPathValue(record, iconField) : null,
    );
    const iconEntity = parsedIconEntity.success
      ? parsedIconEntity.data
      : entity;
    const iconDef = isBrowserRoutedEntity(iconEntity)
      ? entityIdentity[iconEntity]
      : null;
    if (glyph || iconDef) {
      return (
        <IconTile
          className={
            !glyph && !iconField ? "record-identity-default-mark" : undefined
          }
          size={compact ? "xs" : "sm"}
          domain={domain}
          variant="solid"
          aria-hidden="true"
        >
          {glyph ? (
            <OptionGlyph
              name={glyph}
              weight="bold"
              className={compact ? "size-3" : "size-3.5"}
            />
          ) : iconDef ? (
            <iconDef.icon weight="bold" aria-hidden="true" />
          ) : null}
        </IconTile>
      );
    }
  }
  return (
    <RecordEmoji
      entity={entity}
      record={record}
      emoji={emoji}
      size={compact ? 16 : 24}
    />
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
  const primarySection = detail.primarySection;
  const { lens, setLens } = useDetailLens(
    entity,
    primarySection ? "record" : detail.defaultLens,
  );
  const bag = detailRecordSchema.parse(record);
  const title =
    readRecordField(record, titleField, z.string().catch("")) || bag.id;
  const status = headerStatus(queryClient, entity, record);
  // A hosted native workspace confines navigation to this record; list links
  // in the trail would be dead there, and native evidence hosts expect the
  // declared RecordDetailBody bands directly rather than web lenses.
  // A hosted record keeps the web lenses, but native owns the way back.
  const nativeWorkspace = useSearch({
    from: "__root__",
    select: (search) => search.nativeWorkspace,
  });
  const hosted = nativeWorkspace !== undefined && nativeWorkspace !== "records";
  const effectiveLens = hosted ? "record" : lens;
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
  // A draft outlives a killed web process; its record reopens the editor.
  useEffect(() => {
    if (!isHostedRecords() || !editable || EditOverride) return;
    const request = editRequestFor<E>(queryClient, entity, record);
    const draftKey = hostedDraftKey(request);
    if (draftKey && readHostedDraft(draftKey, {})) setEditing(true);
    // oxlint-disable-next-line react/exhaustive-deps -- only a newly opened record restores; the page is keyed by record.
  }, []);

  const { images } = detailFiles(entity, record);
  const heroImages = detail.hero.images ? images : undefined;
  const emoji = recordEmojiOf(entity, record);
  const heroDisplayImage =
    emoji || heroImages?.length
      ? undefined
      : (rowDisplayCover(record).image ?? undefined);
  // `edit` is the page's own affordance (the hero button); every other
  // declared verb is offered from the registry, on the plate.
  const declaredVerbs = heroActions.filter(
    (verb): verb is ActionVerbId => verb !== "edit" && verb in actionVerbs,
  );
  // SAFETY: `detailEditOverrideFor` hands back this entity's own override,
  // typed against the record this page received.
  const overrideRecord = record as never;
  const lensToggle = (
    <span
      className="inline-flex"
      title="Switch Summary / Full Record (V)"
      aria-keyshortcuts="V"
    >
      <Picker
        mode="segmented"
        label="Record lens"
        options={LENS_OPTIONS}
        value={lens}
        onValueChange={(next) => {
          if (next === "summary" || next === "record") setLens(next);
        }}
      />
    </span>
  );
  const summaryAction = entitySummaryAction(entity);
  const plateActions: DetailHeroActions = {
    // Visible text stays "Edit"; the name carries the entity so the
    // control reads "Edit Ingredient" to assistive tech and tests.
    primary: (
      <span className="inline-flex items-center gap-2">
        {hosted ? null : effectiveLens === "summary" ? (
          lensToggle
        ) : (
          <span className="record-mobile-lens">{lensToggle}</span>
        )}
        {summaryAction && !hosted && effectiveLens === "record" ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setLens("summary")}
          >
            {summaryAction}
          </Button>
        ) : null}
        {editable ? (
          <Button
            variant="outline"
            size="sm"
            aria-label={`Edit ${singular}`}
            aria-keyshortcuts="E"
            title="Edit (E)"
            onClick={() => setEditing(true)}
          >
            Edit
          </Button>
        ) : null}
      </span>
    ),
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
          <DetailActionTarget entity={entity} record={record} />
        }
      />
    ),
  };

  const seededDisplayImages = useMemo(
    () => extractSeededDisplayImages(entity, record),
    [entity, record],
  );

  return (
    <EntityDisplayImagesProvider
      refs={EMPTY_DISPLAY_IMAGE_REFS}
      seeded={seededDisplayImages}
    >
      <DetailActionProvider>
        <Page
          variant="detail"
          workspace
          entity={entity}
          wayfinding={
            nativeWorkspace ? false : detailWayfinding(entity, record)
          }
          title={
            <span className="flex min-w-0 items-center gap-2">
              {((!heroImages?.length && !heroDisplayImage) || emoji) && (
                <DetailIdentityMark
                  entity={entity}
                  record={record}
                  id={bag.id}
                  title={title}
                  emoji={emoji}
                />
              )}
              <span className="min-w-0">{title}</span>
            </span>
          }
          rawData={record}
          heroImages={heroImages}
          heroDisplayImage={heroDisplayImage}
          heroNo={bag.id}
          status={
            effectiveLens === "record" ? (
              <>
                {status}
                <RecordStatus entity={entity} record={record} />
              </>
            ) : (
              status
            )
          }
          summary={
            <>
              <RecordContextLines entity={entity} record={record} />
              {absorbed ? (
                <p className="basis-full text-sm text-foreground">
                  {absorbedRecordNotice(absorbed)}{" "}
                  <EntityRefLink entity={entity} id={bag.id} name={title} />
                </p>
              ) : null}
            </>
          }
          heroActions={plateActions}
        >
          {effectiveLens === "summary" ? (
            <RecordSummaryLens
              entity={entity}
              record={record}
              operations={operations}
              onOpenFullRecord={(sectionId) => setLens("record", sectionId)}
            />
          ) : (
            <RecordDetailBody
              onOpenSummary={hosted ? undefined : () => setLens("summary")}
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
                  ) : (
                    <DetailIdentityMark
                      entity={entity}
                      record={record}
                      id={bag.id}
                      title={title}
                      emoji={null}
                      compact
                    />
                  )}
                  <span className="min-w-0 truncate">{title}</span>
                </>
              }
            />
          )}
          {editable && editing ? (
            EditOverride ? (
              <Suspense fallback={null}>
                {/* oxlint-disable-next-line react/static-components -- resolves a stable component from a module-level registry */}
                <EditOverride
                  record={overrideRecord}
                  onClose={() => setEditing(false)}
                />
              </Suspense>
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
    </EntityDisplayImagesProvider>
  );
}
