import type { z } from "zod";

import {
  evidenceCoverageOptionsFor,
  type EvidenceCoverageOption,
  type EvidenceCoverageOptionValue,
} from "../purchase-evidence-policy";
import { readOnly } from "./field-policy";

type CoverageEnumSchema<Value extends EvidenceCoverageOptionValue> =
  z.ZodType<Value> & {
    readonly options: readonly Value[];
  };

type CoverageProvenance = {
  readonly kind: "derived";
  readonly sources: { readonly label: string }[];
};

type EvidenceCoverageField<
  Key extends
    | "bookingCoverage"
    | "documentCoverage"
    | "itemizationCoverage"
    | "productsCoverage",
  Value extends EvidenceCoverageOptionValue,
  Schema extends CoverageEnumSchema<Value>,
> = {
  key: Key;
  kind: "enum";
  provenance: CoverageProvenance;
  control: {
    kind: "select";
    options: EvidenceCoverageOption<Value>[];
  };
  display: {
    columnGroup: "Evidence";
    columnLabel: string;
    listHidden: true;
    optionRole: "status";
    optionColor: "neutral-status";
  };
  validation: ReturnType<typeof readOnly<Schema>>;
};

function coverageField<
  const Key extends
    | "bookingCoverage"
    | "documentCoverage"
    | "itemizationCoverage"
    | "productsCoverage",
  const Value extends EvidenceCoverageOptionValue,
  const Schema extends CoverageEnumSchema<Value>,
>(
  key: Key,
  columnLabel: string,
  schema: Schema,
  provenance: CoverageProvenance,
): EvidenceCoverageField<Key, Value, Schema> {
  return {
    key,
    kind: "enum",
    provenance,
    control: {
      kind: "select",
      options: evidenceCoverageOptionsFor(schema),
    },
    display: {
      columnGroup: "Evidence",
      columnLabel,
      listHidden: true,
      optionRole: "status",
      optionColor: "neutral-status",
    },
    validation: readOnly(schema),
  };
}

/**
 * Shared presentation for the four Evidence coverage columns (`bookingCoverage`,
 * `documentCoverage`, `itemizationCoverage`, `productsCoverage`). Each entity
 * supplies its own allowed-value validators and provenance so Purchase never
 * widens to transaction-only states.
 */
export function evidenceCoverageFields<
  const BookingValue extends EvidenceCoverageOptionValue,
  const BookingSchema extends CoverageEnumSchema<BookingValue>,
  const DocumentValue extends EvidenceCoverageOptionValue,
  const DocumentSchema extends CoverageEnumSchema<DocumentValue>,
  const ItemizationValue extends EvidenceCoverageOptionValue,
  const ItemizationSchema extends CoverageEnumSchema<ItemizationValue>,
  const ProductsValue extends EvidenceCoverageOptionValue,
  const ProductsSchema extends CoverageEnumSchema<ProductsValue>,
>(input: {
  coverage: {
    booking: BookingSchema;
    document: DocumentSchema;
    itemization: ItemizationSchema;
    products: ProductsSchema;
  };
  provenance: CoverageProvenance;
  columnLabels?: {
    booking?: string;
    document?: string;
    itemization?: string;
    products?: string;
  };
}): [
  EvidenceCoverageField<"bookingCoverage", BookingValue, BookingSchema>,
  EvidenceCoverageField<"documentCoverage", DocumentValue, DocumentSchema>,
  EvidenceCoverageField<
    "itemizationCoverage",
    ItemizationValue,
    ItemizationSchema
  >,
  EvidenceCoverageField<"productsCoverage", ProductsValue, ProductsSchema>,
] {
  const { coverage, provenance, columnLabels } = input;
  return [
    coverageField(
      "bookingCoverage",
      columnLabels?.booking ?? "Booked",
      coverage.booking,
      provenance,
    ),
    coverageField(
      "documentCoverage",
      columnLabels?.document ?? "Documented",
      coverage.document,
      provenance,
    ),
    coverageField(
      "itemizationCoverage",
      columnLabels?.itemization ?? "Itemized",
      coverage.itemization,
      provenance,
    ),
    coverageField(
      "productsCoverage",
      columnLabels?.products ?? "Products",
      coverage.products,
      provenance,
    ),
  ];
}
