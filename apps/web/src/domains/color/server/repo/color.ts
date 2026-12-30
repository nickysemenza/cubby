import {
  colorSource,
  type ColorRecord,
  type ColorSource,
  type SetColorInput,
} from "@cubby/schemas/color";
import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor, type VendorId } from "@cubby/schemas/identifiers";
import { productColorFamily } from "@cubby/schemas/product-color";
import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";

import {
  colorBook,
  colorNameKey,
  type ColorBook,
} from "~/domains/color/server/policy/resolve-color";
import { appendDecisions } from "~/server/ai/fields/repo/append-decisions";
import type { DrizzleTransaction } from "~/server/db";
import type { Database } from "~/server/db/database";
import { databaseForTransaction } from "~/server/db/helpers/core";
import {
  repositoryQueries,
  repositoryTransactionDatabase,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { vendor } from "~/server/db/schema";
import { color, type ColorRow } from "~/server/db/tables/color";
import { decision } from "~/server/db/tables/field-provenance";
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
    hex: row.hex,
    source: row.source,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** A person's value stands; a manufacturer's outranks a photo's or a guess. */
const SOURCE_RANK = { ai: 0, photo: 1, manufacturer: 2, member: 3 } as const;

const isPerson = (actor: ActorContext) =>
  actor.channel !== "system" && !actor.agentId;

/** Only a person's own write may claim to be a person's. */
const sourceFrom = (actor: ActorContext, source: ColorSource): ColorSource =>
  source === "member" && !isPerson(actor) ? "manufacturer" : source;

const colorValues = z.object({
  name: z.string(),
  family: productColorFamily,
  hex: z.string().nullable(),
  source: colorSource,
});
export type ColorValues = z.infer<typeof colorValues>;

const colorChange = z.object({
  action: z.enum(["create", "change", "delete", "merge", "undo"]),
  code: z.string(),
  brandId: z.string().nullable(),
  /** Null when the color did not exist or was deleted. */
  before: colorValues.nullable(),
  after: colorValues.nullable(),
});
type ColorChange = z.infer<typeof colorChange>;

const valuesOf = (row: ColorRow): ColorValues | null =>
  row.deletedAt ? null : colorValues.parse(row);

const sameValues = (left: ColorValues | null, right: ColorValues | null) =>
  left === right ||
  (left !== null &&
    right !== null &&
    colorValues.keyof().options.every((field) => left[field] === right[field]));

const colorSubject = (row: Pick<ColorRow, "id">) => `color:${row.id}`;

/** Who changed which color, from what to what: what undo restores. */
const recordColorChanges = (
  db: Database,
  actor: ActorContext,
  action: ColorChange["action"],
  changes: readonly { before: ColorValues | null; row: ColorRow }[],
) =>
  appendDecisions(
    db,
    actor,
    changes.map(({ before, row }) => ({
      channel: "assignment",
      kind: "set",
      subject: colorSubject(row),
      field: "color",
      value: {
        action,
        code: row.shortcode,
        brandId: row.brandId,
        before,
        after: valuesOf(row),
      } satisfies ColorChange,
    })),
  );

type Brand = { id: VendorId; shortcode: string; name: string } | null;

/**
 * Hold the brand against a delete or merge until this write commits, and
 * refuse one that is already gone.
 */
async function lockBrand(
  tx: Database,
  brandId: VendorId | null,
): Promise<Brand> {
  if (!brandId) return null;
  const [brand] = await repositoryQueries(tx)
    .select({
      id: vendor.id,
      shortcode: vendor.shortcode,
      name: vendor.name,
    })
    .from(vendor)
    .where(and(eq(vendor.id, brandId), isNull(vendor.deletedAt)))
    .for("key share");
  if (!brand)
    throw createAppError("VENDOR_NOT_FOUND", "This brand no longer exists.");
  return brand;
}

const liveColor = (brandId: VendorId | null, nameKey: string) =>
  and(
    brandId ? eq(color.brandId, brandId) : isNull(color.brandId),
    eq(color.nameKey, nameKey),
    isNull(color.deletedAt),
  );

/**
 * Create a brand's color or the shared word (null brand), or change the one
 * already there. `next` sees the locked entry and returns null to leave it, so
 * two writers of one name never make two entries or undo each other. A delete it
 * waited for has committed by then, so `next` can read that too.
 */
export async function writeColor(
  db: Database,
  target: { brandId: VendorId | null; name: string },
  next: (
    existing: ColorRow | null,
    tx: Database,
  ) => ColorValues | null | Promise<ColorValues | null>,
  actor: ActorContext,
): Promise<{ row: ColorRow; brand: Brand; written: boolean } | null> {
  const nameKey = colorNameKey(target.name);
  if (!nameKey)
    throw createAppError("CONSTRAINT_VIOLATION", "Name the color first.");
  return repositoryTransactionDatabase(db, async (tx) => {
    const brand = await lockBrand(tx, target.brandId);
    const q = repositoryQueries(tx);
    for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
      const [existing] = await q
        .select()
        .from(color)
        .where(liveColor(target.brandId, nameKey))
        .for("update");
      const values = await next(existing ?? null, tx);
      if (existing) {
        const before = valuesOf(existing);
        if (!values || sameValues(before, values))
          return { row: existing, brand, written: false };
        const [row] = await q
          .update(color)
          .set({ ...values, updatedAt: new Date() })
          .where(eq(color.id, existing.id))
          .returning();
        await recordColorChanges(tx, actor, "change", [{ before, row: row! }]);
        return { row: row!, brand, written: true };
      }
      if (!values) return null;
      // A clash is either a taken code or a concurrent first sight of this
      // name; the next pass tells them apart.
      const [row] = await q
        .insert(color)
        .values({
          ...values,
          brandId: target.brandId,
          nameKey,
          shortcode: generateCode("CLR"),
        })
        .onConflictDoNothing()
        .returning();
      if (row) {
        await recordColorChanges(tx, actor, "create", [{ before: null, row }]);
        return { row, brand, written: true };
      }
    }
    throw createAppError("DUPLICATE_RECORD", "Could not save this color.");
  });
}

