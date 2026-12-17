import type { Entity } from "@cubby/schemas/entity";
import type { GeneratedListFieldPresentation } from "@cubby/schemas/entity-projection-types";
import { createContext, useContext, type ReactNode } from "react";

import { AttributeIcon } from "~/ui/domain/attribute-icon";
import { BooleanIcon } from "~/ui/icons/boolean.gen";
import { CalendarIcon } from "~/ui/icons/calendar.gen";
import { ChoiceIcon } from "~/ui/icons/choice.gen";
import { ImageIcon } from "~/ui/icons/image.gen";
import { LinkIcon } from "~/ui/icons/link.gen";
import { MoneyIcon } from "~/ui/icons/money.gen";
import { NumberIcon } from "~/ui/icons/number.gen";
import { StructuredIcon } from "~/ui/icons/structured.gen";
import { TextIcon } from "~/ui/icons/text.gen";

/** App composition supplies canonical marks without coupling shared UI to entities. */
export const ColumnMarkContext = createContext<
  ((entity: Entity, className: string) => ReactNode) | null
>(null);

import type { CubbyColumnMeta } from "./table-meta";

type ColumnIdentity = Pick<
  CubbyColumnMeta,
  "headerEntity" | "linksTo" | "countOf" | "presentation"
>;

/** Declaration-owned identity shared by headers and the column manager. */
export function columnEntityTarget(meta: ColumnIdentity | undefined) {
  return (
    meta?.presentation?.target ??
    meta?.headerEntity ??
    meta?.linksTo ??
    meta?.countOf
  );
}

export const listFieldTypeLabel = (
  field: Pick<GeneratedListFieldPresentation, "valueType" | "cardinality">,
) => {
  if (field.valueType === "record")
    return field.cardinality === "many" ? "records" : "record";
  return {
    text: "text",
    choice: "choice",
    boolean: "yes / no",
    date: "date",
    number: "number",
    money: "money",
    count: "count",
    structured: "details",
    images: "images",
  }[field.valueType];
};

/** Type marks share the filter editor's visual vocabulary. */
export function ListFieldTypeMark({
  valueType,
  className = "size-3.5",
}: {
  valueType: GeneratedListFieldPresentation["valueType"];
  className?: string;
}) {
  const Icon = {
    record: LinkIcon,
    text: TextIcon,
    choice: ChoiceIcon,
    boolean: BooleanIcon,
    date: CalendarIcon,
    number: NumberIcon,
    money: MoneyIcon,
    count: NumberIcon,
    structured: StructuredIcon,
    images: ImageIcon,
  }[valueType];
  return <Icon className={className} aria-hidden="true" />;
}

export function ColumnEntityMark({
  meta,
  className = "size-3.5",
}: {
  meta: ColumnIdentity | undefined;
  className?: string;
}) {
  const renderMark = useContext(ColumnMarkContext);
  const entity = columnEntityTarget(meta);
  return entity && renderMark ? renderMark(entity, className) : null;
}

/**
 * A column or field's leading mark: its declared attribute icon, else its
 * target entity's mark, else its value type's. Muted and decorative.
 */
export function FieldPresentationMark({
  meta,
  className = "size-3.5 shrink-0 text-muted-foreground",
}: {
  meta: ColumnIdentity | undefined;
  className?: string;
}) {
  const presentation = meta?.presentation;
  if (presentation?.icon)
    return <AttributeIcon name={presentation.icon} className={className} />;
  if (columnEntityTarget(meta))
    return <ColumnEntityMark meta={meta} className={className} />;
  if (presentation)
    return (
      <ListFieldTypeMark
        valueType={presentation.valueType}
        className={className}
      />
    );
  return <AttributeIcon name="text" className={className} />;
}
