import { randomUUID } from "node:crypto";

import type { ActorContext } from "@cubby/schemas/context";
import { runShortcode } from "@cubby/schemas/identifiers";
import type {
  ProductShortcode,
  RunId,
  RunShortcode,
  UserId,
} from "@cubby/schemas/identifiers";
import {
  and,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  inArray,
  isNull,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";

import { quietHoursEnd } from "~/lib/household-date";
import {
  publicManualIdentity,
  publicManualJob,
  samePublicManualIdentity,
  type PublicManualIdentity,
  type PublicManualReport,
} from "~/lib/public-manual-pickup";
import type { Database } from "~/server/db";
import { advisoryXactLock } from "~/server/db/advisory-lock";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  publicManualPickup as pickup,
  publicManualPickupGrant as grant,
} from "~/server/db/research-pickup-schema";
import {
  entityAttachment,
  image,
  ledgerParty,
  product,
  run,
  vendor,
} from "~/server/db/schema";
import { recordChange } from "~/server/generic/changes/repo/change";

import { ensureRun } from "./ensure-run";

export type PublicManualRunner = { fingerprint: string; catalogBase: URL };
type Pickup = typeof pickup.$inferSelect;

const leaseMs = 120_000;
const maxAttempts = 2;

async function activeMember(db: Database, userId: UserId) {
  const [party] = await getDb(db)
    .select({ id: ledgerParty.id })
    .from(ledgerParty)
    .where(
      and(
        eq(ledgerParty.userId, userId),
        eq(ledgerParty.kind, "member"),
        notDeleted(ledgerParty),
      ),
    )
    .limit(1)
    .for("share");
  return party !== undefined;
}

function liveProductPdf(
  database: ReturnType<typeof getDb>,
  productId: Pickup["productId"] | typeof product.id,
) {
  return database
    .select({ id: image.id })
    .from(entityAttachment)
    .innerJoin(image, eq(image.id, entityAttachment.imageId))
    .where(
      and(
        eq(entityAttachment.entityId, productId),
        eq(entityAttachment.entityKind, "product"),
        eq(image.contentType, "application/pdf"),
        eq(image.status, "UPLOADED"),
        notDeleted(entityAttachment),
        notDeleted(image),
      ),
    );
}

async function manualGap(
  db: Database,
  key: { id: Pickup["productId"] } | { shortcode: ProductShortcode },
  lock = true,
) {
  // Lock the owner before reading the gap. A concurrent Product edit can then
  // either precede the recheck or follow the committed candidate publication.
  const targetQuery = getDb(db)
    .select({
      id: product.id,
      model: product.model,
      brandId: product.brandId,
      revision: sql<string>`${product.updatedAt}::text`,
    })
    .from(product)
    .where(
      and(
        "id" in key
          ? eq(product.id, key.id)
          : eq(product.shortcode, key.shortcode),
        notDeleted(product),
      ),
    );
  const [target] = lock ? await targetQuery.for("update") : await targetQuery;
  if (!target?.model || !target.brandId) return null;

  const brandQuery = getDb(db)
    .select({ name: vendor.name })
    .from(vendor)
    .where(and(eq(vendor.id, target.brandId), notDeleted(vendor)));
  const [brand] = lock ? await brandQuery.for("share") : await brandQuery;
  const identity = publicManualIdentity.safeParse({
    brand: brand?.name,
    model: target.model,
  });
  if (!identity.success) return null;

  const [existing] = await liveProductPdf(getDb(db), target.id).limit(1);
  return existing
    ? null
    : { ...identity.data, id: target.id, revision: target.revision };
}

async function finishPickup(
  db: Database,
  condition: SQL,
  now: Date,
  evidenceUrl: string | null = null,
) {
  const database = getDb(db);
  const finished = await database
    .update(pickup)
    .set({
      status: evidenceUrl ? "candidate" : "manual",
      claim: null,
      expiresAt: null,
      evidenceUrl,
    })
    .where(and(condition, eq(pickup.status, "pending")))
    .returning({ runId: pickup.runId });
  if (!finished.length) return;
  await database
    .update(run)
    .set({ status: "completed", endedAt: now })
    .where(
      and(
        inArray(
          run.id,
          finished.map(({ runId }) => runId),
        ),
        eq(run.status, "running"),
        isNull(run.retiredAt),
        isNull(run.dispatchEventId),
        notDeleted(run),
        exists(
          database
            .select({ runId: pickup.runId })
            .from(pickup)
            .where(
              and(eq(pickup.runId, run.id), eq(pickup.userId, run.actorUserId)),
            ),
        ),
      ),
    );
  await recordChange(db, { kind: "source", categories: ["run"] });
}