/** Each color's recorded changes, newest first. */
const newestChange = [desc(decision.at), desc(decision.id)] as const;
const changesOf = (subject: SQL) =>
  and(
    eq(decision.subject, subject),
    eq(decision.channel, "assignment"),
    eq(decision.slot, "color"),
  );

/**
 * Whether somebody deleted this brand's color or the shared word, and nothing
 * happened to it since. Cubby does not bring such a name back by itself. An
 * undone fill or a duplicate a merge retired was never rejected.
 */
export async function colorWasRemoved(
  db: Database,
  brandId: VendorId | null,
  name: string,
): Promise<boolean> {
  const changes = await repositoryQueries(db)
    .select({
      brandId: color.brandId,
      deletedAt: color.deletedAt,
      action: sql<string>`${decision.value}->>'action'`,
    })
    .from(color)
    .innerJoin(decision, changesOf(sql`${"color:"} || ${color.id}::text`))
    .where(
      and(
        eq(color.nameKey, colorNameKey(name)),
        brandId
          ? or(eq(color.brandId, brandId), isNull(color.brandId))
          : isNull(color.brandId),
      ),
    )
    .orderBy(...newestChange);
  if (changes.some((row) => row.brandId === brandId && !row.deletedAt))
    return false;
  return [brandId, null].some(
    (owner) =>
      changes.find((row) => row.brandId === owner)?.action === "delete",
  );
}

/** Create or correct one color by brand and name. Weaker sources never win. */
export async function setColor(
  db: Database,
  input: SetColorInput,
  actor: ActorContext,
): Promise<ColorRecord & { changed: boolean }> {
  const values: ColorValues = {
    name: input.name,
    family: input.family,
    hex: input.hex?.toUpperCase() ?? null,
    source: sourceFrom(actor, input.source),
  };
  const saved = await writeColor(
    db,
    {
      brandId: input.brandId
        ? await resolveOrThrow(db, "vendor", input.brandId)
        : null,
      name: input.name,
    },
    (existing) =>
      existing && SOURCE_RANK[existing.source] > SOURCE_RANK[values.source]
        ? null
        : values,
    actor,
  );
  return {
    ...toColorRecord(saved!.row, saved!.brand),
    changed: saved!.written,
  };
}

async function lockColor(
  tx: Database,
  code: string,
): Promise<ColorRow | undefined> {
  const [row] = await repositoryQueries(tx)
    .select()
    .from(color)
    .where(eq(color.shortcode, code))
    .for("update");
  return row;
}

function assertMayReplace(row: ColorRow, actor: ActorContext) {
  if (row.source === "member" && !row.deletedAt && !isPerson(actor))
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A person set this color, so only a person can remove or undo it.",
    );
}

export async function deleteColor(
  db: Database,
  id: string,
  actor: ActorContext,
): Promise<{ id: string; deleted: boolean }> {
  return repositoryTransactionDatabase(db, async (tx) => {
    const existing = await lockColor(tx, id);
    if (!existing || existing.deletedAt) return { id, deleted: false };
    assertMayReplace(existing, actor);
    const now = new Date();
    const [row] = await repositoryQueries(tx)
      .update(color)
      .set({ deletedAt: now, updatedAt: now })
      .where(eq(color.id, existing.id))
      .returning();
    await recordColorChanges(tx, actor, "delete", [
      { before: valuesOf(existing), row: row! },
    ]);
    return { id, deleted: true };
  });
}

