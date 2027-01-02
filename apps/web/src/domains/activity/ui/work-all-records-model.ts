import {
  type DataCheck,
  dataCheckLabel,
  dataCheckMessage,
  dataChecksByEntity,
  dataCheckTier,
  dataCheckWeight,
  qualityEntities,
  scoredEntities,
  type QualityEntity,
  type ScoredEntity,
} from "@cubby/schemas/data-quality";
import { entityRoster, searchableEntities } from "@cubby/schemas/entity-roster";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { z } from "zod";

import {
  browseItemFromEntityRow,
  browseItemFromUsdaRow,
  listProjectionFields,
} from "~/domains/work/work-records-projection";
import {
  WORK_RECORD_GROUPS,
  WORK_RECORD_ORDER,
  workRecordEntitySchema,
  type WorkRecordBrowseItem,
  type WorkRecordEntity,
} from "~/domains/work/work-records.contract";
import { listEntities, type ListEntity } from "~/entity/model/list-contracts";

export {
  browseItemFromEntityRow,
  browseItemFromUsdaRow,
  listProjectionFields,
  WORK_RECORD_GROUPS,
  WORK_RECORD_ORDER,
};

export type WorkAllRecordsEntity = WorkRecordEntity;
export type WorkAllRecordsSubView = "records" | "usda";

const workAllRecordsSubViewSchema = z.enum(["records", "usda"]);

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
const QUALITY_ENTITY_SET: ReadonlySet<string> = new Set(qualityEntities);
const SEARCHABLE_SET: ReadonlySet<string> = new Set(searchableEntities);
const MEMBER_PRIVATE_SET: ReadonlySet<string> = new Set([
  "vendorAccount",
  "email",
  "shopOrder",
  "run",
]);

export const isMemberPrivateWorkEntity = (entity: WorkAllRecordsEntity) =>
  MEMBER_PRIVATE_SET.has(entity);

export const isQualityEntity = (
  entity: WorkAllRecordsEntity,
): entity is QualityEntity => QUALITY_ENTITY_SET.has(entity);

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

type RecordChecksSummary = {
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

type TypeChecklistRow = {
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
  if (!isQualityEntity(entity)) return [];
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