async function retireSupersededGrants(
  db: Database,
  fingerprint: string,
  now: Date,
) {
  // Called under the pickup lock with the authenticated current configuration.
  const retired = await getDb(db)
    .delete(grant)
    .where(ne(grant.runner, fingerprint))
    .returning({ userId: grant.userId });
  if (!retired.length) return;
  await finishPickup(
    db,
    inArray(
      pickup.userId,
      retired.map(({ userId }) => userId),
    ),
    now,
  );
}

async function liveGap(db: Database, row: Pickup) {
  const target = await manualGap(db, { id: row.productId });
  if (
    !target ||
    target.revision !== row.productUpdatedAt ||
    target.brand !== row.brand ||
    target.model !== row.model
  )
    return false;
  const [liveRun] = await getDb(db)
    .select({ id: run.id })
    .from(run)
    .where(
      and(
        eq(run.id, row.runId),
        eq(run.actorUserId, row.userId),
        eq(run.status, "running"),
        isNull(run.retiredAt),
        isNull(run.dispatchEventId),
        notDeleted(run),
      ),
    )
    .for("update");
  return liveRun !== undefined;
}

export async function previewPublicManualTarget(
  db: Database,
  shortcode: ProductShortcode,
) {
  const target = await manualGap(db, { shortcode }, false);
  return target ? { brand: target.brand, model: target.model } : null;
}

async function readCases(db: Database, userId: UserId, runId?: RunId) {
  const database = getDb(db);
  const cases = await database
    .select({
      run: run.shortcode,
      product: product.shortcode,
      productName: product.name,
      brand: pickup.brand,
      model: pickup.model,
      status: pickup.status,
      evidenceUrl: pickup.evidenceUrl,
      hasPdf: sql<boolean>`${exists(liveProductPdf(database, product.id))}`,
      matchingRevision: sql<boolean>`${pickup.productUpdatedAt} = ${product.updatedAt}`,
      currentBrand: vendor.name,
      currentModel: product.model,
    })
    .from(pickup)
    .innerJoin(run, eq(run.id, pickup.runId))
    .innerJoin(product, eq(product.id, pickup.productId))
    .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
    .where(
      and(
        eq(pickup.userId, userId),
        runId ? eq(pickup.runId, runId) : undefined,
        notDeleted(product),
        notDeleted(run),
      ),
    )
    .orderBy(desc(pickup.createdAt))
    .limit(runId ? 1 : 25);
  return cases.map(
    ({ matchingRevision, currentBrand, currentModel, ...row }) => ({
      ...row,
      historical:
        row.status === "candidate" &&
        (!matchingRevision ||
          row.brand !== currentBrand?.trim() ||
          row.model !== currentModel?.trim()),
    }),
  );
}

export async function readPublicManualCase(
  db: Database,
  userId: UserId,
  runId: RunId,
) {
  if (!(await activeMember(db, userId))) return undefined;
  return (await readCases(db, userId, runId))[0];
}

export function readPublicManualPickup(
  db: Database,
  userId: UserId,
  runner: PublicManualRunner | null,
) {
  const database = getDb(db);
  return Promise.all([
    database
      .select({ runner: grant.runner })
      .from(grant)
      .where(eq(grant.userId, userId)),
    readCases(db, userId),
  ]).then(([[setting], cases]) => ({
    available: runner !== null,
    hasSavedGrant: setting !== undefined,
    enabled: runner !== null && setting?.runner === runner.fingerprint,
    cases,
  }));
}

