import type { ReportSlot } from "@cubby/schemas/entity-report";
import { useQueryClient } from "@tanstack/react-query";
import { Fragment, type ReactNode } from "react";

import {
  type DisplayField,
  readLabel,
  readScalarField,
  referenceLink,
  renderFieldScalar,
} from "~/entity/display/field-value-renderers";
import { readDisplayReferenceField } from "~/entity/entity-references";
import { entityMetadata } from "~/entity/metadata";
import { readPathValue } from "~/entity/read-path";
import { formatInstant, formatPlainDate } from "~/lib/date-format";
import { formatText } from "~/lib/display-format";
import { formatCount } from "~/lib/number-format";

import type { DetailRecordOf, GenericDetailEntity } from "../detail-record";
import { fieldRecorded } from "../entity-record-fields";
import { usePageReport } from "./page-loads-context";

/** How many facts one closed line names, like a report's own digest. */
const FACTS = 3;

/** How a value nobody set reads, also when an option stands for it. */
const NOT_RECORDED = formatText(null, undefined, true);

/** The report's digest, reusing the page's loaded batch. */
export function FoldedReportSummary({
  slot,
  children = null,
}: {
  slot: ReportSlot;
  /** Said while there is no digest. */
  children?: ReactNode;
}) {
  return usePageReport(slot)?.report?.digest ?? children;
}

/** A structured value has no short form of its own, so a list of them counts. */
const listSize = (value: unknown): string | null =>
  Array.isArray(value) && value.length > 0 ? formatCount(value.length) : null;

function factText<E extends GenericDetailEntity>(
  queryClient: ReturnType<typeof useQueryClient>,
  entity: E,
  record: DetailRecordOf<E>,
  field: DisplayField,
): ReactNode {
  const { itemsPath, detailLabelPath, labelPath, readPath } = field.display;
  if (itemsPath) return listSize(readPathValue(record, itemsPath));
  if (detailLabelPath) return readLabel(record, detailLabelPath);
  const reference = readDisplayReferenceField(record, field);
  if (reference !== null) {
    const [first, ...rest] = reference.items;
    if (!first) return null;
    // A record read without its target's name leaves the lookup to the link.
    const name = first.name ?? referenceLink(reference.entity, first);
    return rest.length > 0 ? (
      <>
        {name} +{formatCount(rest.length)}
      </>
    ) : (
      name
    );
  }
  if (!field.readKey && readPath === null)
    return labelPath === null ? null : readLabel(record, labelPath);
  const value = readScalarField(queryClient, entity, record, field);
  if (value.kind === "empty") return null;
  if (value.kind === "json") return listSize(value.raw);
  if (value.kind === "enum")
    return value.label === NOT_RECORDED ? null : value.label;
  if (value.kind === "date") return formatPlainDate(value.raw);
  if (value.kind === "timestamp")
    return formatInstant(value.raw, "dateShortTime");
  if (value.kind === "list") return value.raw.join(", ") || null;
  return renderFieldScalar(queryClient, entity, field, value, "detail");
}

/** The first recorded facts of a closed section, in the order it lists them. */
export function FoldedFactsSummary<E extends GenericDetailEntity>({
  entity,
  record,
  fields,
  none = "Nothing recorded",
}: {
  entity: E;
  record: DetailRecordOf<E>;
  fields: readonly string[];
  /** Said when none of `fields` is recorded. */
  none?: ReactNode;
}) {
  const queryClient = useQueryClient();
  const model = entityMetadata(queryClient, entity).fields.fields;
  const facts = fields.flatMap((key) => {
    const field = model.find((candidate) => candidate.key === key);
    if (!field || !fieldRecorded(entity, record, field)) return [];
    const text = factText(queryClient, entity, record, field);
    return text === null ? [] : [{ key, label: field.label, text }];
  });
  if (facts.length === 0) return none;
  return facts.slice(0, FACTS).map(({ key, label, text }, index) => (
    <Fragment key={key}>
      {index > 0 ? " · " : null}
      {label} {text}
    </Fragment>
  ));
}
