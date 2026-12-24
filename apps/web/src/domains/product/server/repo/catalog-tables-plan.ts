/** Pure planning for catalog tables: sticky layout merge, batching, group cohesion. */
import type {
  CatalogCells,
  CatalogTableColumn,
} from "@cubby/schemas/catalog-table";
import type { ProductId, VendorId } from "@cubby/schemas/identifiers";

import { MAX_TABLES } from "~/server/ai/policy/prompts/catalog-tables";

import { verifiedColumns, type FactColumns } from "./product-group-facts";

const MAX_SAMPLE = 200;
const MAX_BATCH = 24;
const MAX_COLS = 6;
const FORBIDDEN = new Set([
  "product",
  "product_name",
  "name",
  "title",
  "brand",
  "maker",
  "manufacturer",
  "price",
  "cost",
  "last_price",
  "stock",
  "on_hand",
]);

export type PlannedCatalogTable = {
  id: string;
  title: string;
  columns: CatalogTableColumn[];
  position: number;
};

/** The key of a table's own Size column, which falls back to the Product's size. */
export const SIZE_COLUMN_KEY = "size";

const cleanKey = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .slice(0, 40);

function sanitizeColumns(
  cols: readonly CatalogTableColumn[],
  existing: readonly CatalogTableColumn[] = [],
): CatalogTableColumn[] {
  const seenKeys = new Set(existing.map((c) => c.key));
  const seenLabels = new Set(existing.map((c) => cleanKey(c.label)));
  const out: CatalogTableColumn[] = [];
  for (const col of cols) {
    if (seenKeys.size >= MAX_COLS) break;
    const label = col.label.trim().slice(0, 40);
    const labelKey = cleanKey(label);
    const key =
      labelKey === SIZE_COLUMN_KEY ? SIZE_COLUMN_KEY : cleanKey(col.key);
    if (
      !key ||
      !labelKey ||
      FORBIDDEN.has(key) ||
      FORBIDDEN.has(labelKey) ||
      seenKeys.has(key) ||
      seenLabels.has(labelKey)
    )
      continue;
    seenKeys.add(key);
    seenLabels.add(labelKey);
    out.push({ key, label, kind: col.kind });
  }
  return out;
}

/** Merge a proposed layout into the tables to keep, whose columns stay. Empty when nothing usable. */
export function mergeCatalogLayout(
  existing: readonly PlannedCatalogTable[],
  proposed: readonly {
    title: string;
    columns: readonly CatalogTableColumn[];
  }[],
): PlannedCatalogTable[] {
  const byTitle = new Map<
    string,
    { title: string; columns: readonly CatalogTableColumn[] }
  >();
  for (const t of proposed) {
    const title = t.title.trim().slice(0, 80);
    const norm = title.toLowerCase();
    if (title && !byTitle.has(norm))
      byTitle.set(norm, { title, columns: t.columns });
  }
  if (existing.length) {
    const out: PlannedCatalogTable[] = existing.map((t, position) => {
      const match = byTitle.get(t.title.trim().toLowerCase());
      const added = match ? sanitizeColumns(match.columns, t.columns) : [];
      return {
        id: t.id,
        title: t.title,
        columns: [...t.columns, ...added],
        position,
      };
    });
    const have = new Set(existing.map((t) => t.title.trim().toLowerCase()));
    for (const [norm, t] of byTitle) {
      if (out.length >= MAX_TABLES) break;
      if (!have.has(norm))
        out.push({
          id: crypto.randomUUID(),
          title: t.title,
          columns: sanitizeColumns(t.columns),
          position: out.length,
        });
    }
    return out;
  }
  return [...byTitle.values()].slice(0, MAX_TABLES).map((t, position) => ({
    id: crypto.randomUUID(),
    title: t.title,
    columns: sanitizeColumns(t.columns),
    position,
  }));
}

const byNameAndId = <T extends { name: string; id: string }>(a: T, b: T) =>
  a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

function strideSample<T>(sorted: readonly T[], count: number): T[] {
  if (count <= 0) return [];
  if (sorted.length <= count) return [...sorted];
  return Array.from(
    { length: count },
    (_, i) => sorted[Math.floor((i * sorted.length) / count)]!,
  );
}

export function sampleForLayout<T extends { name: string; id: string }>(
  items: readonly T[],
  isUnplaced?: (item: T) => boolean,
  maxSample = MAX_SAMPLE,
): T[] {
  if (items.length <= maxSample) return [...items].sort(byNameAndId);
  if (!isUnplaced) return strideSample([...items].sort(byNameAndId), maxSample);
  const unplaced: T[] = [];
  const placed: T[] = [];
  for (const item of items) {
    if (isUnplaced(item)) unplaced.push(item);
    else placed.push(item);
  }
  unplaced.sort(byNameAndId);
  placed.sort(byNameAndId);
  const picked =
    unplaced.length >= maxSample
      ? strideSample(unplaced, maxSample)
      : [...unplaced, ...strideSample(placed, maxSample - unplaced.length)];
  return picked.sort(byNameAndId);
}

