import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { isServiceProductFeature } from "@cubby/schemas/product-category-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { entityListFor } from "~/entity/entity-list";
import { formatPlainDate } from "~/lib/date-format";
import { purchaseLabel } from "~/lib/purchase-label";
import { RecordDot, RecordList, RecordRow } from "~/ui/domain/record-list";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import { Stack } from "~/ui/surfaces/stack";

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

/** Only the canonical backend ownership projection controls guidance. */
export const ProductOwnershipEvidence: DetailSlotComponent<"product"> = ({
  record: product,
}) => {
  const effectiveProductOnHandUnits = fieldValueOf(product.fields.onHandUnits);
  const hasInventory =
    product.inventoryEntry.length > 0 ||
    (effectiveProductOnHandUnits !== null && effectiveProductOnHandUnits > 0);

  const purchases = useQuery(
    entityListFor("purchase").queryOptions({
      filters: { productId: product.id },
      pagination: { pageIndex: 0, pageSize: 12 },
    }),
  );
  const { service, evidence, ownPhotos } = projectProductOwnership(product);
  const linkedPurchases = purchases.data?.items ?? [];
  return (
    <Stack gap="sm">
      <p className="text-sm">
        {service
          ? "Actual Expenses record charge history; bill amounts may vary."
          : evidence.state === "exited"
            ? `Recorded ownership ended${evidence.exitedAt ? ` on ${evidence.exitedAt}` : ""}.`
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
      {purchases.isPending ? (
        <LoadingLine label="Loading purchase evidence…" />
      ) : null}
      {purchases.isError ? (
        <InlineLoadFailure
          title="purchase evidence"
          error={purchases.error}
          onRetry={() => {
            void purchases.refetch();
          }}
        />
      ) : null}
      {linkedPurchases.length ? (
        <RecordList aria-label="Purchase evidence">
          {linkedPurchases.map((purchase) => {
            const effectivePurchaseFinancialReconciliation = fieldValueOf(
              purchase.fields.financialReconciliation,
            );

            const matched =
              effectivePurchaseFinancialReconciliation?.status === "match";
            const matchLabel = matched
              ? "Statement matched"
              : "Statement evidence not matched";
            return (
              <RecordRow
                key={purchase.id}
                leading={
                  <RecordDot
                    state={matched ? "done" : "warning"}
                    label={matchLabel}
                  />
                }
                primary={
                  <EntityRefLink
                    entity="purchase"
                    id={purchase.id}
                    name={purchaseLabel(purchase)}
                  />
                }
                secondary={matchLabel}
              />
            );
          })}
        </RecordList>
      ) : null}
      {service || evidence.state !== "exited" ? (
        <Link
          to="/purchases"
          search={{ filters: "none" }}
          className="w-fit text-sm font-medium text-primary hover:underline"
        >
          Review purchase evidence
        </Link>
      ) : null}
    </Stack>
  );
};
