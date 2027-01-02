import { dataQuality, type DataQuality } from "@cubby/schemas/data-quality";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { UsdaFoodListRow } from "@cubby/schemas/usda";
import { dataTypeLabel } from "@cubby/schemas/usda-food";
import { countLabel } from "@cubby/schemas/values/pluralize";

import type { WorkRecordBrowseItem } from "~/domains/work/work-records.contract";
import {
  recordFact,
  recordQualifier,
} from "~/entity/components/record-pill-identity";
import type { ListEntity } from "~/entity/model/list-contracts";

export function listProjectionFields(entity: ListEntity): string[] {
  const roster = entityRoster[entity];
  const fields = ["id", roster.titleField, "dataQuality"];
  if (roster.recordQualifierField) fields.push(roster.recordQualifierField);
  if (roster.recordFact?.field) fields.push(roster.recordFact.field);
  return [...new Set(fields)];
}

function readRowText(
  row: Record<string, unknown>,
  field: string,
): string | null {
  const direct = row[field];
  if (typeof direct === "string") {
    const trimmed = direct.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const fields = row.fields;
  if (fields && typeof fields === "object" && field in fields) {
    const unwrapped: unknown = fieldValueOf(
      (fields as Record<string, unknown>)[field] as never,
    );
    if (typeof unwrapped === "string") {
      const trimmed = unwrapped.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
  }
  return null;
}

function readRowQuality(row: Record<string, unknown>): DataQuality | null {
  const fields = row.fields;
  const raw =
    fields && typeof fields === "object" && "dataQuality" in fields
      ? fieldValueOf((fields as Record<string, unknown>).dataQuality as never)
      : row.dataQuality;
  const parsed = dataQuality.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Shape one row returned by `entity.list` / `listFields` into a unified browse row. */
export function browseItemFromEntityRow(
  entity: ListEntity,
  row: Record<string, unknown>,
): WorkRecordBrowseItem {
  const roster = entityRoster[entity];
  const id = typeof row.id === "string" ? row.id : "";
  const name = readRowText(row, roster.titleField) ?? roster.singular;
  const qualifier = recordQualifier(entity, row);
  const fact = recordFact(entity, row);
  return {
    entity,
    id,
    name,
    qualifier,
    keyFact: fact?.text ?? null,
    ...(fact?.negative ? { keyFactNegative: true } : {}),
    dataQuality: readRowQuality(row),
  };
}

/** Shape one row returned by `usdaFood.list` into a unified browse row. */
export function browseItemFromUsdaRow(
  food: UsdaFoodListRow,
): WorkRecordBrowseItem {
  const linkedProducts = food.linkedProducts.map((product) => ({
    id: product.id,
    name: product.name,
  }));
  const count = linkedProducts.length;
  const keyFact = [
    dataTypeLabel(food.foodInfo.data_type),
    `FDC ${food.fdc_id}`,
    count > 0 ? countLabel(count, "linked product") : "Not linked",
  ].join(" · ");
  return {
    entity: "usda-food",
    id: String(food.fdc_id),
    name: food.foodInfo.description,
    qualifier: dataTypeLabel(food.foodInfo.data_type),
    keyFact,
    dataQuality: null,
    usdaMeta: {
      fdcId: food.fdc_id,
      dataType: food.foodInfo.data_type,
      linkedProductCount: count,
      linkedProducts,
    },
  };
}
