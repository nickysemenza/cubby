import { fieldValueOf } from "@cubby/schemas/field-envelope";

import {
  LikelyPurchaser,
  readLikelyPurchaserFields,
} from "~/domains/finance/ui/likely-purchaser";
import { PossibleVendor } from "~/domains/finance/ui/possible-vendor";
import type { ListRenderer } from "~/entity/display/list-renderer-types";
import { createCubbyColumnCollection } from "~/ui/data-ink/table/table-features";
import { FieldValueMark } from "~/ui/machinery/value-mark";
import { NoneValue } from "~/ui/primitives/none-value";

const possibleVendor: ListRenderer<"financialTransaction"> = (helper) =>
  createCubbyColumnCollection((add) => {
    add(
      helper.accessor((row) => fieldValueOf(row.fields.vendorInference), {
        id: "vendorInference",
        header: "Statement vendor",
        enableSorting: false,
        meta: { className: "w-48" },
        cell: (info) =>
          info.getValue() ? (
            <PossibleVendor inference={info.getValue()} compact />
          ) : (
            <NoneValue />
          ),
      }),
    );
  });

const likelyPurchaser: ListRenderer<"financialTransaction"> = (helper) =>
  createCubbyColumnCollection((add) => {
    add(
      helper.accessor((row) => fieldValueOf(row.fields.likelyPurchaserId), {
        id: "likelyPurchaserId",
        header: "Person",
        enableSorting: true,
        meta: { className: "w-36" },
        cell: (info) => {
          const row = info.row.original;
          const { partyId, certainty, basis, label } =
            readLikelyPurchaserFields(row.fields);
          return (
            <FieldValueMark envelope={row.fields.likelyPurchaserId}>
              <LikelyPurchaser
                partyId={partyId}
                certainty={certainty}
                basis={basis}
                label={label}
                compact
              />
            </FieldValueMark>
          );
        },
      }),
    );
  });

export const financialTransactionListRenderers = {
  "possible-vendor": possibleVendor,
  "likely-purchaser": likelyPurchaser,
} as const;
