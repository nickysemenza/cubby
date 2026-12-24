import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { isServiceProductFeature } from "@cubby/schemas/product-category-fields";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";
import { entityListFor } from "~/entity/entity-list";
import { purchaseLabel } from "~/lib/purchase-label";
import { RecordDot, RecordList, RecordRow } from "~/ui/domain/record-list";
import { InlineLoadFailure } from "~/ui/primitives/error-display";
import { StatusText } from "~/ui/primitives/status-text";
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

/** Only the canonical backend ownership projection controls guidance. */
export const ProductOwnershipEvidence: DetailSlotComponent<"product"> = ({
  record: product,
}) => {
  const effectiveProductOnHandUnits = fieldValueOf(product.fields.onHandUnits);

  const purchases = useQuery(
    entityListFor("purchase").queryOptions({
      filters: { productId: parseShortcodeFor("product", product.id) },
      pagination: { pageIndex: 0, pageSize: 12 },
    }),
  );
  const service = isServiceProductFeature(
    fieldValueOf(product.fields.categoryFeature),
  );
  const evidence = product.ownershipEvidence;
  const ownPhotos = product.attachments.filter(
    (image) => image.source === "own",
  ).length;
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
              effectiveProductOnHandUnits !== null &&
              effectiveProductOnHandUnits > 0
                ? "Inventory recorded"
                : evidence.state === "uncertain"
                  ? "Confirm whether you still own it before recording stock"
                  : "Record where it lives"
            }
            complete={
              effectiveProductOnHandUnits !== null &&
              effectiveProductOnHandUnits > 0
            }
          />
        </RecordList>
      ) : null}
      {purchases.isPending ? (
        <StatusText>Loading purchase evidence…</StatusText>
      ) : null}
      {purchases.isError ? (
        <InlineLoadFailure
          title="purchases"
          error={purchases.error}
          onRetry={() => void purchases.refetch()}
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
            return (
              <RecordRow
                key={purchase.id}
                leading={
                  <RecordDot
                    state={matched ? "done" : "warning"}
                    label={
                      matched
                        ? "Statement matched"
                        : "Statement evidence not matched"
                    }
                  />
                }
                primary={
                  <EntityRefLink
                    entity="purchase"
                    id={purchase.id}
                    name={purchaseLabel(purchase)}
                  />
                }
                secondary={
                  matched
                    ? "Statement matched"
                    : "Statement evidence not matched"
                }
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

/** Research history uses the same server-owned records report as Purchases. */
export const ProductRuns: DetailSlotComponent<"product"> = ({ record }) => (
  <EntityReportSlot slot="product.runs" id={record.id} record={record} />
);
