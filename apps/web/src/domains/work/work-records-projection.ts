import { dataQuality, type DataQuality } from "@cubby/schemas/data-quality";
import {
  displayCoverField,
  displayImagesField,
  entitySupportsDisplayImage,
} from "@cubby/schemas/display-images";
import { entitySchema } from "@cubby/schemas/entity";
import { entityRoster } from "@cubby/schemas/entity-roster";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ImageUrlSummary } from "@cubby/schemas/image-summary";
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
  if (roster.recordEmojiField) fields.push(roster.recordEmojiField);
  if (roster.recordIconEntityField) fields.push(roster.recordIconEntityField);
  if (roster.recordGlyph?.field) fields.push(roster.recordGlyph.field);
  if (entitySupportsDisplayImage(entity)) fields.push("displayCover");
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

function toImageSummary(
  image: {
    url: string;
    representations?: ImageUrlSummary["representations"];
  } | null,
): ImageUrlSummary | null {
  if (!image) return null;
  return image.representations
    ? { url: image.url, representations: image.representations }
    : { url: image.url };
}

function readRowDisplayImage(
  entity: ListEntity,
  row: Record<string, unknown>,
): ImageUrlSummary | null | undefined {
  if (!entitySupportsDisplayImage(entity)) return null;
  if ("displayCover" in row && row.displayCover != null) {
    const parsed = displayCoverField.safeParse(row.displayCover);
    if (parsed.success) return toImageSummary(parsed.data.image);
  }
  if ("displayImages" in row && Array.isArray(row.displayImages)) {
    const parsed = displayImagesField.safeParse(row.displayImages);
    if (parsed.success) return toImageSummary(parsed.data[0] ?? null);
  }
  return undefined;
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
  const displayImage = readRowDisplayImage(entity, row);
  const emoji = roster.recordEmojiField
    ? readRowText(row, roster.recordEmojiField)
    : null;
  const rawIconEntity = roster.recordIconEntityField
    ? readRowText(row, roster.recordIconEntityField)
    : null;
  const parsedIconEntity = rawIconEntity
    ? entitySchema.safeParse(rawIconEntity)
    : null;
  const iconEntity = parsedIconEntity?.success ? parsedIconEntity.data : null;
  const glyphValue = roster.recordGlyph?.field
    ? readRowText(row, roster.recordGlyph.field)
    : null;
  return {
    entity,
    id,
    name,
    qualifier,
    keyFact: fact?.text ?? null,
    ...(fact?.negative ? { keyFactNegative: true } : {}),
    ...(displayImage !== undefined ? { displayImage } : {}),
    ...(emoji ? { emoji } : {}),
    ...(iconEntity ? { iconEntity } : {}),
    ...(glyphValue ? { glyphValue } : {}),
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
    displayImage: null,
    dataQuality: null,
    usdaMeta: {
      fdcId: food.fdc_id,
      dataType: food.foodInfo.data_type,
      linkedProductCount: count,
      linkedProducts,
    },
  };
}
