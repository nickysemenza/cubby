import {
  type DataCheck,
  dataCheckLabel,
  dataCheckMessage,
  dataChecksByEntity,
  dataCheckTier,
  dataCheckWeight,
  dataQuality,
  type DataQuality,
  scoredEntities,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityRoster, searchableEntities } from "@cubby/schemas/entity-roster";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { UsdaFoodListRow } from "@cubby/schemas/usda";
import { dataTypeLabel } from "@cubby/schemas/usda-food";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { z } from "zod";

import {
  WORK_RECORD_GROUPS,
  WORK_RECORD_ORDER,
  workRecordEntitySchema,
  type WorkRecordBrowseItem,
  type WorkRecordEntity,
} from "~/domains/work/work-records.contract";
import {
  recordFact,
  recordQualifier,
} from "~/entity/components/record-pill-identity";
import { listEntities, type ListEntity } from "~/entity/model/list-contracts";

export { WORK_RECORD_GROUPS, WORK_RECORD_ORDER };

export type WorkAllRecordsEntity = WorkRecordEntity;
export type WorkAllRecordsSubView = "records" | "usda";

export const workAllRecordsSubViewSchema = z.enum(["records", "usda"]);

/**
 * Zod fields for `/work` route `validateSearch`, ready to spread into the
 * route's search schema so URL state survives refresh and Back navigation.
 */
export const workAllRecordsSearchFields = {
  recordType: workRecordEntitySchema.optional().catch(undefined),
  recordQuery: z.string().trim().min(1).max(200).optional().catch(undefined),
  peekRecord: z.string().trim().min(1).max(80).optional().catch(undefined),
  recordsView: workAllRecordsSubViewSchema.optional().catch(undefined),
  recordPage: z.coerce.number().int().min(0).optional().catch(undefined),
};

export type WorkAllRecordsSearch = {
  /** Selected record type filter (`undefined` = All types). */
  recordType?: WorkAllRecordsEntity;
  /** Search text inside All records or USDA catalog. */
  recordQuery?: string;
  /** Currently peeked record identifier (`<entity>:<id>`). */
  peekRecord?: string;
  /** Sub-view: `"records"` (default, All records incl. linked USDA) or `"usda"` (separate full USDA catalog). */
  recordsView?: WorkAllRecordsSubView;
  /** 0-based page index for pagination (default `0`). */
  recordPage?: number;
};

export const WORK_ALL_RECORDS_PAGE_SIZE = 50;

const LIST_ENTITY_SET: ReadonlySet<string> = new Set(listEntities);
const SCORED_ENTITY_SET: ReadonlySet<string> = new Set(scoredEntities);
const SEARCHABLE_SET: ReadonlySet<string> = new Set(searchableEntities);

const NATIVE_TEXT_FILTER_KEY: Partial<Record<ListEntity, string>> = {
  ledgerParty: "search",
  ledgerTransfer: "search",
  vendorAccount: "search",
  productCategory: "search",
  device: "search",
  deviceInstall: "installationId",
  spendingCategory: "search",
  email: "search",
  shopOrder: "search",
  artist: "search",
};

export const isListEntity = (
  entity: WorkAllRecordsEntity,
): entity is ListEntity => LIST_ENTITY_SET.has(entity);

export const isScoredEntity = (
  entity: WorkAllRecordsEntity,
): entity is ScoredEntity => SCORED_ENTITY_SET.has(entity);

export function formatPeekRecord(
  entity: WorkAllRecordsEntity,
  id: string,
): string {
  return `${entity}:${id}`;
}

export function parsePeekRecord(
  value: string | undefined,
): { entity: WorkAllRecordsEntity; id: string } | null {
  if (!value) return null;
  const separator = value.indexOf(":");
  if (separator <= 0 || separator >= value.length - 1) return null;
  const entityParsed = workRecordEntitySchema.safeParse(
    value.slice(0, separator),
  );
  if (!entityParsed.success) return null;
  const id = value.slice(separator + 1).trim();
  if (!id) return null;
  return { entity: entityParsed.data, id };
}

/**
 * Compile a text query into the owning generic list's native filter when the
 * entity declares one. Returns `null` for the 7 non-searchable entities that
 * have no text filter (handled by `workRecords.browse` fallback).
 */
export function directListSearchFilter(
  entity: ListEntity,
  query: string | undefined,
): Record<string, string | string[]> | null {
  const trimmed = query?.trim();
  if (!trimmed) return {};
  const parsed = parseShortcode(trimmed);
  if (parsed && parsed.type === entity) return { ids: [parsed.shortcode] };
  if (SEARCHABLE_SET.has(entity)) return { searchQuery: trimmed };
  const nativeKey = NATIVE_TEXT_FILTER_KEY[entity];
  if (nativeKey) return { [nativeKey]: trimmed };
  return null;
}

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

