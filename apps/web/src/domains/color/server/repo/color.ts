import type { ColorRecord, SetColorInput } from "@cubby/schemas/color";
import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor, type VendorId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull } from "drizzle-orm";

import {
  colorBook,
  colorNameKey,
  type ColorBook,
} from "~/domains/color/server/policy/resolve-color";
import type { DrizzleTransaction } from "~/server/db";
import type { Database } from "~/server/db/database";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { vendor } from "~/server/db/schema";
import { color, type ColorRow } from "~/server/db/tables/color";
import { createAppError } from "~/server/errors/app-error";
import { generateCode } from "~/server/generic/shortcode/generate-code";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

const CODE_ATTEMPTS = 6;

/** Every live color; a few hundred short rows, read whole. */
export async function loadColorBook(
  db: RepositoryQueryInput,
): Promise<ColorBook<ColorRow>> {
  return colorBook(
    await repositoryQueries(db)
      .select()
      .from(color)
      .where(isNull(color.deletedAt)),
  );
}

export function toColorRecord(
  row: ColorRow,
  brand: { shortcode: string; name: string } | null,
): ColorRecord {
  return {
    id: row.shortcode,
    name: row.name,
    brand: brand
      ? { id: parseShortcodeFor("vendor", brand.shortcode), name: brand.name }
      : null,
    family: row.family,
    secondaryFamily: row.secondaryFamily,
    hexes: [row.hex, row.secondaryHex].flatMap((hex) => hex ?? []),
    source: row.source,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** A person's value stands; a manufacturer's outranks a photo's or a guess. */
const SOURCE_RANK = { ai: 0, photo: 1, manufacturer: 2, member: 3 } as const;

/** Create or correct one color by brand and name. Weaker sources never win. */
export async function setColor(
  db: Database,
  input: SetColorInput,
  _actor: ActorContext,
): Promise<ColorRecord> {
  const nameKey = colorNameKey(input.name);
  if (!nameKey)
    throw createAppError("CONSTRAINT_VIOLATION", "Name the color first.");
  if (input.secondaryFamily === input.family && input.hexes.length < 2)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A second color needs its own family or shade.",
    );
  return repositoryTransactionDatabase(db, async (tx) => {
    const brandId = input.brandId
      ? await resolveOrThrow(tx, "vendor", input.brandId)
      : null;
    const q = repositoryQueries(tx);
    const [brand] = brandId
      ? await q
          .select({ shortcode: vendor.shortcode, name: vendor.name })
          .from(vendor)
          .where(eq(vendor.id, brandId))
      : [];
    const values = {
      name: input.name,
      family: input.family,
      secondaryFamily: input.secondaryFamily,
      hex: input.hexes[0]?.toUpperCase() ?? null,
      secondaryHex: input.hexes[1]?.toUpperCase() ?? null,
      source: input.source,
    };
    const live = and(
      brandId ? eq(color.brandId, brandId) : isNull(color.brandId),
      eq(color.nameKey, nameKey),
      isNull(color.deletedAt),
    );
    for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
      const [existing] = await q.select().from(color).where(live).for("update");
      if (existing) {
        if (SOURCE_RANK[existing.source] > SOURCE_RANK[input.source])
          return toColorRecord(existing, brand ?? null);
        const [updated] = await q
          .update(color)
          .set({ ...values, updatedAt: new Date() })
          .where(eq(color.id, existing.id))
          .returning();
        return toColorRecord(updated!, brand ?? null);
      }
      // A clash is either a taken code or a concurrent first sight of this
      // name; the next pass tells them apart.
      const [created] = await q
        .insert(color)
        .values({ ...values, brandId, nameKey, shortcode: generateCode("CLR") })
        .onConflictDoNothing()
        .returning();
      if (created) return toColorRecord(created, brand ?? null);
    }
    throw createAppError("DUPLICATE_RECORD", "Could not save this color.");
  });
}

export async function deleteColor(
  db: Database,
  id: string,
): Promise<{ id: string; deleted: boolean }> {
  const now = new Date();
  const rows = await repositoryQueries(db)
    .update(color)
    .set({ deletedAt: now, updatedAt: now })
    .where(and(eq(color.shortcode, id), isNull(color.deletedAt)))
    .returning({ id: color.id });
  return { id, deleted: rows.length > 0 };
}

/** Merge brands: each name keeps its better-sourced shade, then the keeper's. */
export async function foldBrandColors(
  tx: DrizzleTransaction,
  { keepId, losers }: { keepId: VendorId; losers: readonly VendorId[] },
): Promise<void> {
  const rows = await tx
    .select()
    .from(color)
    .where(
      and(inArray(color.brandId, [keepId, ...losers]), isNull(color.deletedAt)),
    )
    .for("update");
  const best = new Map<string, ColorRow>();
  for (const row of rows) {
    const held = best.get(row.nameKey);
    const gain = held
      ? SOURCE_RANK[row.source] - SOURCE_RANK[held.source] ||
        Number(row.brandId === keepId) - Number(held.brandId === keepId) ||
        row.updatedAt.getTime() - held.updatedAt.getTime()
      : 1;
    if (gain > 0) best.set(row.nameKey, row);
  }
  const kept = new Set([...best.values()].map(({ id }) => id));
  const dropped = rows.filter(({ id }) => !kept.has(id)).map(({ id }) => id);
  const now = new Date();
  // Retire duplicates first so the moves never meet a live twin.
  if (dropped.length)
    await tx
      .update(color)
      .set({ deletedAt: now, updatedAt: now })
      .where(inArray(color.id, dropped));
  await tx
    .update(color)
    .set({ brandId: keepId })
    .where(and(inArray(color.brandId, [...losers]), isNull(color.deletedAt)));
}
