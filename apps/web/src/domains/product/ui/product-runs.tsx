import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProductShortcode } from "@cubby/schemas/identifiers";
import { isServiceProductFeature } from "@cubby/schemas/product-category-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";

import { createEntityDisplayColumns } from "~/entity/display/entity-display";
import type { ListRowOf } from "~/entity/display/list-renderer-types";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { entityListFor } from "~/entity/entity-list";
import { entityListSearch } from "~/entity/entity-list-href";
import { useEntityList } from "~/entity/hooks/use-entity-list";
import { useEntityFieldSave } from "~/entity/hooks/use-update-mutation";
import { entityMetadata, useEntityMetadata } from "~/entity/metadata";
import { ListWorkbench } from "~/entity/table/list-workbench";
import { formatPlainDate } from "~/lib/date-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { RecordDot, RecordList, RecordRow } from "~/ui/domain/record-list";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Stack } from "~/ui/surfaces/stack";

type PurchaseRow = ListRowOf<"purchase">;
type ProductPurchaseFilters = { productId?: ProductShortcode };

const purchaseHelper = createCubbyColumnHelper<PurchaseRow>();
const listPurchases = entityListFor("purchase").listQueryPlan;

const PURCHASE_EVIDENCE_TABLE_STATE = {
  initialSort: "date",
  initialSortDesc: true,
  initialPagination: { pageIndex: 0, pageSize: 25 },
  urlSync: false,
  readUrlState: false,
  syncPaginationToUrl: false,
} as const;

function JourneyStep({
  label,
  detail,
  complete,
}: {
  label: string;
  detail: string;
  complete: boolean;
}) {
  return (
    <RecordRow
      leading={
        <RecordDot
          state={complete ? "done" : "not_reached"}
          label={complete ? "Done" : "Not yet"}
        />
      }
      primary={<span className="font-medium">{label}</span>}
      secondary={detail}
      clip={false}
    />
  );
}

function projectProductOwnership(
  product: Parameters<DetailSlotComponent<"product">>[0]["record"],
) {
  return {
    service: isServiceProductFeature(
      fieldValueOf(product.fields.categoryFeature),
    ),
    evidence: product.ownershipEvidence,
    ownPhotos: product.attachments.filter((image) => image.source === "own")
      .length,
  };
}

/** One-line summary in the folded Ownership & evidence section heading. */
export const ProductOwnershipSummary: DetailSlotComponent<"product"> = ({
  record: product,
}) => {
  const { service, evidence, ownPhotos } = projectProductOwnership(product);
  const status = service
    ? "Tracked via expenses"
    : evidence.state === "exited"
      ? evidence.exitedAt
        ? `Exited ${formatPlainDate(evidence.exitedAt)}`
        : "Ownership ended"
      : evidence.state === "owned"
        ? "Owned"
        : "Ownership uncertain";
  const parts = [
    status,
    !service && ownPhotos > 0 ? countLabel(ownPhotos, "photo") : null,
  ].filter(Boolean);
  return (
    <span className="max-w-72 truncate text-xs text-muted-foreground tabular-nums">
      {parts.join(" · ")}
    </span>
  );
};

function ProductPurchaseEvidence({
  productId,
}: {
  productId: ProductShortcode;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata("purchase");
  const onSaveField = useEntityFieldSave("purchase");

  const embeddedColumns = useMemo(
    () =>
      (
        entityMetadata(queryClient, "purchase").summary.list.embeddedColumns ??
        []
      ).filter((column) => column !== "products"),
    [queryClient],
  );

  const initialColumnVisibility = useMemo(() => {
    const { fields, relatedViews } = entityMetadata(queryClient, "purchase");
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
      createCubbyColumnCollection<PurchaseRow>((add) => {
        createEntityDisplayColumns<PurchaseRow>(
          queryClient,
          "purchase",
          purchaseHelper,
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

  const scope = useMemo<ProductPurchaseFilters>(
    () => ({ productId }),
    [productId],
  );

  const list = useEntityList<PurchaseRow, ProductPurchaseFilters>({
    entity: "purchase",
    queryOptions: listPurchases,
    scopeFilters: scope,
    columns,
    initialColumnVisibility,
    hiddenFilterColumns: ["related:purchase.products", "productId"],
    selectable: false,
    tableStateOptions: PURCHASE_EVIDENCE_TABLE_STATE,
    preview: { responsiveInspector: true, mobileBehavior: "sheet" },
  });

  const filtered = list.workbench.table.state.columnFilters.length > 0;
  if (list.workbench.isLoading && list.data.length === 0) {
    return <LoadingLine label="Loading purchase evidence…" />;
  }
  if (list.workbench.error && list.data.length === 0) {
    return (
      <InlineLoadFailure
        title="purchase evidence"
        error={list.workbench.error}
        onRetry={() => {
          void list.workbench.refreshControls.onRefresh();
        }}
      />
    );
  }
  if (list.totalCount === 0 && !filtered) return null;

  const { preview, floatingInspector, closePreview, ...inspection } =
    list.inspection;

  return (
    <ListWorkbench<PurchaseRow>
      model={list.workbench}
      mode="embedded"
      toolbarMode="none"
      showColumnMenu={false}
      ariaLabel="Purchase evidence"
      onRowClick={inspection.onRowClick}
      onRowHover={inspection.onRowHover}
      onRowHoverEnd={inspection.onRowHoverEnd}
      currentRowId={preview?.rowKey ?? preview?.id}
      inspector={{
        title: preview?.name ?? "Purchase",
        content: floatingInspector,
        onClose: closePreview,
      }}
    />
  );
}

/** Only the canonical backend ownership projection controls guidance. */
export const ProductOwnershipEvidence: DetailSlotComponent<"product"> = ({
  record: product,
}) => {
  const queryClient = useQueryClient();
  useEntityMetadata("purchase");
  const effectiveProductOnHandUnits = fieldValueOf(product.fields.onHandUnits);
  const hasInventory =
    effectiveProductOnHandUnits !== null && effectiveProductOnHandUnits > 0;

  const { service, evidence, ownPhotos } = projectProductOwnership(product);
  const purchasesSearch = useMemo(
    () =>
      entityListSearch(queryClient, "purchase", {
        filters: [{ id: "productId", value: [product.id] }],
      }),
    [product.id, queryClient],
  );

  return (
    <Stack gap="sm">
      <p className="text-sm">
        {service
          ? "Actual Expenses record charge history; bill amounts may vary."
          : evidence.state === "exited"
            ? `Recorded ownership ended${evidence.exitedAt ? ` on ${formatPlainDate(evidence.exitedAt)}` : ""}.`
            : evidence.state === "owned"
              ? "Recorded movements establish ownership."
              : "Ownership is uncertain: recorded movements do not establish the current quantity."}
      </p>
      {!service && evidence.state !== "exited" ? (
        <RecordList>
          <JourneyStep
            label="Your photos"
            detail={ownPhotos ? `${ownPhotos} own photos` : "Add an item photo"}
            complete={ownPhotos > 0}
          />
          <JourneyStep
            label="Inventory"
            detail={
              hasInventory
                ? "Inventory recorded"
                : evidence.state === "uncertain"
                  ? "Confirm whether you still own it before recording stock"
                  : "Record where it lives"
            }
            complete={hasInventory}
          />
        </RecordList>
      ) : null}
      <ProductPurchaseEvidence productId={product.id} />
      {service || evidence.state !== "exited" ? (
        <Link
          to="/purchases"
          search={purchasesSearch}
          className="w-fit text-sm font-medium text-primary hover:underline"
        >
          Review purchase evidence
        </Link>
      ) : null}
    </Stack>
  );
};
