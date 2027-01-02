import { AsyncLocalStorage } from "node:async_hooks";

import {
  entityFieldModels,
  entityFieldAssignmentKeys,
} from "@cubby/schemas/entity-fields";
import type { ShortcodeEntity } from "@cubby/schemas/entity-manifest";
import { minorToMoney } from "@cubby/schemas/values/money";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { getTableColumns, sql, type AnyColumn } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { entityIdentity } from "~/server/db/entity-identity-schema";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { storedScalarSql } from "~/server/db/helpers/transform";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import {
  currentReadFacts,
  type CurrentReadFacts,
} from "~/server/generic/derived/repo/read-context";

const intentRow = z.object({
  id: z.string(),
  raw: currentReadFacts,
});
const intentRows = z.array(intentRow);
const referenceIdSchema = z.string();
const referenceUuidSchema = z.uuid();
const identityRows = z.array(
  z.object({ id: z.string(), shortcode: z.string() }),
);

/**
 * Physical FK columns whose scaffold SELECT already fetches the exact
 * referenced row's shortcode alongside the raw UUID column. Only 1:1 physical
 * lookups (`WHERE target.id = table.<fk>`) belong here — never effective or
 * inherited fallbacks. When a helper column is absent or null (e.g. a
 * soft-deleted reference filtered by `notDeleted`, or a narrowed projection),
 * resolution falls back to `"Entity"`.
 */
const PRELOADED_REFERENCE_SHORTCODE_COLUMNS: Partial<
  Record<ShortcodeEntity, Readonly<Record<string, string>>>
> = {
  purchase: {
    vendorId: "vendorShortcode",
    vendorAccountId: "vendorAccountShortcode",
    spendingCategoryId: "spendingCategoryShortcode",
    defaultProjectId: "defaultProjectShortcode",
    defaultOutingId: "defaultOutingShortcode",
    pointsAccountId: "pointsAccountShortcode",
  },
};

function preloadedReferenceShortcode(
  entity: ShortcodeEntity,
  rawRow: CurrentReadFacts | undefined,
  fieldKey: string,
  targetEntity: string,
): string | null {
  if (!rawRow) return null;
  const helperKey = PRELOADED_REFERENCE_SHORTCODE_COLUMNS[entity]?.[fieldKey];
  if (!helperKey || !Object.hasOwn(rawRow, helperKey)) return null;
  const candidate = rawRow[helperKey];
  if (typeof candidate !== "string") return null;
  const parsed = parseShortcode(candidate);
  return parsed?.type === targetEntity ? parsed.shortcode : null;
}

/**
 * Page-scoped bridge allowing `list-projection.ts` to share UUID→shortcode
 * mappings already resolved by `lookupReferenceBuckets` with concurrent
 * `loadCurrentAssignmentFacts` runs inside `withPageFields`.
 */
type PageReferenceShortcodeBridge = {
  claim(
    ids: readonly string[],
    resolved: Promise<ReadonlyMap<string, string>>,
  ): void;
  waitFor(ids: ReadonlySet<string>): Promise<ReadonlyMap<string, string>>;
};

const pageReferenceShortcodes =
  new AsyncLocalStorage<PageReferenceShortcodeBridge>();

export function createPageReferenceShortcodeBridge(): PageReferenceShortcodeBridge {
  const claimed = new Map<string, Promise<ReadonlyMap<string, string>>>();
  return {
    claim(ids, resolved) {
      for (const id of ids) {
        if (!claimed.has(id)) claimed.set(id, resolved);
      }
    },
    async waitFor(ids) {
      if (claimed.size === 0 || ids.size === 0) return new Map();
      const pending = new Set<Promise<ReadonlyMap<string, string>>>();
      for (const id of ids) {
        const batch = claimed.get(id);
        if (batch) pending.add(batch);
      }
      if (pending.size === 0) return new Map();
      const maps = await Promise.all(pending);
      const merged = new Map<string, string>();
      for (const map of maps) {
        for (const [id, shortcode] of map) {
          if (ids.has(id)) merged.set(id, shortcode);
        }
      }
      return merged;
    },
  };
}

export function withPageReferenceShortcodes<T>(
  bridge: PageReferenceShortcodeBridge,
  fn: () => T,
): T {
  return pageReferenceShortcodes.run(bridge, fn);
}

export function currentPageReferenceShortcodes():
  | PageReferenceShortcodeBridge
  | undefined {
  return pageReferenceShortcodes.getStore();
}

