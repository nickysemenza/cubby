import { type EntityRef, entitySchema } from "@cubby/schemas/entity";
import type { CompiledEntityPresentation } from "@cubby/schemas/entity-definitions/presentation-types";
import { type EntityFieldModel } from "@cubby/schemas/entity-fields";
import { entityAttachmentRead } from "@cubby/schemas/entity-read-media";
import { entityRoster } from "@cubby/schemas/entity-roster";
// Keep the catalog constructor and its universal metadata off the detail entry.
import { absorbedRecordNotice } from "@cubby/schemas/field-envelope-presentation";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useLocation, useSearch } from "@tanstack/react-router";
import { Suspense, useEffect, useMemo, useState } from "react";
import { z } from "zod";

import { EntityCover } from "~/entity/components/entity-cover";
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
import {
  entityIdentity,
  isBrowserRoutedEntity,
} from "~/entity/entity-identity";
import {
  EntityDisplayImagesProvider,
  extractSeededDisplayImages,
} from "~/entity/entity-media/entity-display-images";
import { readRecordField } from "~/entity/entity-references";
import {
  entityMetadata,
  peekEntityMetadata,
  useEntityMetadata,
} from "~/entity/metadata";
import { rowDisplayCover } from "~/entity/model/row-display-cover";
import { DetailPagePending } from "~/entity/navigation/route-pending";
import type { DetailHeroActions } from "~/entity/page/entity-page-header";
import { Page, usePageDetailContext } from "~/entity/page/page";
import { negotiatedDetail } from "~/entity/presentation/negotiated-detail";
import { readPathValue } from "~/entity/read-path";
import type { ProvisionalDetailRow } from "~/entity/routing/detail-loader";
import { isHostedRecords } from "~/lib/native-workspace/records";
import { IconTile } from "~/ui/domain/icon-tile";
import {
  KindExplanation,
  KindTag,
  OptionGlyph,
} from "~/ui/domain/option-glyph";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { DetailSpecPlateLoading } from "~/ui/primitives/loading-skeletons";
import { domainForEntity } from "~/ui/surfaces/domain-wayfinding";
import { Panel } from "~/ui/surfaces/panel";

import { actionVerbs, type ActionVerbId } from "../actions/action-verbs";
import { EntityActionButtons } from "../actions/entity-actions";
import { DetailActionProvider, DetailActionTarget } from "./detail-action-bar";
import { detailEditOverrideFor } from "./detail-edit-overrides";
import type { DetailRecordOf, GenericDetailEntity } from "./detail-record";
import { detailFiles, RecordStatus } from "./generic-entity-summary";
import { canHeroEdit, permittedEdit } from "./page/page-actions";
import type { PageOperations } from "./page/page-operations";
import { RecordPageBody } from "./page/record-page-body";
import {
  RecordContextLines,
  recordKindOf,
  recordStateOf,
} from "./record-header";

/** What every detail read carries that the generic page reads by name. */
const detailRecordSchema = z.looseObject({
  id: z.string(),
  attachments: z.array(entityAttachmentRead).optional(),
});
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
 * Beside the title and state: the kind tag, and the declared hero chip when
 * the record has no state.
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

const EMPTY_DISPLAY_IMAGE_REFS: readonly EntityRef[] = [];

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

function ProvisionalWorkspaceBody({ label }: { label: string }) {
  const identity = usePageDetailContext()?.identity;
  return (
    <div className="record-workspace" data-provisional-detail="true">
      {identity ? <div className="record-title">{identity}</div> : null}
      <Panel tone="record" className="record-card-flush">
        <DetailSpecPlateLoading label={label} showHeading={false} />
      </Panel>
    </div>
  );
}

/**
 * Provisional hero rendered during client-side navigation while authoritative
 * `entity.detail` resolves in parallel with Wave 2 sidecars. Strictly omits
 * all edit, action, and mutation controls until the authoritative record lands.
 */
