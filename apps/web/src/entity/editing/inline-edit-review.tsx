import { classificationFieldRefusal } from "@cubby/schemas/classification-field-policy";
import { fieldEnvelopeFor } from "@cubby/schemas/field-envelope";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import type { QueryClient } from "@tanstack/react-query";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { enumFieldOptions } from "~/entity/display/enum-field-display";
import { renderMoneyValue } from "~/entity/display/field-value";
import type { StandardEntity } from "~/entity/entity-contracts";
import { entityDetailFor } from "~/entity/entity-detail";
import { entityMetadata } from "~/entity/metadata";
import { negotiatedDetail } from "~/entity/presentation/negotiated-detail";
import { readPathValue } from "~/entity/read-path";
import { type CellSaveReview } from "~/ui/data-ink/table/cell-save-conflict";

import { canEditInlineField } from "./inline-edit";

export async function readInlineEditReview(
  queryClient: QueryClient,
  entity: StandardEntity,
  opening: { id: string },
  field: string,
  draft: unknown,
  rejectedRevision: string,
  save: (revision: string) => Promise<void>,
): Promise<CellSaveReview> {
  const current = await entityDetailFor(
    entity,
    negotiatedDetail(opening)?.surface,
  ).readFresh(opening.id);
  const presentation = negotiatedDetail(current ?? undefined);
  if (current?.id !== opening.id || !presentation?.revision)
    throw new Error("The current record is unavailable. Your draft is kept.");
  const { revision } = presentation;
  if (revision === rejectedRevision)
    throw new Error("The newer version is still loading. Try comparing again.");
  const descriptor = entityMetadata(queryClient, entity).fields.fields.find(
    ({ key }) => key === field,
  );
  if (
    !descriptor ||
    !canEditInlineField(entity, current, field) ||
    classificationFieldRefusal(entity, current, field)
  ) {
    throw new Error(
      "This field is no longer available for editing. Your draft is kept.",
    );
  }
  const assignment = fieldEnvelopeFor(current, field)?.current.assignment;
  const value =
    assignment?.kind === "value"
      ? assignment.value
      : assignment
        ? null
        : readPathValue(current, descriptor.readKey ?? field);
  if (value === undefined)
    throw new Error(
      "The current field value is unavailable. Your draft is kept.",
    );
  const options =
    descriptor.control?.kind === "select"
      ? enumFieldOptions(queryClient, entity, descriptor)
      : [];
  const display = (value: unknown) => {
    if (value == null || value === "") return "Empty";
    if (typeof value === "boolean") return value ? "Yes" : "No";
    if (typeof value === "number" && descriptor.control?.renderer === "money")
      return renderMoneyValue(value, { interactive: false });
    const reference =
      descriptor.reference && typeof value === "string"
        ? parseShortcode(value)
        : null;
    if (reference)
      return <EntityRefLink entity={reference.type} id={reference.shortcode} />;
    return (
      options.find((option) => option.value === value)?.label ??
      (typeof value === "object" ? JSON.stringify(value) : String(value))
    );
  };
  return {
    field: descriptor.label,
    current: assignment?.kind === "inherit" ? "Inherited" : display(value),
    draft: display(draft),
    save: () => save(revision),
  };
}
