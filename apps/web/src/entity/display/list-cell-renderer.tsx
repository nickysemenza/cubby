import { type Entity, entitySchema } from "@cubby/schemas/entity";
import { tagFilterEntity } from "@cubby/schemas/filter-options";
import type { FoodSummary } from "@cubby/schemas/usda-food";
import { countLabel } from "@cubby/schemas/values/pluralize";
import type { QueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { formatInstant } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import { DateDisplay } from "~/ui/data-ink/date-display";
import { renderScalarValue } from "~/ui/data-ink/scalar-value";
import type {
  CubbyColumnDef,
  CubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { attachCubbyColumnMeta } from "~/ui/data-ink/table/table-meta";
import { ChipCluster } from "~/ui/domain/chip-cluster";
import { Badge } from "~/ui/primitives/badge";
import { NoneValue } from "~/ui/primitives/none-value";

import { TagPills } from "../components/tag-pills";
import { isShortcodeRoutedEntity } from "../entities";
import {
  readDisplayReferenceField,
  type ReferenceItem,
} from "../entity-references";
import { readPathValue } from "../read-path";
import { isOpenDeadline, renderMoneyValue } from "./field-value";
import {
  copyScalarField,
  type DisplayField,
  readLabel,
  readScalarField,
  referenceLink,
} from "./field-value-renderers";

type FieldCell = NonNullable<DisplayField["display"]["cell"]>;

const BADGE_TONE_VARIANT = {
  positive: "positive",
  warning: "warning",
  destructive: "destructive",
  muted: "secondary",
} as const;

const stringArraySchema = z.array(z.string());
const usdaFoodSchema = z.looseObject({ fdc_id: z.number() });

function ThumbnailEntityRefLink({
  entity,
  item,
}: {
  entity: Entity;
  item: ReferenceItem;
}) {
  const displayImage = useEntityDisplayImage({
    entityKind: entity,
    entityId: item.id,
  });
  return (
    <EntityRefLink
      displayImage={displayImage}
      entity={entity}
      id={item.id}
      name={item.name}
      emoji={item.emoji}
    />
  );
}

function extractJoinRowReference(
  bag: Record<string, unknown>,
  target: string,
): ReferenceItem | null {
  const idVal = bag[`${target}Id`];
  const nested = bag[target];
  const nestedBag =
    nested && typeof nested === "object"
      ? (nested as Record<string, unknown>)
      : null;
  const targetId =
    typeof idVal === "string" && idVal.length > 0
      ? idVal
      : nestedBag && typeof nestedBag.id === "string" && nestedBag.id.length > 0
        ? nestedBag.id
        : null;
  if (!targetId) return null;
  return {
    id: targetId,
    name: typeof nestedBag?.name === "string" ? nestedBag.name : null,
    emoji: typeof nestedBag?.emoji === "string" ? nestedBag.emoji : null,
  };
}

function extractReferenceItem(
  record: object,
  field: DisplayField,
  target: string | undefined,
  entry: unknown,
): ReferenceItem | null {
  if (typeof entry === "string" && entry.length > 0) {
    return {
      id: entry,
      name:
        field.display.labelPath !== null
          ? readLabel(record, field.display.labelPath)
          : null,
    };
  }
  if (!entry || typeof entry !== "object") return null;
  const bag = entry as Record<string, unknown>;
  // Check join-row shape (e.g. `{ id: mealRecipeId, recipeId, recipe: { id, name } }`)
  // before falling back to `bag.id`, so join-row UUIDs never shadow the target entity id.
  if (target) {
    const joined = extractJoinRowReference(bag, target);
    if (joined) return joined;
  }
  if (typeof bag.id === "string" && bag.id.length > 0) {
    return {
      id: bag.id,
      name: typeof bag.name === "string" ? bag.name : null,
      emoji: typeof bag.emoji === "string" ? bag.emoji : null,
    };
  }
  return null;
}

function readCellReferenceItems(
  record: object,
  field: DisplayField,
  target: string | undefined,
): { items: ReferenceItem[]; multiple: boolean } {
  const declared = readDisplayReferenceField(record, field);
  if (declared !== null) {
    return {
      items: declared.items,
      multiple: field.reference?.multiple === true,
    };
  }
  const path = field.display.readPath ?? field.readKey ?? field.key;
  const raw = readPathValue(record, path);
  if (raw === null || raw === undefined) {
    return { items: [], multiple: field.reference?.multiple === true };
  }
  if (Array.isArray(raw)) {
    return {
      items: raw.flatMap((entry) => {
        const item = extractReferenceItem(record, field, target, entry);
        return item ? [item] : [];
      }),
      multiple: true,
    };
  }
  const single = extractReferenceItem(record, field, target, raw);
  return {
    items: single ? [single] : [],
    multiple: field.reference?.multiple === true,
  };
}

function readChipStrings(record: object, field: DisplayField): string[] {
  const path = field.display.readPath ?? field.readKey ?? field.key;
  const raw = readPathValue(record, path);
  const parsed = stringArraySchema.safeParse(raw);
  return parsed.success ? parsed.data : [];
}

function readCountValue(record: object, field: DisplayField): number | null {
  const path = field.display.readPath ?? field.readKey ?? field.key;
  const raw = readPathValue(record, path);
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (Array.isArray(raw)) return raw.length;
  return null;
}

function renderEmptyCell(field: DisplayField): ReactNode {
  return field.display.emptyLabel ? (
    <span className="text-muted-foreground">{field.display.emptyLabel}</span>
  ) : (
    <NoneValue />
  );
}

function renderMoneyCell(
  queryClient: QueryClient,
  entity: Entity,
  record: object,
  field: DisplayField,
  cell: Extract<FieldCell, { kind: "money" }>,
): ReactNode {
  const tooltip = cell.tooltipPath ? readLabel(record, cell.tooltipPath) : null;
  if (field.display.labelPath !== null) {
    const label = readLabel(record, field.display.labelPath);
    if (label === null) return renderEmptyCell(field);
    return (
      <span
        className="font-mono whitespace-nowrap tabular-nums"
        title={tooltip ?? undefined}
      >
        {label}
      </span>
    );
  }
  const value = readScalarField(queryClient, entity, record, field);
  if (value.kind === "empty") return renderEmptyCell(field);
  const rendered =
    value.kind === "number"
      ? renderMoneyValue(value.raw)
      : renderScalarValue(value, "list");
  return tooltip ? (
    <span title={tooltip} className="whitespace-nowrap">
      {rendered}
    </span>
  ) : (
    rendered
  );
}

function renderBadgeCell(
  queryClient: QueryClient,
  entity: Entity,
  record: object,
  field: DisplayField,
  cell: Extract<FieldCell, { kind: "badge" }>,
): ReactNode {
  const value = readScalarField(queryClient, entity, record, field);
  if (value.kind === "empty") return renderEmptyCell(field);
  const text =
    value.kind === "enum" || value.kind === "text"
      ? value.label
      : String(value.raw);
  if (!text) return renderEmptyCell(field);
  return (
    <Badge variant={BADGE_TONE_VARIANT[cell.tone ?? "muted"]} size="sm">
      {text}
    </Badge>
  );
}

function renderChipsCell(
  entity: Entity,
  record: object,
  field: DisplayField,
  cell: Extract<FieldCell, { kind: "chips" }>,
): ReactNode {
  const items = readChipStrings(record, field);
  if (items.length === 0) return renderEmptyCell(field);
  if (field.key === "tags") {
    const parsed = tagFilterEntity.safeParse(entity);
    if (parsed.success) {
      return <TagPills tags={items} entity={parsed.data} surface="list" />;
    }
  }
  return (
    <ChipCluster
      lines={1}
      limit={cell.limit ?? 2}
      items={items.map((item) => ({
        key: item,
        label: item,
        node: (
          <Badge
            variant="secondary"
            size="sm"
            className="max-w-full min-w-0 shrink"
          >
            {item}
          </Badge>
        ),
      }))}
    />
  );
}

function renderEntityRefCell(
  record: object,
  field: DisplayField,
  cell: Extract<FieldCell, { kind: "entityRef" }>,
): ReactNode {
  const target = cell.entity ?? field.reference?.entity;
  if (!target) return renderEmptyCell(field);
  if (target === "usda-food") {
    const path = field.display.readPath ?? field.readKey ?? field.key;
    const raw = readPathValue(record, path);
    const parsed = usdaFoodSchema.safeParse(raw);
    if (!parsed.success) return renderEmptyCell(field);
    return (
      <EntityRefLink
        entity="usda-food"
        // SAFETY: `usda-food` list projections carry `FoodSummary`.
        data={raw as FoodSummary}
      />
    );
  }
  const { items, multiple } = readCellReferenceItems(record, field, target);
  if (items.length === 0) return renderEmptyCell(field);
  const routed = entitySchema.safeParse(target);
  const renderItem = (item: ReferenceItem) =>
    cell.thumbnail === true && routed.success ? (
      <ThumbnailEntityRefLink entity={routed.data} item={item} />
    ) : (
      referenceLink(target, item, true)
    );
  if (multiple || items.length > 1 || cell.limit !== undefined) {
    return (
      <ChipCluster
        lines={1}
        limit={cell.limit ?? 3}
        items={items.map((item) => ({
          key: item.id,
          label: item.name ?? item.id,
          node: renderItem(item),
        }))}
      />
    );
  }
  return renderItem(items[0]!);
}

function renderCountCell(
  record: object,
  field: DisplayField,
  cell: Extract<FieldCell, { kind: "count" }>,
): ReactNode {
  const count = readCountValue(record, field);
  if (count === null) return renderEmptyCell(field);
  if (cell.denominatorPath) {
    const denom = readPathValue(record, cell.denominatorPath);
    if (typeof denom === "number" && Number.isFinite(denom) && denom > count) {
      return (
        <span className="tabular-nums">
          {formatCount(count)} / {formatCount(denom)}
        </span>
      );
    }
  }
  return (
    <span className="tabular-nums">
      {cell.noun ? countLabel(count, cell.noun) : formatCount(count)}
    </span>
  );
}

function renderDateCell(
  queryClient: QueryClient,
  entity: Entity,
  record: object,
  field: DisplayField,
  cell: Extract<FieldCell, { kind: "date" }>,
): ReactNode {
  const value = readScalarField(queryClient, entity, record, field);
  if (value.kind === "empty") return renderEmptyCell(field);
  if (value.kind === "date") {
    return (
      <DateDisplay
        start={value.raw}
        due={isOpenDeadline(field.key, record)}
        stacked={cell.relative !== false}
      />
    );
  }
  if (value.kind === "timestamp" && cell.relative === false) {
    const date = new Date(value.raw);
    return Number.isNaN(date.getTime()) ? (
      renderEmptyCell(field)
    ) : (
      <time dateTime={date.toISOString()} className="tabular-nums">
        {formatInstant(date, "dateShort")}
      </time>
    );
  }
  return renderScalarValue(value, "list");
}

function renderCodeCell(
  queryClient: QueryClient,
  entity: Entity,
  record: object,
  field: DisplayField,
): ReactNode {
  const text = copyScalarField(queryClient, entity, record, field);
  if (!text) return renderEmptyCell(field);
  return <span className="font-mono text-xs tabular-nums">{text}</span>;
}

/**
 * Renders one list cell declared via `display.cell` (`money`, `badge`, `chips`,
 * `entityRef`, `count`, `date`, `code`).
 */
export function renderFieldCell<TRecord extends object>(
  queryClient: QueryClient,
  entity: Entity,
  record: TRecord,
  field: DisplayField,
  cell: FieldCell,
): ReactNode {
  switch (cell.kind) {
    case "money":
      return renderMoneyCell(queryClient, entity, record, field, cell);
    case "badge":
      return renderBadgeCell(queryClient, entity, record, field, cell);
    case "chips":
      return renderChipsCell(entity, record, field, cell);
    case "entityRef":
      return renderEntityRefCell(record, field, cell);
    case "count":
      return renderCountCell(record, field, cell);
    case "date":
      return renderDateCell(queryClient, entity, record, field, cell);
    case "code":
      return renderCodeCell(queryClient, entity, record, field);
  }
}

/** Builds a TanStack column for a non-editable field declaring `display.cell`. */
export function buildFieldCellColumn<TRecord extends object>({
  queryClient,
  entity,
  helper,
  field,
  cell,
  columnId,
  defaultMeta,
  enableSorting,
}: {
  queryClient: QueryClient;
  entity: Entity;
  helper: CubbyColumnHelper<TRecord>;
  field: DisplayField;
  cell: FieldCell;
  columnId: string;
  defaultMeta: Record<string, unknown>;
  enableSorting: boolean;
}): CubbyColumnDef<TRecord, unknown> {
  const target =
    cell.kind === "entityRef"
      ? (cell.entity ?? field.reference?.entity)
      : undefined;
  const targetEntity = target ? entitySchema.safeParse(target).data : undefined;
  const meta = attachCubbyColumnMeta<TRecord>({
    ...defaultMeta,
    ...(cell.kind === "money"
      ? { numeric: true, widthKind: "money", valueKind: "money" }
      : {}),
    ...(cell.kind === "count" ? { numeric: true } : {}),
    ...(cell.kind === "code" ? { mono: true, code: true } : {}),
    ...(targetEntity
      ? {
          linksTo: targetEntity,
          entityRefs: isShortcodeRoutedEntity(targetEntity)
            ? (row: TRecord) =>
                readCellReferenceItems(row, field, targetEntity).items.map(
                  (item) => ({
                    entityKind: targetEntity,
                    entityId: item.id,
                  }),
                )
            : undefined,
        }
      : {}),
  });

  const accessor = (record: TRecord): unknown => {
    switch (cell.kind) {
      case "money":
        return field.display.labelPath !== null
          ? readLabel(record, field.display.labelPath)
          : readPathValue(
              record,
              field.display.readPath ?? field.readKey ?? field.key,
            );
      case "chips":
        return readChipStrings(record, field);
      case "count":
        return readCountValue(record, field);
      case "entityRef": {
        if (target === "usda-food") {
          return readPathValue(
            record,
            field.display.readPath ?? field.readKey ?? field.key,
          );
        }
        const { items, multiple } = readCellReferenceItems(
          record,
          field,
          target,
        );
        return multiple
          ? items.map((item) => item.name ?? item.id)
          : (items[0]?.name ?? items[0]?.id ?? null);
      }
      default:
        return readPathValue(
          record,
          field.display.readPath ?? field.readKey ?? field.key,
        );
    }
  };

  return helper.accessor(accessor, {
    id: columnId,
    header: field.label,
    enableSorting,
    meta,
    cell: ({ row }) =>
      renderFieldCell(queryClient, entity, row.original, field, cell),
  });
}
