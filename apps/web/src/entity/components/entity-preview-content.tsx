import {
  dataCheck,
  dataCheckLabel,
  dataQuality,
} from "@cubby/schemas/data-quality";
import { entityRefKey, entitySchema, type Entity } from "@cubby/schemas/entity";
import type { BrowserRoutedEntity } from "@cubby/schemas/entity-manifest";
import { entityRoster } from "@cubby/schemas/entity-roster";
import {
  imageUrlSummary,
  shouldContainImageFit,
  type ImageUrlSummary,
} from "@cubby/schemas/image-summary";
import { recipeMeta, recipeSource } from "@cubby/schemas/recipe-shared";
import type { FoodSummaryWithLinkedProducts } from "@cubby/schemas/usda";
import { dataTypeLabel } from "@cubby/schemas/usda-food";
import {
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { Suspense, useEffect } from "react";
import { z } from "zod";

import type { EntityActionRow } from "~/entity/actions/entity-actions";
import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { recordEmojiOf } from "~/entity/components/record-emoji";
import { entityPreviewFacts } from "~/entity/display/entity-display";
import { heroChipLabel } from "~/entity/display/enum-field-display";
import {
  EntityIcon,
  entities,
  entityDetailParams,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import { entityDetailFor } from "~/entity/entity-detail";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { fdcIdFromParam } from "~/entity/entity-query";
import {
  readDisplayReferenceField,
  readRecordField,
} from "~/entity/entity-references";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import type { EntityDetailByEntity } from "~/entity/model/detail-contracts";
import {
  RecipeSourceLink,
  sourceLabel,
} from "~/entity/presentation/recipe-source";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { usdaFood } from "~/integrations/tanstack-query/generated/domains/usdaFood.gen";
import { dataQualityStatusLabel } from "~/lib/data-quality-options";
import { servingBasisUnit } from "~/lib/unit-mapping-utils";
import { dataTypeColor, UsdaDataTypeDot } from "~/lib/usda-data-type";
import { Eyebrow } from "~/ui/primitives/eyebrow";

import {
  LinkedRecordLead,
  LinkedRecordProvider,
  useLinkedRecord,
} from "../preview/linked-record-context";
import {
  type BodyBlock,
  ManifestCard,
  type ManifestCardProps,
  PreviewIdentityHeader,
  PreviewLoading,
} from "../preview/manifest-card";
import { PreviewQuery } from "../preview/preview-query";

type EntityPreviewDensity = "compact" | "rich";

type CompactPreviewPresentation = {
  density?: EntityPreviewDensity;
  includeRelations?: boolean;
  excludeRelationTargets?: readonly Entity[];
  showOpenAction?: boolean;
  showIdentityHeader?: boolean;
  seedName?: string;
  onNameResolved?: (name: string) => void;
  /** The inspector reuses this successful detail payload for its actions. */
  onRecordResolved?: (record: EntityActionRow | undefined) => void;
};

type StandardPreviewPresentation = Required<
  Pick<
    CompactPreviewPresentation,
    "density" | "includeRelations" | "showOpenAction" | "showIdentityHeader"
  >
> &
  Pick<
    CompactPreviewPresentation,
    | "excludeRelationTargets"
    | "seedName"
    | "onNameResolved"
    | "onRecordResolved"
  >;

function ResolvedManifestCard({
  card,
  record,
  showOpenAction,
  showIdentityHeader,
  onNameResolved,
  onRecordResolved,
}: Pick<
  CompactPreviewPresentation,
  | "showOpenAction"
  | "showIdentityHeader"
  | "onNameResolved"
  | "onRecordResolved"
> & {
  card: ManifestCardProps;
  record: EntityActionRow;
}) {
  useEffect(() => {
    onNameResolved?.(card.name);
  }, [card.name, onNameResolved]);
  useEffect(() => {
    onRecordResolved?.(record);
  }, [onRecordResolved, record]);

  return (
    <ManifestCard
      {...card}
      showOpenAction={showOpenAction}
      showIdentityHeader={showIdentityHeader}
    />
  );
}

// The generic card: a record's manifest hero (unified EntityIdentityMark,
// chip → identity, breadcrumb → cross-link, images → thumb), its declared
// preview facts (`entityPreviewFacts`), inline related records, and quality.
// usda-food keeps its own card: it is the external USDA catalog read by fdc_id.

type ManifestPreviewEntity = Exclude<BrowserRoutedEntity, "usda-food">;

const titleValue = z.string().nullish();
const recordId = z.string();
const displayImageList = z.array(imageUrlSummary).nullish();

const RELATION_TARGET_PRIORITY: Partial<Record<Entity, number>> = {
  expense: 1,
  inventory: 2,
  recipe: 3,
  product: 4,
  purchase: 5,
  vendor: 6,
  meal: 7,
  task: 8,
  project: 9,
  financialTransaction: 10,
  location: 11,
};

function relationPriority(target: Entity): number {
  return RELATION_TARGET_PRIORITY[target] ?? 50;
}

function nodeTrailingMeta(metadata: Record<string, string>): string | null {
  for (const key of ["cost", "total", "amount", "location", "date", "status"]) {
    const val = metadata[key];
    if (val) return val;
  }
  const first = Object.values(metadata).find(Boolean);
  return first ?? null;
}

function PreviewRelatedRecords({
  entity,
  id,
  density,
  excludeTargets,
  shown,
}: {
  entity: ManifestPreviewEntity;
  id: string;
  density: EntityPreviewDensity;
  excludeTargets?: readonly Entity[];
  /** Records the card's facts already name; a branch of only those repeats them. */
  shown: ReadonlySet<string>;
}) {
  const supported = entityRoster[entity].graph;
  const query = useQuery({
    ...entityGraph.graph.queryOptions({
      roots: [{ entityKind: entity, entityId: id }],
      limit: 3,
    }),
    enabled: supported,
  });

  if (!supported || !query.data) return null;

  const excluded = new Set<Entity>(["image", ...(excludeTargets ?? [])]);
  const nodeByKey = new Map(
    query.data.nodes.map((node) => [
      entityRefKey(node.entityKind, node.entityId),
      node,
    ]),
  );

  const branches = query.data.branches
    .filter(
      (branch) =>
        branch.totalCount > 0 &&
        branch.items.length > 0 &&
        !excluded.has(branch.target) &&
        !(
          branch.totalCount === branch.items.length &&
          branch.items.every((ref) =>
            shown.has(entityRefKey(ref.entityKind, ref.entityId)),
          )
        ),
    )
    .toSorted(
      (a, b) =>
        relationPriority(a.target) - relationPriority(b.target) ||
        b.totalCount - a.totalCount,
    )
    .slice(0, density === "rich" ? 3 : 1);

  if (branches.length === 0) return null;

  const maxItems = 3;

  return (
    <div className="flex flex-col gap-2">
      {branches.map((branch) => {
        const items = branch.items.slice(0, maxItems).flatMap((ref) => {
          const node = nodeByKey.get(
            entityRefKey(ref.entityKind, ref.entityId),
          );
          return node ? [node] : [];
        });
        if (items.length === 0) return null;
        const remaining = branch.totalCount - items.length;
        const singleNode = items[0];
        if (density === "compact" && branch.totalCount === 1 && singleNode) {
          const trailing = nodeTrailingMeta(singleNode.metadata);
          return (
            <LinkedRecordProvider
              key={branch.relationshipKey}
              value={{ relationship: branch.label }}
            >
              <div
                data-slot="preview-related-single"
                className="flex min-w-0 items-center gap-2 border-t border-border pt-1.5 text-xs"
              >
                <Eyebrow as="span" className="shrink-0">
                  {branch.label}
                </Eyebrow>
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <EntityIdentityMark
                    entity={singleNode.entityKind}
                    id={singleNode.entityId}
                    name={singleNode.label}
                    displayImage={singleNode.image ?? null}
                    size="inline"
                  />
                  <span className="min-w-0 flex-1 truncate">
                    <EntityRefLink
                      entity={singleNode.entityKind}
                      id={singleNode.entityId}
                      name={singleNode.label}
                      displayImage={singleNode.image ?? null}
                      bare
                      className="truncate font-medium"
                    />
                  </span>
                </div>
                {trailing && (
                  <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
                    {trailing}
                  </span>
                )}
              </div>
            </LinkedRecordProvider>
          );
        }
        return (
          <div key={branch.relationshipKey} className="flex flex-col gap-1">
            <div className="flex items-baseline justify-between gap-2">
              <Eyebrow as="span">{branch.label}</Eyebrow>
              {branch.totalCount > 1 && (
                <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                  {branch.totalCount}
                </span>
              )}
            </div>
            <LinkedRecordProvider value={{ relationship: branch.label }}>
              <div className="flex flex-col divide-y divide-border border-y border-border">
                {items.map((node) => {
                  const trailing = nodeTrailingMeta(node.metadata);
                  return (
                    <div
                      key={entityRefKey(node.entityKind, node.entityId)}
                      className="flex min-w-0 items-center gap-1.5 py-1 text-xs"
                    >
                      <EntityIdentityMark
                        entity={node.entityKind}
                        id={node.entityId}
                        name={node.label}
                        displayImage={node.image ?? null}
                        size="inline"
                      />
                      <span className="min-w-0 flex-1 truncate">
                        <EntityRefLink
                          entity={node.entityKind}
                          id={node.entityId}
                          name={node.label}
                          displayImage={node.image ?? null}
                          bare
                          className="truncate font-medium"
                        />
                      </span>
                      {trailing && (
                        <span className="shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
                          {trailing}
                        </span>
                      )}
                    </div>
                  );
                })}
                {remaining > 0 && (
                  <span className="py-1 font-mono text-2xs text-muted-foreground">
                    +{remaining} more
                  </span>
                )}
              </div>
            </LinkedRecordProvider>
          </div>
        );
      })}
    </div>
  );
}

/** Structured sources supplement the manifest's ordinary parent references. */
function previewSource(entity: ManifestPreviewEntity, data: object) {
  if (entity !== "recipe") return null;
  const source = readRecordField(data, "source", recipeSource.nullish());
  if (!sourceLabel(source)) return null;
  const page =
    source?.type === "book"
      ? readRecordField(data, "meta", recipeMeta.nullish())?.page
      : null;
  return (
    <div className="flex min-w-0 items-baseline gap-2 text-xs text-muted-foreground">
      <RecipeSourceLink
        source={source}
        className="[&>span]:[overflow-wrap:anywhere] [&>span]:whitespace-normal"
      />
      {page && <span className="shrink-0">p. {page}</span>}
    </div>
  );
}

/** The records the declared preview facts link to. */
function previewFactRecords(
  queryClient: QueryClient,
  entity: ManifestPreviewEntity,
  data: object,
): ReadonlySet<string> {
  const { preview } = entityMetadata(queryClient, entity).summary.detail;
  const { fields } = entityMetadata(queryClient, entity).fields;
  return new Set(
    fields
      .filter((field) => preview.includes(field.key))
      .flatMap((field) => {
        const reference = readDisplayReferenceField(data, field);
        const target = entitySchema.safeParse(reference?.entity).data;
        return reference && target
          ? reference.items.map((item) => entityRefKey(target, item.id))
          : [];
      }),
  );
}

function manifestPreviewCard<E extends ManifestPreviewEntity>(
  queryClient: QueryClient,
  entity: E,
  data: EntityDetailByEntity[E],
  resolvedImage: ImageUrlSummary | null,
  density: EntityPreviewDensity,
): ManifestCardProps {
  const presentation = entityMetadata(queryClient, entity).summary;
  const { hero } = presentation.detail;
  const fields = entityMetadata(queryClient, entity).fields.fields;
  const field = (key: string | null) =>
    key === null
      ? undefined
      : fields.find((candidate) => candidate.key === key);
  const id = readRecordField(data, "id", recordId);
  const name = readRecordField(data, presentation.titleField, titleValue) ?? id;
  const chipField = field(hero.chip);
  const breadcrumbField = field(hero.breadcrumb);
  const breadcrumb = breadcrumbField
    ? readDisplayReferenceField(data, breadcrumbField)
    : null;
  const recordThumb = hero.images
    ? readRecordField(data, "displayImages", displayImageList)?.[0]?.url
    : undefined;
  // Compact cards already display the unified EntityIdentityMark logo/photo in
  // the header, so skip a 96px banner for logo-contained marks on hover.
  const showBannerThumb =
    Boolean(recordThumb) &&
    (density === "rich" || !shouldContainImageFit({ entityKind: entity }));
  const stats = entityPreviewFacts(
    queryClient,
    entity,
    data,
    density === "rich" ? 10 : 6,
  );
  const quality = readRecordField(data, "dataQuality", dataQuality.nullish());

  const body: BodyBlock[] = [];
  if (showBannerThumb && recordThumb)
    body.push({ kind: "thumb", url: recordThumb });
  if (stats.length > 0)
    body.push({
      kind: "stats",
      stats,
      layout: density === "rich" ? "list" : "grid",
    });
  if (quality && (density === "rich" || quality.gaps.length > 0)) {
    body.push({
      kind: "quality",
      statusLabel: dataQualityStatusLabel(quality.status),
      score: quality.score ?? null,
      gaps: quality.gaps.map((gap) => {
        const check = dataCheck.safeParse(gap.check);
        return check.success ? dataCheckLabel[check.data] : gap.check;
      }),
    });
  }
  const target = entitySchema.safeParse(breadcrumb?.entity).data;
  return {
    entity,
    routeParam: id,
    icon: (
      <EntityIdentityMark
        entity={entity}
        id={id}
        name={name}
        emoji={recordEmojiOf(entity, data)}
        record={data}
        displayImage={resolvedImage}
        pixels={density === "rich" ? 28 : 20}
      />
    ),
    name,
    tag: presentation.singular,
    source: previewSource(entity, data),
    identity: chipField
      ? (heroChipLabel(queryClient, entity, data, chipField) ?? undefined)
      : undefined,
    crossLinks:
      breadcrumb && target && isBrowserRoutedEntity(target)
        ? breadcrumb.items.map((item) => ({
            to: entities[target].routes.detail,
            params: entityDetailParams(item.id),
            icon: <EntityIcon entity={target} size={12} />,
            label: item.name ?? item.id,
          }))
        : undefined,
    body: body.length > 0 ? body : undefined,
  };
}

// ── USDA food ───────────────────────────────────────────────────────────────

function toUsdaCard(
  fdcId: number,
  data: FoodSummaryWithLinkedProducts,
): ManifestCardProps {
  const dataType = data.foodInfo.data_type;
  const brand =
    data.brandedFoodInfo?.brand_name ??
    data.brandedFoodInfo?.brand_owner ??
    undefined;
  const linkedProduct = data.linkedProducts[0];

  return {
    entity: "usda-food",
    routeParam: String(fdcId),
    icon: dataType ? (
      <EntityIcon
        entity="usda-food"
        size={14}
        style={{ color: dataTypeColor(dataType) }}
      />
    ) : (
      <EntityIcon entity="usda-food" size={14} />
    ),
    name: data.foodInfo.description || "Unnamed Food",
    tag: entities["usda-food"].label,
    identity: dataType ? (
      <>
        <UsdaDataTypeDot dataType={dataType} />
        {dataTypeLabel(dataType)}
        {brand && <span>· {brand}</span>}
      </>
    ) : undefined,
    crossLinks: linkedProduct
      ? [
          {
            to: "/products/$shortcode",
            params: { shortcode: linkedProduct.id },
            icon: <EntityIcon entity="product" size={12} />,
            label: linkedProduct.name ?? "Product",
          },
        ]
      : undefined,
    body: [
      {
        kind: "nutrients",
        label: `Per 100 ${servingBasisUnit(data) === "ml" ? "mL" : "g"}`,
        nutrients: data.nutritionInfo.nutrientsPer100,
      },
    ],
  };
}

function UsdaFoodPreviewContent({
  fdcId,
  showOpenAction = true,
  showIdentityHeader = true,
  seedName,
  onNameResolved,
  onRecordResolved,
}: { fdcId: number } & CompactPreviewPresentation) {
  const query = useQuery(usdaFood.detail.queryOptions({ id: fdcId }));
  const identity = showIdentityHeader ? (
    <PreviewIdentityHeader
      icon={<EntityIcon entity="usda-food" className="size-4" />}
      title={seedName?.trim() || `USDA ${fdcId}`}
      tag="Food"
    />
  ) : undefined;

  return (
    <PreviewQuery
      query={query}
      label="Food"
      identity={identity}
      onUnavailable={onRecordResolved}
    >
      {(data) => (
        <ResolvedManifestCard
          card={toUsdaCard(fdcId, data)}
          record={{ ...data, id: String(fdcId) }}
          showOpenAction={showOpenAction}
          showIdentityHeader={showIdentityHeader}
          onNameResolved={onNameResolved}
          onRecordResolved={onRecordResolved}
        />
      )}
    </PreviewQuery>
  );
}

// ── Generic dispatch ────────────────────────────────────────────────────────

function ManifestPreviewContent<E extends ManifestPreviewEntity>({
  entity,
  id,
  density,
  includeRelations,
  excludeRelationTargets,
  showOpenAction,
  showIdentityHeader,
  seedName,
  onNameResolved,
  onRecordResolved,
}: { entity: E; id: string } & StandardPreviewPresentation) {
  const queryClient = useQueryClient();
  useEntityMetadata(entity);
  const query = useQuery(entityDetailFor(entity, "inspector").queryOptions(id));
  const detailImage = query.data
    ? (readRecordField(query.data, "displayImages", displayImageList)?.[0] ??
      undefined)
    : undefined;
  const resolvedImage = useEntityDisplayImage(
    { entityKind: entity, entityId: id },
    detailImage,
  );
  const singular = entityMetadata(queryClient, entity).summary.singular;
  const identity = showIdentityHeader ? (
    <PreviewIdentityHeader
      icon={
        <EntityIdentityMark
          entity={entity}
          id={id}
          name={seedName ?? id}
          displayImage={resolvedImage}
          pixels={20}
        />
      }
      title={seedName?.trim() || id}
      tag={singular}
    />
  ) : undefined;
  return (
    <PreviewQuery
      query={query}
      label={singular}
      identity={identity}
      onUnavailable={onRecordResolved}
    >
      {(data) => (
        <div className="flex min-w-0 flex-col gap-2">
          <ResolvedManifestCard
            card={manifestPreviewCard(
              queryClient,
              entity,
              data,
              resolvedImage,
              density,
            )}
            record={data}
            showOpenAction={showOpenAction}
            showIdentityHeader={showIdentityHeader}
            onNameResolved={onNameResolved}
            onRecordResolved={onRecordResolved}
          />
          {includeRelations && (
            <PreviewRelatedRecords
              entity={entity}
              id={id}
              density={density}
              excludeTargets={excludeRelationTargets}
              shown={previewFactRecords(queryClient, entity, data)}
            />
          )}
        </div>
      )}
    </PreviewQuery>
  );
}

/**
 * A record's preview. Reached through a link, it leads with that relationship;
 * links inside it start their own.
 */
export function EntityPreviewContent(
  props: {
    entity: BrowserRoutedEntity;
    id: string;
  } & CompactPreviewPresentation,
) {
  const linked = useLinkedRecord();
  if (!linked) return <RecordPreview {...props} />;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="border-b border-border pb-1.5">
        <LinkedRecordLead id={props.id} linked={linked} />
      </div>
      <LinkedRecordProvider value={null}>
        <RecordPreview {...props} />
      </LinkedRecordProvider>
    </div>
  );
}

function RecordPreview({
  entity,
  id,
  density = "compact",
  includeRelations = true,
  excludeRelationTargets,
  showOpenAction = true,
  showIdentityHeader = true,
  seedName,
  onNameResolved,
  onRecordResolved,
}: { entity: BrowserRoutedEntity; id: string } & CompactPreviewPresentation) {
  // usda-food is the external USDA catalog (fdc_id, no kernel get). Every
  // other entity is a uniform detail fetch, keyed here so switching entities
  // remounts rather than changing the query a single instance holds.
  if (entity === "usda-food")
    return (
      <UsdaFoodPreviewContent
        fdcId={fdcIdFromParam(id)}
        density={density}
        showOpenAction={showOpenAction}
        showIdentityHeader={showIdentityHeader}
        seedName={seedName}
        onNameResolved={onNameResolved}
        onRecordResolved={onRecordResolved}
      />
    );
  return (
    // A type's metadata loads on first use. Its own boundary keeps that wait
    // from suspending the pane around the preview.
    <Suspense fallback={<PreviewLoading />}>
      <ManifestPreviewContent
        key={entity}
        entity={entity}
        id={id}
        density={density}
        includeRelations={includeRelations}
        excludeRelationTargets={excludeRelationTargets}
        showOpenAction={showOpenAction}
        showIdentityHeader={showIdentityHeader}
        seedName={seedName}
        onNameResolved={onNameResolved}
        onRecordResolved={onRecordResolved}
      />
    </Suspense>
  );
}