type Groupable = {
  id: ProductId;
  name: string;
  brandId: VendorId | null;
  groupKey: string | null;
};
export const productGroupSlot = (
  brandId: VendorId | null,
  groupKey: string | null,
) => (brandId && groupKey ? `${brandId}:${groupKey}` : null);

export function batchCategoryProducts<T extends Groupable>(
  items: readonly T[],
  maxBatch = MAX_BATCH,
): T[][] {
  const sorted = [...items].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  const bundles: T[][] = [];
  const groups = new Map<string, T[]>();
  for (const item of sorted) {
    const slot = productGroupSlot(item.brandId, item.groupKey);
    if (!slot) {
      bundles.push([item]);
      continue;
    }
    const bundle = groups.get(slot) ?? [];
    if (!groups.has(slot)) {
      groups.set(slot, bundle);
      bundles.push(bundle);
    }
    bundle.push(item);
  }
  const batches: T[][] = [];
  let cur: T[] = [];
  for (const bundle of bundles) {
    for (let i = 0; i < bundle.length; i += maxBatch) {
      const slice = bundle.slice(i, i + maxBatch);
      if (cur.length && cur.length + slice.length > maxBatch) {
        batches.push(cur);
        cur = [];
      }
      cur.push(...slice);
    }
  }
  if (cur.length) batches.push(cur);
  return batches;
}

export type RawCatalogPlacement<T extends FactColumns & Groupable> = {
  row: T;
  tableId: string | null;
  proposedCells: Readonly<Record<string, string | null | undefined>>;
  answerHash: string | null;
};
export type VerifiedCatalogPlacement<T extends FactColumns & Groupable> = {
  row: T;
  tableId: string | null;
  cells: CatalogCells;
  answerHash: string | null;
};

/** Keep product group members in one table (majority, earliest position tie-break) and verify cells. */
export function enforceGroupTableCohesion<T extends FactColumns & Groupable>(
  placements: readonly RawCatalogPlacement<T>[],
  tables: readonly PlannedCatalogTable[],
): VerifiedCatalogPlacement<T>[] {
  const byId = new Map(tables.map((t) => [t.id, t]));
  const groups = new Map<string, RawCatalogPlacement<T>[]>();
  for (const p of placements) {
    const slot = productGroupSlot(p.row.brandId, p.row.groupKey);
    if (slot) groups.set(slot, [...(groups.get(slot) ?? []), p]);
  }
  const groupTable = new Map<string, string | null>();
  for (const [slot, members] of groups) {
    if (members.length < 2) continue;
    const votes = new Map<string, number>();
    for (const m of members)
      if (m.tableId && byId.has(m.tableId))
        votes.set(m.tableId, (votes.get(m.tableId) ?? 0) + 1);
    const [winner] = [...votes].sort(
      ([a, ca], [b, cb]) =>
        cb - ca ||
        (byId.get(a)?.position ?? 0) - (byId.get(b)?.position ?? 0) ||
        a.localeCompare(b),
    );
    groupTable.set(slot, winner?.[0] ?? null);
  }
  return placements.map((p) => {
    const slot = productGroupSlot(p.row.brandId, p.row.groupKey);
    const id =
      slot && groupTable.has(slot)
        ? (groupTable.get(slot) ?? null)
        : p.tableId && byId.has(p.tableId)
          ? p.tableId
          : null;
    const table = id ? byId.get(id) : undefined;
    return {
      row: p.row,
      tableId: table?.id ?? null,
      cells: table
        ? verifiedColumns(
            p.row,
            table.columns.map((c) => c.key),
            p.proposedCells,
          )
        : {},
      answerHash: p.answerHash,
    };
  });
}

export function groupDisplayTitle(
  members: readonly { name: string }[],
): string {
  if (!members.length) return "";
  const lists = members.map((m) => m.name.trim().split(/\s+/u));
  let len = 0;
  while (
    len < lists[0]!.length &&
    lists.every((t) => t[len]?.toLowerCase() === lists[0]![len]!.toLowerCase())
  )
    len += 1;
  const common = lists[0]!
    .slice(0, len)
    .join(" ")
    .replace(/[\s,/\-–—:;(]+$/u, "")
    .trim();
  return common.length >= 2
    ? common
    : [...members].sort((a, b) => a.name.length - b.name.length)[0]!.name;
}
