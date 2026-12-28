import {
  detailBreadcrumbSchema,
  type DetailBreadcrumb,
} from "@cubby/schemas/entity-detail-summary";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { entityKernelFacts } from "@cubby/schemas/entity-manifest";
import { entitySummary } from "@cubby/schemas/entity-summary";
import {
  ENTITY_LABEL,
  ENTITY_NOT_FOUND_REASON,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import { eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { projectEntityResult } from "~/contracts/mcp-projections";
import {
  readDisplayReferenceField,
  readRecordField,
} from "~/entity/entity-references";
import {
  listReadRowSchema,
  type ListReadRow,
} from "~/entity/model/list-read-fields";
import { householdLocalDate } from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { entityIdentity } from "~/server/db/retained-tables";
import { location } from "~/server/db/schema";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import type { EntityKernelEntity } from "~/server/entity-kernel/contracts";
import { parseSchema } from "~/server/entity-kernel/list-input";
import { loadEntityReadBinding } from "~/server/entity-kernel/read-binding";
import {
  getPreloadedEntityDisplayMedia,
  withUniversalEntityMedia,
} from "~/server/entity-kernel/repo/entity-display-image";
import { withRecordEmoji } from "~/server/entity-kernel/repo/entity-emoji";
import { isShortcodeEntity } from "~/server/entity-kernel/repo/entity-identity";
import { createAppError } from "~/server/errors/app-error";
import {
  publicFieldEnvelopeRows,
  selectedFieldEnvelopeSchema,
} from "~/server/generic/derived/repo/public-read";
import type { PageFieldReadContexts } from "~/server/generic/derived/repo/read-context";
import { detailBreadcrumb } from "~/server/generic/entity-detail/repo/detail-breadcrumb";
import { selectedListProjection } from "~/server/generic/list/repo/list-projection";
import { selectListReadFields } from "~/server/generic/list/repo/list-read-schema";

import {
  projectSelection,
  type ReadSelection,
  selectionReadFields,
  summaryReadFields,
} from "./entity-field-selection";

const listReadRowsSchema = z.array(listReadRowSchema);

const DETAIL_MEDIA_FIELDS = new Set([
  "displayImages",
  "images",
  "labelImages",
  "attachments",
]);

const canonicalIdentity = alias(entityIdentity, "canonical");

const locationPlacementSchema = z.object({ locationId: z.string() }).nullish();
const locationBreadcrumbRowSchema = z.object({
  rootCode: z.string(),
  shortcode: z.string(),
  name: z.string(),
});

/**
 * Load location ancestor breadcrumbs for a batch of location shortcodes in one
 * cycle-safe recursive CTE, matching `locationBreadcrumb` in `location/tree.ts`.
 */
async function loadLocationBreadcrumbsBatch(
  db: Database,
  shortcodes: readonly string[],
): Promise<Map<string, DetailBreadcrumb>> {
  const unique = [...new Set(shortcodes)];
  const result = new Map<string, DetailBreadcrumb>();
  if (unique.length === 0) return result;
  const { rows } = await repositoryQueries(db).execute<Record<string, unknown>>(
    sql`
      WITH RECURSIVE ancestors AS (
        SELECT
          ${location.shortcode} AS "rootCode",
          ${location.id} AS "locationId",
          ${location.parentId} AS "parentId",
          0 AS depth,
          ARRAY[${location.id}] AS path,
          ${location.shortcode} AS shortcode,
          ${location.name} AS name
        FROM ${location}
        WHERE ${inArray(location.shortcode, unique)}

        UNION ALL

        SELECT
          a."rootCode",
          l."id" AS "locationId",
          l."parentId" AS "parentId",
          a.depth + 1 AS depth,
          a.path || l."id" AS path,
          l."shortcode" AS shortcode,
          l."name" AS name
        FROM ${location} l
        INNER JOIN ancestors a ON l."id" = a."parentId"
        WHERE NOT (l."id" = ANY(a.path))
      )
      SELECT "rootCode", shortcode, name
      FROM ancestors
      ORDER BY "rootCode", depth DESC
    `,
  );
  for (const row of z.array(locationBreadcrumbRowSchema).parse(rows)) {
    const chain = result.get(row.rootCode) ?? [];
    chain.push({
      entity: "location",
      id: parseShortcodeFor("location", row.shortcode),
      name: row.name,
    });
    result.set(row.rootCode, chain);
  }
  return result;
}

/**
 * Resolve detail breadcrumbs for every record in a set-based full get without
 * running one recursive location query per row.
 */
async function resolveDetailBreadcrumbsBatch(
  db: Database,
  entity: EntityKernelEntity,
  records: readonly Record<string, unknown>[],
): Promise<Array<DetailBreadcrumb | undefined>> {
  const key = entitySummary[entity].detail.hero.breadcrumb;
  if (key === null) return records.map(() => undefined);

  const field = entityFieldModels[entity].fields.find(
    (candidate) => candidate.key === key,
  );
  if (field === undefined) return records.map(() => []);

  // Fast path: location breadcrumbs (Product `primaryPlacement`, Location `parent`,
  // or any entity whose hero breadcrumb references `location`) batch in one CTE.
  const isProductPlacementBreadcrumb =
    entity === "product" && field.reference === null && field.readKey !== null;
  const isLocationRefBreadcrumb = field.reference?.entity === "location";

  if (isProductPlacementBreadcrumb || isLocationRefBreadcrumb) {
    const projected = records.map((record) =>
      readRecordField(record, "breadcrumb", detailBreadcrumbSchema.optional()),
    );
    const locationCodes = records.map((record, index) => {
      if (projected[index] !== undefined) return null;
      if (isProductPlacementBreadcrumb) {
        const placement = locationPlacementSchema.parse(
          readRecordField(record, field.readKey!, z.unknown()),
        );
        return placement?.locationId ?? null;
      }
      const [target] = readDisplayReferenceField(record, field)?.items ?? [];
      return target?.id ?? null;
    });
    const wanted = locationCodes.filter(
      (code): code is string => code !== null,
    );
    const byCode = await loadLocationBreadcrumbsBatch(db, wanted);
    return records.map((_, index) => {
      if (projected[index] !== undefined) return projected[index];
      const code = locationCodes[index];
      return code ? (byCode.get(code) ?? []) : [];
    });
  }

  return Promise.all(
    records.map((record) => detailBreadcrumb(db, entity, record)),
  );
}

/**
 * One set-based batch of `get` commands on the same entity with the same
 * requested detail and field selection.
 */
type McpEntityGetGroup = {
  entity: EntityKernelEntity;
  items: readonly {
    id: string;
    missing: "error" | "null";
  }[];
  detail: "summary" | "compact" | "full";
  selection: ReadSelection | null;
};

type McpEntityGetOutcome =
  | { ok: true; result: z.output<ParseableSchema> }
  | { ok: false; error: unknown };

/**
 * Set-based executor for `get` commands sharing one entity, detail level, and
 * field selection. Injectable beside {@link McpEntityExecutor}; returning
 * `null` falls back to per-item execution.
 */
export type McpEntityGetsExecutor = (
  context: EntityKernelContext,
  group: McpEntityGetGroup,
) => Promise<ReadonlyArray<McpEntityGetOutcome> | null>;

function projectGetResult(
  entity: EntityKernelEntity,
  detail: "summary" | "compact" | "full",
  selection: ReadSelection | null,
  item: unknown,
): z.output<ParseableSchema> {
  const raw = { action: "get" as const, entity, item };
  if (selection) return projectSelection(raw, selection);
  return projectEntityResult(
    {
      action: "get",
      resultDetail: detail === "full" ? "full" : "summary",
    },
    raw,
  );
}

function stripToRepositoryDetail(
  entity: EntityKernelEntity,
  schema: ParseableSchema,
  rawRecord: unknown,
): Record<string, unknown> {
  if (
    typeof rawRecord !== "object" ||
    rawRecord === null ||
    Array.isArray(rawRecord)
  ) {
    throw new Error(
      `Entity ${entity} detail read returned a non-object record`,
    );
  }
  if (schema instanceof z.ZodObject) {
    const source = rawRecord as Record<string, unknown>;
    const record: Record<string, unknown> = {};
    for (const key of Object.keys(schema.shape)) {
      if (Object.hasOwn(source, key)) record[key] = source[key];
    }
    return record;
  }
  const parsed = schema.parse(rawRecord);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `Entity ${entity} detail read returned a non-object record`,
    );
  }
  return parsed as Record<string, unknown>;
}