/**
 * Put a color back as it was before its last recorded change: a created one is
 * removed, a changed or deleted one gets its earlier values. Its brand stays
 * where a later merge moved it. `only: "fill"` accepts nothing but an entry
 * Cubby created and nobody has changed.
 */
export async function undoColorChange(
  db: Database,
  id: string,
  actor: ActorContext,
  { only, savedAt }: { only?: "fill"; savedAt?: string } = {},
): Promise<ColorRecord | null> {
  return repositoryTransactionDatabase(db, async (tx) => {
    const q = repositoryQueries(tx);
    const existing = await lockColor(tx, id);
    if (!existing)
      throw createAppError(
        "REFERENCED_RECORD_MISSING",
        `Color ${id} was not found.`,
      );
    assertMayReplace(existing, actor);
    const [latest] = await q
      .select({ value: decision.value, actorKind: decision.actorKind })
      .from(decision)
      .where(changesOf(sql`${colorSubject(existing)}`))
      .orderBy(...newestChange)
      .limit(1);
    if (latest?.actorKind === "member" && !isPerson(actor))
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "A person made this change, so only a person can undo it.",
      );
    const change = colorChange.safeParse(latest?.value).data;
    if (
      only === "fill" &&
      (change?.action !== "create" || change.after?.source !== "ai")
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This color is not as Cubby first filled it in.",
      );
    if (!change || change.action === "undo")
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This color has no change left to undo.",
      );
    const held = valuesOf(existing);
    if (
      !sameValues(held, change.after) ||
      // Apple keeps times as fractions of a second, so allow a rounded one.
      (savedAt &&
        Math.abs(existing.updatedAt.getTime() - Date.parse(savedAt)) > 1)
    )
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This color changed since. Edit it directly.",
      );
    const brand = change.before ? await lockBrand(tx, existing.brandId) : null;
    if (change.before) {
      const [taken] = await q
        .select({ code: color.shortcode })
        .from(color)
        .where(
          and(
            liveColor(existing.brandId, existing.nameKey),
            ne(color.id, existing.id),
          ),
        );
      if (taken)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          `${taken.code} uses this name now. Edit it directly.`,
        );
    }
    const now = new Date();
    const [row] = await q
      .update(color)
      .set({
        ...change.before,
        updatedAt: now,
        deletedAt: change.before ? null : now,
      })
      .where(eq(color.id, existing.id))
      .returning();
    await recordColorChanges(tx, actor, "undo", [{ before: held, row: row! }]);
    return change.before ? toColorRecord(row!, brand) : null;
  });
}

/** Merge brands: each name keeps its better-sourced shade, then the keeper's. */
export async function foldBrandColors(
  tx: DrizzleTransaction,
  {
    keepId,
    losers,
    actor,
  }: { keepId: VendorId; losers: readonly VendorId[]; actor: ActorContext },
): Promise<void> {
  const rows = await tx
    .select()
    .from(color)
    .where(
      and(inArray(color.brandId, [keepId, ...losers]), isNull(color.deletedAt)),
    )
    .orderBy(color.id)
    .for("update");
  const best = new Map<string, ColorRow>();
  for (const row of rows) {
    const held = best.get(row.nameKey);
    // Rows come in id order, so a full tie keeps the lowest id.
    const gain = held
      ? SOURCE_RANK[row.source] - SOURCE_RANK[held.source] ||
        Number(row.brandId === keepId) - Number(held.brandId === keepId) ||
        row.updatedAt.getTime() - held.updatedAt.getTime()
      : 1;
    if (gain > 0) best.set(row.nameKey, row);
  }
  const kept = new Set([...best.values()].map(({ id }) => id));
  const dropped = new Map(
    rows.filter(({ id }) => !kept.has(id)).map((row) => [row.id, row]),
  );
  const now = new Date();
  // Retire duplicates first so the moves never meet a live twin. They follow
  // to the keeper too, which is where an undo would bring them back.
  if (dropped.size) {
    const retired = await tx
      .update(color)
      .set({ brandId: keepId, deletedAt: now, updatedAt: now })
      .where(inArray(color.id, [...dropped.keys()]))
      .returning();
    await recordColorChanges(
      databaseForTransaction(tx),
      actor,
      "merge",
      retired.map((row) => ({ before: valuesOf(dropped.get(row.id)!), row })),
    );
  }
  await tx
    .update(color)
    .set({ brandId: keepId })
    .where(and(inArray(color.brandId, [...losers]), isNull(color.deletedAt)));
}
