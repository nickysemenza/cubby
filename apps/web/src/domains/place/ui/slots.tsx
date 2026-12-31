import type { OutingShortcode } from "@cubby/schemas/identifiers";
import {
  PLACE_KIND_LABELS,
  type PlaceKind,
} from "@cubby/schemas/outing-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { createEntityDisplayColumns } from "~/entity/display/entity-display";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import type {
  CustomSectionPlace,
  DetailSlotComponent,
} from "~/entity/entity-detail/detail-slots";
import { HeldRows } from "~/entity/entity-detail/page/held-rows";
import {
  overviewReadSize,
  overviewRows,
} from "~/entity/entity-detail/plan/plan-detail-page";
import { entityListFor } from "~/entity/entity-list";
import { useEntityList } from "~/entity/hooks/use-entity-list";
import { useEntityFieldSave } from "~/entity/hooks/use-update-mutation";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import { ListWorkbench } from "~/entity/table/list-workbench";
import { outing } from "~/integrations/tanstack-query/generated/domains/outing.gen";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

type OutingRow = ListRowOf<"outing">;
type PlaceOutingFilters = { ids?: string[] };

const helper = createCubbyColumnHelper<OutingRow>();
const listOutings = entityListFor("outing").listQueryPlan;

function placeKindLabel(value: string): string {
  return value in PLACE_KIND_LABELS
    ? PLACE_KIND_LABELS[value as PlaceKind]
    : value;
}

