/**
 * Set-based page writer for `backfillStructuredIdentity`: one page of Products
 * is planned against batch-loaded guards (live columns, field assignments in
 * force, identity peers, live Brands) and written with one `UPDATE ... FROM
 * jsonb_to_recordset`, one batched `AuditLog` insert and one batched
 * `Decision` insert. It applies the same rules as the per-Product
 * `updateProduct` path it replaces, which stays the fallback for a page the
 * set write cannot take (a unique violation, or a field edit that would
 * record a veto).
 */
import type { ActorContext } from "@cubby/schemas/context";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { undecidedFieldValue } from "@cubby/schemas/field-suggestion-policy";
import {
  type VendorId,
  vendorId as vendorIdSchema,
} from "@cubby/schemas/identifiers";
import { productAttributes } from "@cubby/schemas/product-rating-profiles";
import { brandNameKey } from "@cubby/schemas/vendor";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { productVariantSql } from "~/domains/product/server/repo/identity-peer";
import {
  compareNormalizedSize,
  normalizeExactColor,
  normalizeProvenModel,
  normalizeSizeValue,
  type OrderLineStructuredFields,
  type OrderLineStructuredIdentity,
  type SellerVendorRef,
} from "~/domains/product/server/repo/proven-identity";
import { vendorNamedSql } from "~/domains/vendor/server/repo/vendor-name-match";
import { fieldsPlanOf } from "~/server/ai/fields/repo/plan";
import { afterResponse } from "~/server/cf-env";
import type { Database, DrizzleTransaction } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { runAfterCommit, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { acquireMoneyScope } from "~/server/db/money-lock";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { vendor } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import {
  computeChanges,
  logAuditEntries,
} from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
import { createLogger } from "~/server/observability/log";
import { enqueueBackgroundJob } from "~/server/worker/background-jobs";

const log = createLogger("structured-backfill");
/** Product fields the backfill may fill from retained order lines. */
const BACKFILL_FIELDS = ["brandId", "model", "color", "size"] as const;
export const BACKFILL_HELD_FIELDS = [...BACKFILL_FIELDS, "sizeSystem"] as const;
type BackfillField = (typeof BACKFILL_FIELDS)[number];

export type AgreedStructuredIdentity = {
  brandId: VendorId | null;
  model: string | null;
  color: string | null;
  size: string | null;
  sizeSystem: string | null;
};

/**
 * The structured identity every linked order line agrees on. A field is kept
 * only when the lines that state it name one value (compared by canonical
 * key); lines silent on a field never veto it, two different values do.
 */
export function agreedStructuredIdentity(
  identities: readonly Pick<
    OrderLineStructuredIdentity,
    "brandId" | "model" | "color" | "size" | "sizeSystem"
  >[],
): AgreedStructuredIdentity {
  const agree = <T>(
    values: readonly (T | null | undefined)[],
    key: (value: T) => string | null,
  ): T | null => {
    let chosen: T | null = null;
    let chosenKey: string | null = null;
    for (const value of values) {
      if (value === null || value === undefined) continue;
      const valueKey = key(value);
      if (valueKey === null) continue;
      if (chosenKey === null) {
        chosen = value;
        chosenKey = valueKey;
      } else if (chosenKey !== valueKey) return null;
    }
    return chosen;
  };
  let chosenSize: { size: string; system: string | null } | null = null;
  for (const identity of identities) {
    const rawSize = identity.size?.trim();
    if (!rawSize) continue;
    if (!normalizeSizeValue(rawSize, identity.sizeSystem).size) continue;
    const rawSystem = identity.sizeSystem?.trim() || null;
    if (!chosenSize) {
      chosenSize = { size: rawSize, system: rawSystem };
      continue;
    }
    if (
      compareNormalizedSize(
        { size: chosenSize.size, sizeSystem: chosenSize.system },
        { size: rawSize, sizeSystem: rawSystem },
      ) !== "same"
    ) {
      chosenSize = null;
      break;
    }
    if (!chosenSize.system && rawSystem)
      chosenSize = { size: rawSize, system: rawSystem };
  }
  return {
    brandId: agree(
      identities.map((identity) => identity.brandId),
      (value) => value,
    ),
    model: agree(
      identities.map((identity) => identity.model?.trim()),
      normalizeProvenModel,
    ),
    color: agree(
      identities.map((identity) => identity.color?.trim()),
      normalizeExactColor,
    ),
    size: chosenSize?.size ?? null,
    sizeSystem: chosenSize?.system ?? null,
  };
}

export type BackfillPlan = {
  patch: Partial<{
    brandId: VendorId;
    model: string;
    color: string;
    size: string;
    sizeSystem: string;
  }>;
  /** Fields a person holds (cleared or chose), never refilled. */
  held: BackfillField[];
};

/**
 * Fill only the Product's empty fields, skipping any a person holds. The size
 * system rides with a filled size when the Product has none.
 */
export function planStructuredBackfill(
  current: {
    brandId: string | null;
    model: string | null;
    color: string | null;
    size: string | null;
    sizeSystem: string | null;
  },
  agreed: AgreedStructuredIdentity,
  heldFields: ReadonlySet<string>,
): BackfillPlan {
  const plan: BackfillPlan = { patch: {}, held: [] };
  const fillable = (field: BackfillField) => {
    if (current[field] !== null || agreed[field] === null) return false;
    if (!heldFields.has(field)) return true;
    plan.held.push(field);
    return false;
  };
  if (fillable("brandId") && agreed.brandId)
    plan.patch.brandId = agreed.brandId;
  if (fillable("model") && agreed.model) plan.patch.model = agreed.model;
  if (fillable("color") && agreed.color) plan.patch.color = agreed.color;
  if (fillable("size") && agreed.size) {
    plan.patch.size = agreed.size;
    if (
      current.sizeSystem === null &&
      agreed.sizeSystem &&
      !heldFields.has("sizeSystem")
    )
      plan.patch.sizeSystem = agreed.sizeSystem;
  }
  return plan;
}

/** Product rows a page of backfill reads and writes. */
export const backfillProductRow = z.object({
  id: z.uuid(),
  shortcode: z.string(),
  name: z.string(),
  brandId: z.string().nullable(),
  model: z.string().nullable(),
  color: z.string().nullable(),
  size: z.string().nullable(),
  sizeSystem: z.string().nullable(),
  attributes: productAttributes,
});
export type BackfillProductRow = z.infer<typeof backfillProductRow>;

// ---------------------------------------------------------------------------
// Order-line Brand resolution (batched)
// ---------------------------------------------------------------------------

/**
 * The Brand an order line names, as `extractOrderLineStructuredIdentity`
 * resolves it: an explicit brand binds the seller when it is one of the
 * seller's names, else the one live Vendor it names (`explicitMatch`); with no
 * explicit brand the seller binds only when the title names it.
 */
export function lineBrandId(
  fields: Pick<
    OrderLineStructuredFields,
    "explicitBrand" | "sellerNamedInTitle"
  >,
  seller: SellerVendorRef | null,
  explicitMatch: (explicitBrand: string) => VendorId | null,
): VendorId | null {
  if (fields.explicitBrand) {
    if (explicitBrandIsSeller(fields.explicitBrand, seller))
      return seller?.id ?? null;
    return explicitMatch(fields.explicitBrand);
  }
  return fields.sellerNamedInTitle && seller ? seller.id : null;
}

/** Whether an explicit brand is one of the seller's own names (no lookup). */
export function explicitBrandIsSeller(
  explicitBrand: string,
  seller: SellerVendorRef | null,
): boolean {
  if (!seller) return false;
  const key = brandNameKey(explicitBrand);
  return [seller.name, ...(seller.aliases ?? [])].some(
    (name) => brandNameKey(name) === key,
  );
}

/**
 * The one live Vendor each explicit brand names (by name or alias), in one
 * statement; a name matching none or several Vendors maps to null.
 */
export async function resolveExplicitBrands(
  db: Database,
  names: readonly string[],
): Promise<Map<string, VendorId | null>> {
  const distinct = [...new Set(names)];
  const resolved = new Map<string, VendorId | null>(
    distinct.map((name) => [name, null]),
  );
  if (!distinct.length) return resolved;
  const arms = distinct.map(
    (name, index) =>
      sql`(SELECT ${index}::int AS idx, ${vendor.id}::text AS id FROM ${vendor}
        WHERE ${notDeleted(vendor)} AND ${vendorNamedSql(name)} LIMIT 2)`,
  );
  const rows = z
    .array(z.object({ idx: z.coerce.number().int(), id: vendorIdSchema }))
    .parse(
      (
        await repositoryQueries(db).execute<Record<string, unknown>>(
          sql.join(arms, sql` UNION ALL `),
        )
      ).rows,
    );
  const matches = new Map<number, VendorId[]>();
  for (const row of rows)
    matches.set(row.idx, [...(matches.get(row.idx) ?? []), row.id]);
  distinct.forEach((name, index) => {
    const found = matches.get(index) ?? [];
    resolved.set(name, found.length === 1 ? found[0]! : null);
  });
  return resolved;
}

// ---------------------------------------------------------------------------
// Page guards and planning
// ---------------------------------------------------------------------------

export type BackfillGuards = {
  /** Live Products by id, read right before planning (locked in a write). */
  current: ReadonlyMap<string, BackfillProductRow>;
  /** Fields a person holds per Product (`assignmentsInForce`). */
  held: ReadonlyMap<string, ReadonlySet<string>>;
  /** Products whose plan would make them the same as another live Product. */
  identityPeers: ReadonlySet<string>;
  /** Brands (Vendors) still live. */
  liveBrands: ReadonlySet<string>;
};

type PlannedBackfill = {
  before: BackfillProductRow;
  patch: BackfillPlan["patch"];
};

export type PageSelection = {
  planned: PlannedBackfill[];
  scanned: number;
  skippedCollisions: number;
  skippedMemberCleared: number;
  /** The last row scanned: the keyset cursor. */
  last: BackfillProductRow | null;
  /** The page stopped at `limit` updates before scanning every row. */
  reachedLimit: boolean;
};

const EMPTY_AGREED: AgreedStructuredIdentity = {
  brandId: null,
  model: null,
  color: null,
  size: null,
  sizeSystem: null,
};
const NO_HELD: ReadonlySet<string> = new Set();
const EMPTY_GUARDS: BackfillGuards = {
  current: new Map(),
  held: new Map(),
  identityPeers: new Set(),
  liveBrands: new Set(),
};

const hasPatch = (patch: BackfillPlan["patch"]) =>
  Object.keys(patch).length > 0;

/**
 * What `Product_name_brandId_key` would compare once this patch lands, or null
 * when the patch changes none of it or leaves the Product unbranded.
 */
export function plannedIdentity(
  current: BackfillProductRow,
  patch: BackfillPlan["patch"],
) {
  const brandId = patch.brandId ?? current.brandId;
  if (!brandId || !(patch.brandId || patch.size)) return null;
  return {
    name: current.name,
    brandId: vendorIdSchema.parse(brandId),
    size: patch.size ?? current.size,
    attributes: current.attributes,
  };
}

/** Leave out the filled field that would make a Product the same as another. */
export function dropCollision(patch: BackfillPlan["patch"]) {
  if (patch.brandId) {
    delete patch.brandId;
    return;
  }
  delete patch.size;
  delete patch.sizeSystem;
}

/** Rows whose empty fields an agreed identity could fill, before any guard. */
export function backfillCandidates(
  rows: readonly BackfillProductRow[],
  agreed: ReadonlyMap<string, AgreedStructuredIdentity>,
): BackfillProductRow[] {
  return rows.filter((row) =>
    hasPatch(
      planStructuredBackfill(row, agreed.get(row.id) ?? EMPTY_AGREED, NO_HELD)
        .patch,
    ),
  );
}

/**
 * Plan one page in keyset order exactly as the per-Product loop does: a held
 * field is never filled, a Brand or size that would make it the same as another
 * live Product (in the database or earlier in this page) is dropped as a collision,
 * a Product whose Brand is gone is skipped, and the page stops once `limit`
 * Products are planned.
 */
export function selectPageBackfills(
  rows: readonly BackfillProductRow[],
  agreed: ReadonlyMap<string, AgreedStructuredIdentity>,
  guards: BackfillGuards,
  limit: number,
): PageSelection {
  const selection: PageSelection = {
    planned: [],
    scanned: 0,
    skippedCollisions: 0,
    skippedMemberCleared: 0,
    last: null,
    reachedLimit: false,
  };
  const claimed = new Set<string>();
  for (const row of rows) {
    if (selection.planned.length >= limit) break;
    selection.scanned += 1;
    selection.last = row;
    const identity = agreed.get(row.id) ?? EMPTY_AGREED;
    if (!hasPatch(planStructuredBackfill(row, identity, NO_HELD).patch))
      continue;
    const current = guards.current.get(row.id);
    if (!current) continue;
    const plan = planStructuredBackfill(
      current,
      identity,
      guards.held.get(row.id) ?? NO_HELD,
    );
    selection.skippedMemberCleared += plan.held.length;
    const patch = { ...plan.patch };
    const claimOf = () => {
      const planned = plannedIdentity(current, patch);
      return (
        planned &&
        JSON.stringify([
          planned.name,
          planned.brandId,
          planned.size ?? "",
          Object.entries(planned.attributes).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        ])
      );
    };
    const claim = claimOf();
    if (claim && (guards.identityPeers.has(row.id) || claimed.has(claim))) {
      dropCollision(patch);
      selection.skippedCollisions += 1;
    }
    if (!hasPatch(patch)) continue;
    if (patch.brandId && !guards.liveBrands.has(patch.brandId)) continue;
    const kept = claimOf();
    if (kept) claimed.add(kept);
    selection.planned.push({ before: current, patch });
  }
  // Reaching the limit stops the scan even on a page's last row, so the
  // caller reports the backlog after the cursor.
  selection.reachedLimit = selection.planned.length >= limit;
  return selection;
}

/**
 * Batch-load a page's guards: live rows, held fields, identity peers and live
 * Brands. In a write (`lock`), Brands are share-locked before the Product rows
 * are locked, the order `updateProduct` and a Vendor merge both take.
 */
export async function loadBackfillGuards(
  db: RepositoryQueryInput,
  candidates: readonly BackfillProductRow[],
  agreed: ReadonlyMap<string, AgreedStructuredIdentity>,
  options: { lock: boolean },
): Promise<BackfillGuards> {
  if (!candidates.length) return EMPTY_GUARDS;
  const q = repositoryQueries(db);
  const ids = candidates.map((row) => row.id);
  const brandIds = [
    ...new Set(
      candidates.flatMap((row) => {
        const brand = agreed.get(row.id)?.brandId;
        return brand ? [brand] : [];
      }),
    ),
  ];
  const lockShare = options.lock ? sql`ORDER BY v.id FOR SHARE` : sql``;
  const liveBrands = new Set(
    brandIds.length
      ? z
          .array(z.object({ id: z.string() }))
          .parse(
            (
              await q.execute<Record<string, unknown>>(sql`
                SELECT v.id::text AS id FROM "Vendor" v
                WHERE v.id = ANY(${uuidArrayParam(brandIds)}) AND ${notDeleted("v")}
                ${lockShare}`)
            ).rows,
          )
          .map((row) => row.id)
      : [],
  );
  const lockUpdate = options.lock ? sql`ORDER BY p.id FOR UPDATE` : sql``;
  const current = new Map(
    z
      .array(backfillProductRow)
      .parse(
        (
          await q.execute<Record<string, unknown>>(sql`
            SELECT p.id::text AS id, p.shortcode, p.name, p."brandId"::text AS "brandId",
              p.model, p.color, p.size, p."sizeSystem", p.attributes
            FROM "Product" p
            WHERE p.id = ANY(${uuidArrayParam(ids)}) AND ${notDeleted("p")}
            ${lockUpdate}`)
        ).rows,
      )
      .map((row) => [row.id, row]),
  );
  const held = new Map<string, Set<string>>();
  for (const row of z
    .array(
      z.object({ productId: z.string(), slot: z.string(), kind: z.string() }),
    )
    .parse(
      (
        await q.execute<Record<string, unknown>>(sql`
          SELECT DISTINCT ON (d.subject, d.slot)
            substr(d.subject, ${"product:".length + 1}) AS "productId", d.slot, d.kind
          FROM "Decision" d
          WHERE d.channel = ${"assignment"}
            AND d.subject = ANY(${textArrayParam(ids.map((id) => `product:${id}`))})
            AND d.slot = ANY(${textArrayParam(BACKFILL_HELD_FIELDS)})
          ORDER BY d.subject, d.slot, d.at DESC, d.id DESC`)
      ).rows,
    )) {
    if (row.kind === "release") continue;
    held.set(
      row.productId,
      (held.get(row.productId) ?? new Set()).add(row.slot),
    );
  }
  const probes = candidates.flatMap((row) => {
    const live = current.get(row.id);
    if (!live) return [];
    const { patch } = planStructuredBackfill(
      live,
      agreed.get(row.id) ?? EMPTY_AGREED,
      held.get(row.id) ?? NO_HELD,
    );
    const planned = plannedIdentity(live, patch);
    return planned ? [{ id: live.id, ...planned }] : [];
  });
  const identityPeers = new Set(
    probes.length
      ? z
          .array(z.object({ id: z.string() }))
          .parse(
            (
              await q.execute<Record<string, unknown>>(sql`
                SELECT probe.id::text AS id
                FROM jsonb_to_recordset(${JSON.stringify(probes)}::jsonb)
                  AS probe(id uuid, name text, "brandId" uuid, size text, attributes jsonb)
                WHERE EXISTS (
                  SELECT 1 FROM "Product" peer
                  WHERE peer.name = probe.name AND peer."brandId" = probe."brandId"
                    AND ${productVariantSql(sql`peer.size`, sql`peer.attributes`)}
                      = ${productVariantSql(sql`probe.size`, sql`probe.attributes`)}
                    AND peer.id <> probe.id AND ${notDeleted("peer")})`)
            ).rows,
          )
          .map((row) => row.id)
      : [],
  );
  return { current, held, identityPeers, liveBrands };
}

// ---------------------------------------------------------------------------
// Set-based write
// ---------------------------------------------------------------------------

/** A page the set write refuses; the caller replays it per Product. */
export class SetBackfillUnsupported extends Error {}

type ProductFieldsPlan = NonNullable<ReturnType<typeof fieldsPlanOf>>;

const actorKindOf = (
  actor: ActorContext,
): typeof decision.$inferInsert.actorKind =>
  actor.channel === "system" ? "system" : actor.agentId ? "agent" : "member";

/**
 * The `Decision` rows and `field_fill` targets `settleFieldEdits` records for
 * one filled Product: an assignment per filled `fields` column, and a fill
 * when a basis column changed. Backfill fills only empty columns.
 */
export function fieldSettlement(
  plan: ProductFieldsPlan | null | undefined,
  actor: ActorContext,
  productId: string,
  before: Record<string, unknown>,
  patch: Record<string, unknown>,
): { decisions: (typeof decision.$inferInsert)[]; fill: boolean } {
  if (!plan) return { decisions: [], fill: false };
  const changed = Object.keys(patch);
  const decisions = plan.fields.flatMap((field) => {
    if (!Object.hasOwn(patch, field.key)) return [];
    const to = patch[field.key];
    const from = before[field.key] ?? null;
    if (
      actor.channel !== "system" &&
      field.apply === "auto" &&
      !undecidedFieldValue("product", field.key, from) &&
      String(from) !== String(to)
    )
      throw new SetBackfillUnsupported(
        `Backfill of held ${field.key} needs a veto`,
      );
    const none = undecidedFieldValue("product", field.key, to);
    return [
      {
        channel: "assignment" as const,
        kind: none ? ("none" as const) : ("set" as const),
        subject: `product:${productId}`,
        slot: field.key,
        field: field.key,
        value: none ? null : (to as string),
        actorKind: actorKindOf(actor),
        actorId: actor.userId,
      },
    ];
  });
  const fill = plan.fields.some((field) =>
    field.basis.some((column) => changed.includes(column)),
  );
  return { decisions, fill };
}

const AUDIT_FIELDS: readonly string[] = entityFieldModels.product.audit;

/**
 * Write one planned page in the caller's money-locked transaction: fill only
 * still-empty columns (a column a concurrent writer filled keeps its value),
 * then one audit insert, one Decision insert, and post-commit field fills.
 * Returns the Products actually written.
 */
async function writePlannedBackfills(
  tx: DrizzleTransaction,
  actor: ActorContext,
  planned: readonly PlannedBackfill[],
): Promise<string[]> {
  if (!planned.length) return [];
  const q = repositoryQueries(tx);
  const fieldsPlan = fieldsPlanOf("product");
  const settlements = planned.map((entry) =>
    fieldSettlement(
      fieldsPlan,
      actor,
      entry.before.id,
      entry.before,
      entry.patch,
    ),
  );
  const values = planned.map(({ before, patch }) => ({
    id: before.id,
    brandId: patch.brandId ?? null,
    model: patch.model ?? null,
    color: patch.color ?? null,
    size: patch.size ?? null,
    sizeSystem: patch.sizeSystem ?? null,
  }));
  const written = z.array(backfillProductRow).parse(
    (
      await q.execute<Record<string, unknown>>(sql`
          UPDATE "Product" p SET
            "brandId" = coalesce(p."brandId", v."brandId"),
            model = coalesce(p.model, v.model),
            color = coalesce(p.color, v.color),
            size = coalesce(p.size, v.size),
            "sizeSystem" = coalesce(p."sizeSystem", v."sizeSystem"),
            "updatedAt" = now()
          FROM jsonb_to_recordset(${JSON.stringify(values)}::jsonb)
            AS v(id uuid, "brandId" uuid, model text, color text, size text, "sizeSystem" text)
          WHERE p.id = v.id AND ${notDeleted("p")}
          RETURNING p.id::text AS id, p.shortcode, p.name, p."brandId"::text AS "brandId",
            p.model, p.color, p.size, p."sizeSystem", p.attributes`)
    ).rows,
  );
  const after = new Map(written.map((row) => [row.id, row]));
  const audits = planned.flatMap(({ before }) => {
    const row = after.get(before.id);
    const changes = row
      ? computeChanges<Record<string, unknown>>(before, row, [...AUDIT_FIELDS])
      : undefined;
    return changes
      ? [
          {
            entityKind: "product" as const,
            entityId: before.id,
            action: "update" as const,
            changes,
          },
        ]
      : [];
  });
  await logAuditEntries(tx, actor, audits);
  const changedIds = new Set(audits.map((entry) => entry.entityId));
  const decisions = planned.flatMap((entry, index) =>
    changedIds.has(entry.before.id) ? settlements[index]!.decisions : [],
  );
  if (decisions.length) await q.insert(decision).values(decisions);
  const fills = planned.flatMap((entry, index) =>
    changedIds.has(entry.before.id) && settlements[index]!.fill
      ? [entry.before.id]
      : [],
  );
  if (fills.length) await enqueueFieldFillsAfterCommit(tx, fills);
  if (changedIds.size)
    await recordChange(tx, { kind: "source", categories: ["product"] });
  return [...changedIds];
}

/** `settleFieldEdits`' best-effort `field_fill` wake, once per page. */
export async function enqueueFieldFillsAfterCommit(
  tx: DrizzleTransaction,
  productIds: readonly string[],
) {
  const send = async () => {
    const ids = new Set(productIds);
    let queued = 0;
    for (const recordId of ids) {
      const sent = await enqueueBackgroundJob({
        version: 4,
        kind: "field_fill",
        entity: "product",
        recordId,
      });
      if (sent) queued += 1;
    }
    if (queued >= 10)
      log.info("field_fill_batch_enqueued", {
        producer: "structured_backfill",
        queued,
        sources: { product: ids.size },
        targets: { product: queued },
      });
  };
  const publish = () =>
    afterResponse(() =>
      send().catch(() => {
        // SILENT: Best-effort async field-fill enqueue; daily upkeep backstops missed fills.
      }),
    );
  await runAfterCommit(tx, publish);
}

/**
 * Plan and write one page in one money-locked transaction: guards are read
 * under the row locks, so a concurrent member edit or clear is never
 * overwritten.
 */
export async function applyBackfillPage(
  db: Database,
  actor: ActorContext,
  rows: readonly BackfillProductRow[],
  agreed: ReadonlyMap<string, AgreedStructuredIdentity>,
  limit: number,
): Promise<PageSelection & { written: string[] }> {
  const candidates = backfillCandidates(rows, agreed);
  // A page nothing could fill needs no transaction (and no money lock).
  if (!candidates.length)
    return {
      ...selectPageBackfills(rows, agreed, EMPTY_GUARDS, limit),
      written: [],
    };
  const scopes = candidates.flatMap((row) => {
    const brandId = row.brandId === null ? agreed.get(row.id)?.brandId : null;
    return brandId
      ? [`product:${row.id}`, `vendor:${brandId}`]
      : [`product:${row.id}`];
  });
  return withTransaction(db, async (tx) => {
    // Take shared cubby:money plus sorted product/brand scopes, matching `updateProduct`.
    await acquireMoneyScope(tx, scopes);
    const guards = await loadBackfillGuards(tx, candidates, agreed, {
      lock: true,
    });
    const selection = selectPageBackfills(rows, agreed, guards, limit);
    const written = await writePlannedBackfills(tx, actor, selection.planned);
    return { ...selection, written };
  });
}