export function ProvisionalEntityDetail<E extends GenericDetailEntity>({
  entity,
  provisional,
  shortcode,
}: {
  entity: E;
  provisional: ProvisionalDetailRow;
  shortcode: string;
}) {
  const queryClient = useQueryClient();
  const metadata = peekEntityMetadata(queryClient, entity);
  const nativeWorkspace = useSearch({
    from: "__root__",
    select: (search) => search.nativeWorkspace,
  });
  if (!metadata) return <DetailPagePending />;
  const { titleField } = metadata.summary;
  const title =
    readRecordField(provisional, titleField, z.string().catch("")) || shortcode;
  const emoji = recordEmojiOf(entity, provisional);
  const heroDisplayImage = emoji
    ? undefined
    : (rowDisplayCover(provisional).image ?? undefined);
  // SAFETY: `headerStatus`, `detailWayfinding`, and `DetailIdentityMark` only
  // read declared fields through null-safe helpers, returning `null`/`undefined`
  // when a selected list projection omits them.
  const partialRecord = provisional as DetailRecordOf<E>;
  const status = headerStatus(queryClient, entity, partialRecord);
  return (
    <Page
      variant="detail"
      workspace
      entity={entity}
      wayfinding={
        nativeWorkspace ? false : detailWayfinding(entity, partialRecord)
      }
      title={
        <span className="flex min-w-0 items-center gap-2">
          {(!heroDisplayImage || emoji) && (
            <DetailIdentityMark
              entity={entity}
              record={partialRecord}
              id={shortcode}
              title={title}
              emoji={emoji}
            />
          )}
          <span
            className={
              entity === "product" ? "line-clamp-2 min-w-0" : "min-w-0"
            }
            title={title}
          >
            {title}
          </span>
        </span>
      }
      heroDisplayImage={heroDisplayImage}
      heroNo={shortcode}
      status={status}
    >
      <ProvisionalWorkspaceBody label={`Loading ${title} details…`} />
    </Page>
  );
}

/** One record's page: its header and actions over the declared sections. */
export function GenericEntityDetail<E extends GenericDetailEntity>({
  entity,
  record,
  operations = {},
}: {
  entity: E;
  record: DetailRecordOf<E>;
  operations?: PageOperations;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata(entity);
  const { detail, titleField, singular } = presentationOf(queryClient, entity);
  const bag = detailRecordSchema.parse(record);
  const title =
    readRecordField(record, titleField, z.string().catch("")) || bag.id;
  const kind = recordKindOf(queryClient, entity, record);
  const status = headerStatus(queryClient, entity, record);
  // A hosted native workspace confines navigation to this record: list links
  // in the trail would be dead there.
  const nativeWorkspace = useSearch({
    from: "__root__",
    select: (search) => search.nativeWorkspace,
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
  const presentation = negotiatedDetail(record, "page");
  const heroActions: readonly string[] =
    presentation?.actions ?? detail.hero.actions;
  const onEdit = permittedEdit(
    { ...record, id: bag.id },
    canHeroEdit(entity, heroActions, EditOverride !== undefined)
      ? () => setEditing(true)
      : null,
  );
  // A draft outlives a killed web process; its record reopens the editor.
  useEffect(() => {
    if (!isHostedRecords() || !onEdit || EditOverride) return;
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
    (verb): verb is ActionVerbId =>
      verb !== "edit" && Object.hasOwn(actionVerbs, verb),
  );
  // SAFETY: `detailEditOverrideFor` hands back this entity's own override,
  // typed against the record this page received.
  const overrideRecord = record as never;
  const plateActions: DetailHeroActions = {
    // Visible text stays "Edit"; the name carries the entity so the
    // control reads "Edit Ingredient" to assistive tech and tests.
    primary: (
      <span className="inline-flex items-center gap-2">
        {onEdit ? (
          <Button
            variant="outline"
            size="sm"
            aria-label={`Edit ${singular}`}
            aria-keyshortcuts="E"
            title="Edit (E)"
            onClick={onEdit}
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
              <span
                className={
                  entity === "product" ? "line-clamp-2 min-w-0" : "min-w-0"
                }
                title={title}
              >
                {title}
              </span>
            </span>
          }
          rawData={record}
          heroImages={heroImages}
          heroDisplayImage={heroDisplayImage}
          heroNo={bag.id}
          status={
            <>
              {status}
              <RecordStatus entity={entity} record={record} />
            </>
          }
          summary={
            <>
              <RecordContextLines entity={entity} record={record} />
              {kind?.explanation ? (
                <div className="basis-full">
                  <KindExplanation
                    option={kind}
                    explanation={kind.explanation}
                  />
                </div>
              ) : null}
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
          <RecordPageBody
            key={entity}
            surface="page"
            entity={entity}
            record={record}
            operations={operations}
            onEdit={onEdit}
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
          {editing ? (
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