/**
 * Read a set of same-entity `get` items with matching detail and fields in a
 * constant number of queries, preserving exact single-`get` semantics for
 * live rows, absorbed merge redirects, deleted/missing errors, `missing:
 * "null"`, member visibility, duplicates, and per-item malformed-id errors.
 */
export const executeEntityGets: McpEntityGetsExecutor = async (
  context,
  group,
) => {
  const { entity, items, detail, selection } = group;
  const binding = await loadEntityReadBinding(entity);

  const parsedItems = items.map((item) => {
    try {
      const parsedId = parseSchema<typeof binding.schemas.id, string>(
        binding.schemas.id,
        item.id,
      );
      return {
        ok: true as const,
        parsedId,
        missing: item.missing,
      };
    } catch (error) {
      return { ok: false as const, error };
    }
  });

  const uniqueValidIds = [
    ...new Set(
      parsedItems.flatMap((entry) => (entry.ok ? [entry.parsedId] : [])),
    ),
  ];
  if (uniqueValidIds.length === 0) {
    return parsedItems.map((entry) =>
      entry.ok
        ? { ok: false as const, error: new Error("Unreachable") }
        : { ok: false as const, error: entry.error },
    );
  }

  const narrowFields = selection
    ? selectionReadFields(entity, "get", selection)
    : detail === "summary"
      ? summaryReadFields(entity)
      : null;
  const detailObject =
    binding.schemas.detail instanceof z.ZodObject &&
    binding.schemas.detail.shape.fields instanceof z.ZodObject
      ? binding.schemas.detail
      : null;
  const useNarrow = narrowFields !== null && detailObject !== null;
  const projection = useNarrow
    ? selectedListProjection(
        binding.repository.scaffold.readSchema,
        narrowFields,
      )
    : undefined;

  const reader = {
    actor: context.actorContext,
    usdaClient: context.usdaClient,
  };
  const initialPage = await binding.repository.scaffold.get(
    context.db,
    uniqueValidIds,
    projection,
    reader,
    { includeFieldReads: true, qualitySource: "live" },
  );

  const rowsByCode = new Map<string, ListReadRow>();
  for (const row of initialPage.data) {
    rowsByCode.set(row.id, row);
  }
  let mergedFieldReads: PageFieldReadContexts | undefined =
    initialPage.fieldReads;
  let sharedPreloadedMedia = initialPage.data[0]
    ? getPreloadedEntityDisplayMedia(initialPage.data[0])
    : undefined;

  const resolvedCodeByRequested = new Map<string, string>();
  const missingMessageByCode = new Map<string, string | null>();
  const missingCodes: string[] = [];

  for (const code of uniqueValidIds) {
    if (rowsByCode.has(code)) {
      resolvedCodeByRequested.set(code, code);
    } else {
      missingCodes.push(code);
    }
  }

  // Resolve all missing/deleted/merged codes in one batched `Entity` lookup,
  // followed by at most one set-based read for live merge survivors.
  if (missingCodes.length > 0 && isShortcodeEntity(binding.entity)) {
    const identityRows = await getDb(context.db)
      .select({
        id: entityIdentity.id,
        kind: entityIdentity.kind,
        shortcode: entityIdentity.shortcode,
        deletedAt: entityIdentity.deletedAt,
        canonicalId: canonicalIdentity.id,
        canonicalShortcode: canonicalIdentity.shortcode,
        canonicalDeletedAt: canonicalIdentity.deletedAt,
      })
      .from(entityIdentity)
      .leftJoin(
        canonicalIdentity,
        eq(canonicalIdentity.id, entityIdentity.mergedIntoId),
      )
      .where(inArray(entityIdentity.shortcode, missingCodes));

    const identityByCode = new Map(
      identityRows
        .filter((row) => row.shortcode !== null)
        .map((row) => [row.shortcode!, row]),
    );

    const redirectTargets = new Map<string, string>();
    const targetsToLoad: string[] = [];

    for (const code of missingCodes) {
      const row = identityByCode.get(code);
      if (!row || row.kind !== binding.entity) {
        missingMessageByCode.set(code, null);
        continue;
      }
      if (row.canonicalId !== null && row.canonicalShortcode !== null) {
        if (row.canonicalDeletedAt === null) {
          const canonicalCode = parseSchema<typeof binding.schemas.id, string>(
            binding.schemas.id,
            row.canonicalShortcode,
          );
          redirectTargets.set(code, canonicalCode);
          if (!rowsByCode.has(canonicalCode)) {
            targetsToLoad.push(canonicalCode);
          }
        } else {
          missingMessageByCode.set(
            code,
            `${ENTITY_LABEL[binding.entity]} not found: ${code} — it was merged into ${row.canonicalShortcode}, which was deleted on ${householdLocalDate(row.canonicalDeletedAt)}.`,
          );
        }
        continue;
      }
      if (row.deletedAt !== null) {
        missingMessageByCode.set(
          code,
          `${ENTITY_LABEL[binding.entity]} not found: ${code} — it was deleted on ${householdLocalDate(row.deletedAt)}.`,
        );
        continue;
      }
      missingMessageByCode.set(code, null);
    }

    const uniqueTargetsToLoad = [...new Set(targetsToLoad)];
    if (uniqueTargetsToLoad.length > 0) {
      const redirectPage = await binding.repository.scaffold.get(
        context.db,
        uniqueTargetsToLoad,
        projection,
        reader,
        { includeFieldReads: true, qualitySource: "live" },
      );
      for (const row of redirectPage.data) {
        rowsByCode.set(row.id, row);
      }
      if (redirectPage.fieldReads) {
        mergedFieldReads = new Map([
          ...(mergedFieldReads ?? []),
          ...redirectPage.fieldReads,
        ]);
      }
      if (initialPage.data.length > 0 && redirectPage.data.length > 0) {
        sharedPreloadedMedia = undefined;
      } else if (redirectPage.data[0]) {
        sharedPreloadedMedia = getPreloadedEntityDisplayMedia(
          redirectPage.data[0],
        );
      }
    }

    for (const [requestedCode, canonicalCode] of redirectTargets) {
      if (rowsByCode.has(canonicalCode)) {
        resolvedCodeByRequested.set(requestedCode, canonicalCode);
      } else {
        missingMessageByCode.set(requestedCode, null);
      }
    }
  }

  const foundCodes = [...new Set(resolvedCodeByRequested.values())];
  const foundRows = foundCodes.map((code) => rowsByCode.get(code)!);
  const projectedByCode = new Map<string, z.output<ParseableSchema>>();

  if (foundRows.length > 0) {
    if (useNarrow && projection && narrowFields) {
      const emojiField = entityKernelFacts[binding.entity].recordEmojiField;
      const rows = projection.some((field) => DETAIL_MEDIA_FIELDS.has(field))
        ? listReadRowsSchema.parse(
            await withUniversalEntityMedia(
              context.db,
              binding.entity,
              foundRows,
              true,
              mergedFieldReads,
              sharedPreloadedMedia,
            ),
          )
        : emojiField && projection.includes(emojiField)
          ? await withRecordEmoji(context.db, binding.entity, foundRows)
          : foundRows;

      const readSchema = binding.repository.scaffold.readSchema;
      for (const row of rows) {
        const required = narrowFields.filter(
          (field) =>
            !readSchema.omittable.has(field) || Object.hasOwn(row, field),
        );
        selectListReadFields(row, required);
      }
      const selectedSchema = selectedFieldEnvelopeSchema(
        detailObject,
        narrowFields,
      );
      const enveloped = await publicFieldEnvelopeRows({
        db: context.db,
        entity: binding.entity,
        schema: selectedSchema,
        rows,
        contexts: mergedFieldReads,
      });
      for (const [index, code] of foundCodes.entries()) {
        const item = enveloped[index] ?? null;
        projectedByCode.set(
          code,
          projectGetResult(entity, detail, selection, item),
        );
      }
    } else {
      const records = foundRows.map((row) =>
        stripToRepositoryDetail(
          binding.entity,
          binding.schemas.repositoryDetail,
          row,
        ),
      );
      const breadcrumbsPromise = resolveDetailBreadcrumbsBatch(
        context.db,
        binding.entity,
        records,
      );
      breadcrumbsPromise.catch(() => {
        // SILENT: surfaced when `Promise.all` awaits `breadcrumbsPromise` below.
      });
      const mediaItems = await withUniversalEntityMedia(
        context.db,
        binding.entity,
        records,
        true,
        mergedFieldReads,
        sharedPreloadedMedia,
      );
      const [enveloped, breadcrumbs] = await Promise.all([
        publicFieldEnvelopeRows({
          db: context.db,
          entity: binding.entity,
          schema: binding.schemas.detail,
          rows: mediaItems,
          contexts: mergedFieldReads,
        }),
        breadcrumbsPromise,
      ]);
      for (const [index, code] of foundCodes.entries()) {
        const row = enveloped[index];
        const breadcrumb = breadcrumbs[index];
        const item =
          row === undefined
            ? null
            : breadcrumb === undefined
              ? row
              : {
                  ...row,
                  breadcrumb: detailBreadcrumbSchema.parse(breadcrumb),
                };
        projectedByCode.set(
          code,
          projectGetResult(entity, detail, selection, item),
        );
      }
    }
  }

  return parsedItems.map((entry): McpEntityGetOutcome => {
    if (!entry.ok) return { ok: false, error: entry.error };
    const resolvedCode = resolvedCodeByRequested.get(entry.parsedId);
    if (resolvedCode !== undefined && projectedByCode.has(resolvedCode)) {
      return { ok: true, result: projectedByCode.get(resolvedCode)! };
    }
    if (entry.missing === "null") {
      return {
        ok: true,
        result: projectGetResult(entity, detail, selection, null),
      };
    }
    const missingMessage = missingMessageByCode.get(entry.parsedId) ?? null;
    return {
      ok: false,
      error: createAppError(
        ENTITY_NOT_FOUND_REASON[binding.entity],
        missingMessage ??
          `${ENTITY_LABEL[binding.entity]} ${entry.parsedId} not found`,
      ),
    };
  });
};