/** Hydration may replace a stored value; page facts retain the assignment before that projection. */
export async function loadCurrentAssignmentFacts(
  db: RepositoryQueryInput,
  entity: ShortcodeEntity,
  rawRows: ReadonlyMap<string, CurrentReadFacts>,
  physicalColumns: "all" | ReadonlySet<string> | undefined,
  requested?: readonly string[],
  sharedShortcodes?: PageReferenceShortcodeBridge,
): Promise<ReadonlyMap<string, CurrentReadFacts>> {
  if (!rawRows.size) return new Map();
  const table = alias(SHORTCODE_TABLE[entity], "assignment_facts");
  const storedColumns: Readonly<Record<string, AnyColumn | undefined>> =
    getTableColumns(table);
  const model = entityFieldModels[entity];
  const keys = [
    ...new Set([
      ...entityFieldAssignmentKeys[entity],
      ...model.fields.flatMap((field) =>
        Object.keys(field.resolution?.none ?? {}),
      ),
    ]),
  ];
  const slots = keys
    .filter((key) => requested === undefined || requested.includes(key))
    .flatMap((key) => {
      const storage = model.storage.find((field) => field.key === key);
      const value = storedScalarSql(storedColumns, key, storage?.specialized);
      if (!value && storage?.specialized === "amount-columns")
        throw new Error(
          `Current ${entity}.${key} requires its declared amount columns`,
        );
      return value ? [{ key, value, specialized: storage?.specialized }] : [];
    });
  const stored = new Map<string, Record<string, unknown>>();
  const physicalFromRow = new Map<string, Set<string>>();
  const missingIds = new Set<string>();
  const missingSlots = new Set<(typeof slots)[number]>();
  for (const [id, row] of rawRows) {
    const saved: Record<string, unknown> = {};
    const fromRow = new Set<string>();
    const has = (key: string) =>
      (physicalColumns === "all" || physicalColumns?.has(key)) &&
      Object.hasOwn(row, key);
    for (const slot of slots) {
      const { key, specialized } = slot;
      if (specialized === "amount-columns") {
        if (has(`${key}Value`) && has(`${key}Unit`)) {
          const value = row[`${key}Value`];
          saved[key] =
            value === null ? null : { value, unit: row[`${key}Unit`] };
          fromRow.add(key);
          continue;
        }
      } else if (has(key)) {
        const value = row[key];
        saved[key] =
          specialized === "minor-unit-money" && value !== null
            ? minorToMoney(z.bigint().parse(value))
            : value instanceof Date
              ? value.toISOString()
              : value;
        fromRow.add(key);
        continue;
      }
      missingSlots.add(slot);
      missingIds.add(id);
    }
    stored.set(id, saved);
    physicalFromRow.set(id, fromRow);
  }
  if (missingIds.size) {
    const columns = [...missingSlots].flatMap(({ key, value }) => [
      sql`${key}::text`,
      value,
    ]);
    const rows = await repositoryQueries(db).execute(
      sql`
    SELECT ${table.id} AS id, jsonb_build_object(${sql.join(columns, sql`, `)}) AS raw
    FROM ${SHORTCODE_TABLE[entity]} AS ${sql.identifier("assignment_facts")}
    WHERE ${table.id} = ANY(${uuidArrayParam([...missingIds])})`,
      "objects",
    );
    for (const { id, raw } of intentRows.parse(rows))
      stored.set(id, { ...raw, ...stored.get(id) });
  }
  const facts = [...rawRows].map(([id, row]) => ({
    id,
    raw: { ...row, ...stored.get(id) },
  }));
  const references = model.fields.filter(
    (field) =>
      field.kind === "identifier" &&
      field.reference &&
      (requested === undefined || requested.includes(field.key)),
  );
  const referenceIds = new Set<string>();
  for (const fact of facts) {
    const fromRow = physicalFromRow.get(fact.id);
    const callerRow = rawRows.get(fact.id);
    for (const field of references) {
      const value = fact.raw[field.key];
      if (value == null) continue;
      const physical = Object.hasOwn(stored.get(fact.id) ?? {}, field.key);
      if (
        !Array.isArray(value) &&
        typeof value === "string" &&
        !parseShortcode(value) &&
        fromRow?.has(field.key) &&
        field.reference
      ) {
        const preloaded = preloadedReferenceShortcode(
          entity,
          callerRow,
          field.key,
          field.reference.entity,
        );
        if (preloaded !== null) {
          fact.raw[field.key] = preloaded;
          continue;
        }
      }
      for (const valueId of Array.isArray(value) ? value : [value]) {
        const id = physical ? referenceIdSchema.parse(valueId) : valueId;
        if (typeof id !== "string" || parseShortcode(id)) continue;
        if (physical) referenceIds.add(referenceUuidSchema.parse(id));
        else {
          const parsed = referenceUuidSchema.safeParse(id);
          if (parsed.success) referenceIds.add(parsed.data);
        }
      }
    }
  }
  if (referenceIds.size) {
    const codes = new Map<string, string>();
    if (sharedShortcodes) {
      for (const [id, shortcode] of await sharedShortcodes.waitFor(
        referenceIds,
      )) {
        codes.set(id, shortcode);
      }
    }
    const unresolvedIds = [...referenceIds].filter((id) => !codes.has(id));
    if (unresolvedIds.length) {
      const identities = await repositoryQueries(db).execute(
        sql`
        SELECT ${entityIdentity.id} AS id, ${entityIdentity.shortcode} AS shortcode
        FROM ${entityIdentity} WHERE ${entityIdentity.id} = ANY(${uuidArrayParam(unresolvedIds)})`,
        "objects",
      );
      for (const identity of identityRows.parse(identities)) {
        codes.set(identity.id, identity.shortcode);
      }
    }
    const codeFor = (value: unknown, physical: boolean) => {
      const id = physical ? referenceIdSchema.parse(value) : value;
      if (typeof id !== "string" || parseShortcode(id)) return id;
      const code = codes.get(id);
      if (!code && physical)
        throw new Error(
          `Current ${entity} assignment has no public reference identity`,
        );
      return code ?? id;
    };
    for (const fact of facts)
      for (const field of references) {
        const value = fact.raw[field.key];
        if (value == null) continue;
        const physical = Object.hasOwn(stored.get(fact.id) ?? {}, field.key);
        fact.raw[field.key] = Array.isArray(value)
          ? value.map((id) => codeFor(id, physical))
          : codeFor(value, physical);
      }
  }
  return new Map(facts.map((fact) => [fact.id, fact.raw]));
}