/** Shape one row returned directly by `entity.list` into a unified browse row. */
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

/** Shape one row returned directly by `usdaFood.list` into a unified browse row. */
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

export type RecordChecksSummary = {
  tone: "ok" | "wait" | "bad" | "muted";
  label: string;
};

export function recordChecksSummary(
  item: WorkRecordBrowseItem,
): RecordChecksSummary {
  if (item.entity === "usda-food") {
    const linked = item.usdaMeta?.linkedProductCount ?? 0;
    return linked > 0
      ? { tone: "ok", label: `Linked · ${countLabel(linked, "product")}` }
      : { tone: "muted", label: "Not linked" };
  }
  const quality = item.dataQuality;
  if (!quality) return { tone: "muted", label: "Not assessed" };
  const defects = quality.gaps.filter((gap) => gap.kind === "defect").length;
  const missing = quality.missing;
  if (defects > 0 && missing > 0) {
    return {
      tone: "bad",
      label: `${missing} missing, ${countLabel(defects, "problem")}`,
    };
  }
  if (defects > 0) {
    return { tone: "bad", label: countLabel(defects, "problem") };
  }
  if (missing > 0) {
    return { tone: "wait", label: `${missing} missing` };
  }
  if (quality.status === "not_assessed") {
    return { tone: "muted", label: "Not assessed" };
  }
  if (quality.exempt > 0) {
    return { tone: "ok", label: `Checked, ${quality.exempt} exempt` };
  }
  return { tone: "ok", label: "All checked" };
}

export function recordWorkSummary(item: WorkRecordBrowseItem): {
  active: boolean;
  label: string;
} {
  if (item.entity === "usda-food") {
    const linked = item.usdaMeta?.linkedProductCount ?? 0;
    return linked > 0
      ? { active: false, label: `Used by ${countLabel(linked, "product")}` }
      : { active: false, label: "Catalog only" };
  }
  const quality = item.dataQuality;
  if (!quality) return { active: false, label: "Nothing planned" };
  const openCount = Math.max(quality.gaps.length, quality.missing);
  if (openCount > 0) {
    return { active: true, label: countLabel(openCount, "open check") };
  }
  return { active: false, label: "Nothing planned" };
}

export function recordScoreSummary(item: WorkRecordBrowseItem): {
  score: number | null;
  words: string;
} {
  if (item.entity === "usda-food") {
    return { score: null, words: "No checklist yet" };
  }
  const score = item.dataQuality?.score ?? null;
  return score == null
    ? { score: null, words: "Score left blank" }
    : { score, words: `${score} of 100` };
}

export type TypeChecklistRow = {
  check: DataCheck;
  label: string;
  message: string;
  weightLabel: string;
  weight: number;
  isDefect: boolean;
};

export function typeChecklistRows(
  entity: WorkAllRecordsEntity,
): TypeChecklistRow[] {
  if (!isScoredEntity(entity)) return [];
  const checks = dataChecksByEntity[entity].options;
  return checks
    .map((check): TypeChecklistRow => {
      const weight = dataCheckWeight[check];
      const tier = dataCheckTier[check];
      const isDefect = weight === 0;
      const weightLabel = isDefect
        ? "Problem check, 0 points"
        : tier === "essential"
          ? "Essential, 3 points"
          : tier === "core"
            ? "Core, 2 points"
            : "Polish, 1 point";
      return {
        check,
        label: dataCheckLabel[check],
        message: dataCheckMessage[check],
        weightLabel,
        weight,
        isDefect,
      };
    })
    .toSorted(
      (a, b) =>
        Number(a.isDefect) - Number(b.isDefect) ||
        b.weight - a.weight ||
        a.label.localeCompare(b.label),
    );
}

/** Label shown in the left-hand type sidebar (distinguishes linked USDA foods). */
export function workRecordTypeLabel(entity: WorkAllRecordsEntity): string {
  if (entity === "usda-food") return "USDA foods (linked)";
  return entityRoster[entity].plural;
}

export function keyFactDisplay(item: WorkRecordBrowseItem): string | null {
  if (item.entity === "usda-food") return item.keyFact;
  const parts = [item.qualifier, item.keyFact].filter((part): part is string =>
    Boolean(part && part.trim().length > 0),
  );
  return parts.length > 0 ? parts.join(" · ") : null;
}