export function setPublicManualPickup(
  db: Database,
  userId: UserId,
  runner: PublicManualRunner | null,
  enabled: boolean,
) {
  const fingerprint = enabled ? runner?.fingerprint : undefined;
  if (enabled && !fingerprint) return Promise.resolve(false);
  return withTransactionDatabase(db, async (tx) => {
    const database = getDb(tx);
    await advisoryXactLock(database, "public-manual-pickup", publicManualJob);
    if (!(await activeMember(tx, userId))) return false;
    if (fingerprint) {
      const [previous] = await database
        .select()
        .from(grant)
        .where(eq(grant.userId, userId));
      if (previous?.runner === fingerprint) return true;
      await database
        .insert(grant)
        .values({ userId, runner: fingerprint })
        .onConflictDoUpdate({
          target: grant.userId,
          set: { runner: fingerprint },
        });
    } else {
      await database.delete(grant).where(eq(grant.userId, userId));
    }
    // Revoking or switching credential/catalog ends outstanding attempts.
    await finishPickup(tx, eq(pickup.userId, userId), new Date());
    return true;
  });
}

export function queuePublicManualPickup(
  db: Database,
  actor: ActorContext,
  runner: PublicManualRunner,
  shortcode: ProductShortcode,
  confirmed: PublicManualIdentity,
): Promise<RunShortcode | null> {
  if (
    actor.runId ||
    actor.generation ||
    (actor.channel !== "web" && actor.channel !== "mcp")
  )
    return Promise.resolve(null);
  return withTransactionDatabase(db, async (tx) => {
    const database = getDb(tx);
    await advisoryXactLock(database, "public-manual-pickup", publicManualJob);
    if (!(await activeMember(tx, actor.userId))) return null;
    const [setting] = await database
      .select()
      .from(grant)
      .where(eq(grant.userId, actor.userId));
    if (setting?.runner !== runner.fingerprint) return null;
    const target = await manualGap(tx, { shortcode });
    if (!target || !samePublicManualIdentity(target, confirmed)) return null;
    const [pending] = await database
      .select({
        pickup: getTableColumns(pickup),
        shortcode: run.shortcode,
        owner: run.actorUserId,
        status: run.status,
        deletedAt: run.deletedAt,
        retiredAt: run.retiredAt,
        dispatchEventId: run.dispatchEventId,
      })
      .from(pickup)
      .innerJoin(run, eq(run.id, pickup.runId))
      .where(and(eq(pickup.productId, target.id), eq(pickup.status, "pending")))
      .for("update", { of: run });
    if (pending) {
      const row = pending.pickup;
      if (
        pending.owner === row.userId &&
        pending.status === "running" &&
        !pending.deletedAt &&
        !pending.retiredAt &&
        !pending.dispatchEventId &&
        row.productUpdatedAt === target.revision &&
        row.brand === target.brand &&
        row.model === target.model
      ) {
        return row.userId === actor.userId
          ? runShortcode.parse(pending.shortcode)
          : null;
      }
      await finishPickup(tx, eq(pickup.runId, row.runId), new Date());
    }
    const [existing] = await database
      .select({
        userId: pickup.userId,
        shortcode: run.shortcode,
        deletedAt: run.deletedAt,
      })
      .from(pickup)
      .innerJoin(run, eq(run.id, pickup.runId))
      .where(
        and(
          eq(pickup.productId, target.id),
          eq(pickup.status, "candidate"),
          eq(pickup.productUpdatedAt, target.revision),
          eq(pickup.brand, target.brand),
          eq(pickup.model, target.model),
        ),
      )
      .orderBy(desc(pickup.createdAt))
      .limit(1);
    if (existing)
      return existing.userId === actor.userId && !existing.deletedAt
        ? runShortcode.parse(existing.shortcode)
        : null;
    const runId = await ensureRun(tx, actor, {
      purpose: "background",
      trigger: "manual",
      status: "running",
      notes: "Public product manual research",
    });
    await database.insert(pickup).values({
      runId,
      userId: actor.userId,
      productId: target.id,
      brand: target.brand,
      model: target.model,
      productUpdatedAt: target.revision,
    });
    const [created] = await database
      .select({ shortcode: run.shortcode })
      .from(run)
      .where(eq(run.id, runId));
    return runShortcode.parse(created?.shortcode);
  });
}

export function handBackPublicManualPickup(
  db: Database,
  userId: UserId,
  shortcode: RunShortcode,
) {
  return withTransactionDatabase(db, async (tx) => {
    const database = getDb(tx);
    await advisoryXactLock(database, "public-manual-pickup", publicManualJob);
    if (!(await activeMember(tx, userId))) return false;
    const [job] = await database
      .select({ id: pickup.runId })
      .from(pickup)
      .innerJoin(run, eq(run.id, pickup.runId))
      .where(
        and(
          eq(run.shortcode, shortcode),
          eq(pickup.userId, userId),
          eq(pickup.status, "pending"),
        ),
      );
    if (!job) return false;
    await finishPickup(tx, eq(pickup.runId, job.id), new Date());
    return true;
  });
}