function PlaceOutingsTable({
  outingIds,
  showPlaceColumn,
  place,
}: {
  outingIds: readonly OutingShortcode[];
  showPlaceColumn: boolean;
  place: CustomSectionPlace;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata("outing");
  const onSaveField = useEntityFieldSave("outing");
  const overviewLimit = place.rows;
  const pageSize =
    overviewLimit === null ? 50 : overviewReadSize(overviewLimit);

  const embeddedColumns = useMemo(() => {
    const declared =
      entityMetadata(queryClient, "outing").summary.list.embeddedColumns ?? [];
    return showPlaceColumn
      ? declared
      : declared.filter((column) => column !== "placeId");
  }, [queryClient, showPlaceColumn]);

  const initialColumnVisibility = useMemo(() => {
    const { fields, relatedViews } = entityMetadata(queryClient, "outing");
    const added = [
      "machineryStage",
      ...relatedViews.map((view) => `related:${view.key}`),
      ...fields.fields
        .filter(
          (field) =>
            field.display.list &&
            field.display.standard &&
            field.display.standard !== "name",
        )
        .map((field) => field.display.columnId ?? field.key),
    ];
    return Object.fromEntries(
      added
        .filter((id) => !embeddedColumns.includes(id))
        .map((id) => [id, false]),
    );
  }, [embeddedColumns, queryClient]);

  const columns = useMemo(
    () =>
      createCubbyColumnCollection<OutingRow>((add) => {
        createEntityDisplayColumns<OutingRow>(
          queryClient,
          "outing",
          helper,
          undefined,
          {
            only: embeddedColumns,
            skipSpecialized: true,
            onSaveField,
          },
        ).visit(add);
      }),
    [embeddedColumns, onSaveField, queryClient],
  );

  const scope = useMemo<PlaceOutingFilters>(
    () => ({ ids: [...outingIds] }),
    [outingIds],
  );

  const tableStateOptions = useMemo(
    () => ({
      initialSort: "startDate",
      initialSortDesc: true,
      initialPagination: { pageIndex: 0, pageSize },
      urlSync: false,
      readUrlState: false,
      syncPaginationToUrl: false,
    }),
    [pageSize],
  );

  const list = useEntityList<OutingRow, PlaceOutingFilters>({
    entity: "outing",
    queryOptions: listOutings,
    scopeFilters: scope,
    columns,
    initialColumnVisibility,
    hiddenFilterColumns: showPlaceColumn ? [] : ["placeId"],
    selectable: false,
    tableStateOptions,
    overviewRowsOf: (total) => overviewRows(overviewLimit, total),
    preview: { responsiveInspector: true, mobileBehavior: "sheet" },
  });

  const { preview, floatingInspector, closePreview, ...inspection } =
    list.inspection;
  const model =
    overviewLimit !== null
      ? {
          ...list.workbench,
          infiniteScroll: {
            ...list.workbench.infiniteScroll,
            hasNextPage: false,
          },
        }
      : list.workbench;

  return (
    <ListWorkbench<OutingRow>
      model={model}
      mode="embedded"
      toolbarMode="none"
      showColumnMenu={false}
      ariaLabel="Outings"
      heldRows={
        list.heldRows && {
          note: <HeldRows {...list.heldRows} />,
          total: list.heldRows.total,
        }
      }
      onRowClick={inspection.onRowClick}
      onRowHover={inspection.onRowHover}
      onRowHoverEnd={inspection.onRowHoverEnd}
      currentRowId={preview?.rowKey ?? preview?.id}
      inspector={{
        title: preview?.name ?? "Outing",
        content: floatingInspector,
        onClose: closePreview,
      }}
    />
  );
}

export const PlaceOutingsSlot: DetailSlotComponent<"place"> = ({
  record: place,
  place: sectionPlace,
}) => {
  const [includeDescendants, setIncludeDescendants] = useState(true);
  const [knownSubPlaces, setKnownSubPlaces] = useState<{
    placeId: string;
    has: boolean;
  }>({ placeId: place.id, has: false });

  const placeOutingsQuery = useQuery({
    ...outing.placeOutings.queryOptions({
      placeId: place.id,
      includeDescendants,
    }),
    placeholderData: (previous) =>
      previous?.placeId === place.id ? previous : undefined,
  });
  const data = placeOutingsQuery.data;
  const loadedHasSubPlaces = (data?.childPlaces.length ?? 0) > 0;

  useEffect(() => {
    if (loadedHasSubPlaces) {
      setKnownSubPlaces((prev) =>
        prev.placeId === place.id && prev.has
          ? prev
          : { placeId: place.id, has: true },
      );
    }
  }, [loadedHasSubPlaces, place.id]);

  const hasSubPlaces =
    loadedHasSubPlaces ||
    (knownSubPlaces.placeId === place.id && knownSubPlaces.has);
  const outingIds = useMemo(
    () => (data?.outings ?? []).map((item) => item.id),
    [data?.outings],
  );
  const showPlaceColumn =
    (includeDescendants && hasSubPlaces) ||
    (data?.outings ?? []).some(
      (item) => item.placeName && item.placeName !== place.name,
    );

  return (
    <Stack gap="sm">
      {place.ancestors.length > 1 && (
        <Row align="center" wrap gap="xs">
          {[...place.ancestors].reverse().map((ancestor, index) => (
            <Row key={ancestor.id} align="center" gap="xs">
              {index > 0 && (
                <span aria-hidden className="text-xs text-muted-foreground">
                  /
                </span>
              )}
              <EntityRefLink
                entity="place"
                id={ancestor.id}
                name={ancestor.name}
                qualifier={placeKindLabel(ancestor.kind)}
              />
            </Row>
          ))}
        </Row>
      )}

      {hasSubPlaces && (
        <Row align="center" justify="between" gap="xs">
          <Description size="xs">
            {data && data.outings.length > 0
              ? countLabel(data.outings.length, "outing")
              : null}
          </Description>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-pressed={includeDescendants}
            onClick={() => setIncludeDescendants((value) => !value)}
            className="text-xs text-link aria-pressed:bg-well aria-pressed:text-foreground"
          >
            Include sub-places
          </Button>
        </Row>
      )}

      {placeOutingsQuery.isPending ? (
        <LoadingLine label="Loading outings…" />
      ) : placeOutingsQuery.isError ? (
        <InlineLoadFailure
          title="outings"
          error={placeOutingsQuery.error}
          onRetry={() => {
            void placeOutingsQuery.refetch();
          }}
        />
      ) : outingIds.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No outings recorded at this place
          {includeDescendants && hasSubPlaces ? " or its sub-places" : ""} yet.
        </p>
      ) : (
        <PlaceOutingsTable
          outingIds={outingIds}
          showPlaceColumn={showPlaceColumn}
          place={sectionPlace}
        />
      )}
    </Stack>
  );
};