export function claimPublicManualPickup(
  db: Database,
  runner: PublicManualRunner,
  clock = () => new Date(),
  identity?: PublicManualIdentity,
) {
  if (quietHoursEnd(clock())) return Promise.resolve(null);
  return withTransactionDatabase(db, async (tx) => {
    const database = getDb(tx);
    await advisoryXactLock(database, "public-manual-pickup", publicManualJob);
    // This job-type lock also covers permission changes when no grant row
    // exists. Product and Run rows have their own locks for domain edits.
    await retireSupersededGrants(tx, runner.fingerprint, clock());
    for (let checked = 0; checked < 8; checked++) {
      const now = clock();
      const [row] = await database
        .select(getTableColumns(pickup))
        .from(pickup)
        .innerJoin(grant, eq(grant.userId, pickup.userId))
        .where(
          and(
            eq(grant.runner, runner.fingerprint),
            eq(pickup.status, "pending"),
            identity &&
              sql`lower(${pickup.brand}) = ${identity.brand.toLowerCase()}`,
            identity &&
              sql`lower(${pickup.model}) = ${identity.model.toLowerCase()}`,
            or(isNull(pickup.expiresAt), lte(pickup.expiresAt, now)),
          ),
        )
        .orderBy(pickup.createdAt, pickup.runId)
        .limit(1);
      if (!row) return null;
      if (
        row.generation >= maxAttempts ||
        !(await activeMember(tx, row.userId)) ||
        !(await liveGap(tx, row))
      ) {
        await finishPickup(tx, eq(pickup.runId, row.runId), clock());
        continue;
      }
      const claimedAt = clock();
      if (quietHoursEnd(claimedAt)) return null;
      const claim = randomUUID();
      const generation = row.generation + 1;
      const expiresAt = new Date(claimedAt.getTime() + leaseMs);
      await database
        .update(pickup)
        .set({ claim, generation, expiresAt })
        .where(eq(pickup.runId, row.runId));
      return {
        job: publicManualJob,
        claim,
        generation,
        expiresAt: expiresAt.toISOString(),
        catalog: runner.catalogBase.href,
        brand: row.brand,
        model: row.model,
      };
    }
    return null;
  });
}

export function returnPublicManualPickup(
  db: Database,
  runner: PublicManualRunner,
  report: PublicManualReport,
  clock = () => new Date(),
) {
  return withTransactionDatabase(db, async (tx) => {
    const database = getDb(tx);
    await advisoryXactLock(database, "public-manual-pickup", publicManualJob);
    await retireSupersededGrants(tx, runner.fingerprint, clock());
    const [candidate] = await database
      .select({ userId: pickup.userId })
      .from(pickup)
      .where(eq(pickup.claim, report.claim));
    if (!candidate) return false;
    const [setting] = await database
      .select()
      .from(grant)
      .where(eq(grant.userId, candidate.userId));
    if (
      setting?.runner !== runner.fingerprint ||
      !(await activeMember(tx, candidate.userId))
    )
      return false;
    const [row] = await database
      .select()
      .from(pickup)
      .where(
        and(
          eq(pickup.userId, candidate.userId),
          eq(pickup.claim, report.claim),
          eq(pickup.generation, report.generation),
          eq(pickup.status, "pending"),
          gt(pickup.expiresAt, clock()),
        ),
      );
    if (
      !row ||
      (report.evidence && !samePublicManualIdentity(row, report.evidence))
    )
      return false;
    if (!(await liveGap(tx, row))) {
      await finishPickup(tx, eq(pickup.runId, row.runId), clock());
      return false;
    }
    const now = clock();
    if (!row.expiresAt || row.expiresAt <= now) return false;
    // A trusted runner supplies only a relative PDF path under the configured publisher.
    const evidence = report.evidence;
    const url = evidence
      ? new URL(
          "pdf" in evidence
            ? evidence.pdf
            : `manuals/${evidence.documentId}.pdf`,
          runner.catalogBase,
        ).href
      : null;
    await finishPickup(tx, eq(pickup.runId, row.runId), now, url);
    return true;
  });
}
