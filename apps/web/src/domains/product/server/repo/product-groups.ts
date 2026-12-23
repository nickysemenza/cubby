/**
 * Product groups: the same maker's same item in other sizes, counts, colors
 * or flavors (ADR 0022).
 *
 * `ProductCatalogEntry` is the projection. Corrections are `Decision` rows on
 * the Product's `group` field and outlive every entry: an assignment names the
 * Product it belongs with (or none), a veto one it must not join. Every write
 * here holds one lock and re-reads what it decides from.
 */
import type { ActorContext } from "@cubby/schemas/context";
import {
  productId,
  productShortcode,
  runEntityId,
  vendorId,
  type ProductId,
  type RunId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import {
  productGroupFacts,
  type ProductGroupCorrection,
  type ProductGroupFacts,
  type ProductGroupUndoSkip,
} from "@cubby/schemas/product-group";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  appendDecisions,
  type DirectDecision,
} from "~/server/ai/fields/repo/append-decisions";
import { recordScopeKey } from "~/server/ai/fields/repo/provenance-keys";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  repositoryAfterCommit,
  repositoryQueries,
  repositoryTransactionDatabase,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import { canonicalJson } from "~/server/lib/canonical-json";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import { verifiedFacts } from "./product-group-facts";
import {
  heldWith,
  newGroupKey,
  settleGroups,
  vetoBetween,
  type GroupCorrections,
} from "./product-group-plan";

const log = createLogger("product-groups");

/** The Decision field and audit key a Product's group is recorded under. */
const GROUP_ENTITY = "product";
const GROUP_FIELD = "group";
const AUDIT_KEY = "productGroup";
const UNDO_AUDIT_KEY = "undoProductGroup";

/** An entry with this hash is placed again by the next job or daily pass. */
const STALE = "";

/** A Product with no entry is new enough for the daily pass to place it. */
const NEW_PRODUCT_WINDOW = sql`interval '7 days'`;

/** What a placement was decided from. */
const inputsHashSql = sql`md5(jsonb_build_array(p.name, p."brandId", p."categoryId", p.size, p.color)::text)`;

const inputRow = z.object({
  id: productId,
  shortcode: productShortcode,
  name: z.string(),
  brandId: vendorId.nullable(),
  brand: z.string().nullable(),
  category: z.string().nullable(),
  size: z.string().nullable(),
  color: z.string().nullable(),
  inputsHash: z.string(),
  entry: z
    .object({
      groupKey: productId.nullable(),
      facts: productGroupFacts,
      factsHash: z.string(),
      answerHash: z.string().nullable(),
      runId: runEntityId.nullable(),
    })
    .nullable(),
});
export type GroupInput = z.infer<typeof inputRow>;

async function loadInputs(
  db: RepositoryQueryInput,
  where: SQL,
): Promise<GroupInput[]> {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT p.id, p.shortcode, p.name, p."brandId", brand.name AS brand,
      category.name AS category, p.size, p.color, ${inputsHashSql} AS "inputsHash",
      CASE WHEN entry."productId" IS NULL THEN NULL ELSE jsonb_build_object(
        'groupKey', entry."groupKey", 'facts', entry.facts,
        'factsHash', entry."factsHash", 'answerHash', entry."answerHash",
        'runId', entry."runId") END AS entry
    FROM "Product" p
    LEFT JOIN "ProductCatalogEntry" entry ON entry."productId" = p.id
    LEFT JOIN "Vendor" brand ON brand.id = p."brandId"
    LEFT JOIN "ProductCategory" category ON category.id = p."categoryId"
    WHERE ${notDeleted("p")} AND ${where}
    ORDER BY p.id`);
  return z.array(inputRow).parse(rows);
}

export const loadGroupInput = async (
  db: RepositoryQueryInput,
  id: ProductId,
): Promise<GroupInput | null> =>
  (await loadInputs(db, sql`p.id = ${id}::uuid`))[0] ?? null;

export const loadBrandInputs = (
  db: RepositoryQueryInput,
  brandIds: readonly VendorId[],
) => loadInputs(db, sql`p."brandId" = ANY(${uuidArrayParam([...brandIds])})`);

/** Every Product a backfill may group, plus any that must leave a group. */
export const loadAllGroupInputs = (db: RepositoryQueryInput) =>
  loadInputs(
    db,
    sql`(p."brandId" IS NOT NULL OR entry."groupKey" IS NOT NULL)`,
  );

/** Each grouped Product's key. */
export const currentKeys = (rows: readonly GroupInput[]) =>
  new Map(
    rows.flatMap((row) =>
      row.brandId && row.entry?.groupKey
        ? [[row.id, row.entry.groupKey] as const]
        : [],
    ),
  );

const correctionRow = z.object({
  subject: productId,
  own: z.boolean(),
  channel: z.enum(["assignment", "veto"]),
  kind: z.enum(["set", "none", "release", "veto"]),
  other: productId.nullable(),
});

/**
 * Corrections in force. A merged Product's corrections follow it to the
 * keeper, whose own win. One naming a removed Product, or Products whose
 * brands no longer match, is kept but has no effect.
 */
export async function loadGroupCorrections(
  db: RepositoryQueryInput,
): Promise<GroupCorrections> {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    WITH RECURSIVE stated AS (
      SELECT state."subjectKey"::uuid AS subject, state.channel, state.kind,
        (CASE WHEN jsonb_typeof(state.value) = 'string'
          THEN state.value #>> '{}' END)::uuid AS other, state.at
      FROM "DecisionCurrentState" state
      WHERE state."subjectType" = ${GROUP_ENTITY} AND state.field = ${GROUP_FIELD}
        AND state.channel IN (${"assignment"}, ${"veto"})
    ), followed AS (
      SELECT id AS origin, id AS current
      FROM (SELECT subject AS id FROM stated UNION
        SELECT other FROM stated WHERE other IS NOT NULL) named
      UNION
      SELECT followed.origin, merged."mergedIntoId"
      FROM followed JOIN "Entity" merged ON merged.id = followed.current
      WHERE merged."mergedIntoId" IS NOT NULL
    ), survivor AS (
      SELECT followed.origin, p.id, p."brandId"
      FROM followed JOIN "Product" p ON p.id = followed.current
      WHERE ${notDeleted("p")}
    )
    SELECT subject.id AS subject, subject.id = stated.subject AS own,
      stated.channel, stated.kind, other.id AS other
    FROM stated
    JOIN survivor subject ON subject.origin = stated.subject
    LEFT JOIN survivor other ON other.origin = stated.other
      AND other."brandId" = subject."brandId" AND other.id <> subject.id
    ORDER BY own DESC, stated.at DESC`);
  const none = new Set<ProductId>();
  const assigned = new Map<ProductId, ProductId>();
  const vetoed = new Map<ProductId, Set<ProductId>>();
  const settled = new Set<string>();
  for (const row of z.array(correctionRow).parse(rows)) {
    const slot =
      row.channel === "veto" ? `${row.subject}:${row.other}` : row.subject;
    if (settled.has(slot)) continue;
    settled.add(slot);
    if (row.channel === "assignment") {
      if (row.kind === "none") none.add(row.subject);
      else if (row.kind === "set" && row.other)
        assigned.set(row.subject, row.other);
    } else if (row.kind === "veto" && row.other)
      vetoed.set(
        row.subject,
        (vetoed.get(row.subject) ?? new Set()).add(row.other),
      );
  }
  return { none, assigned, vetoed };
}

/** Serialize every group write; each holds it for one short transaction. */
export const withProductGroups = <T>(
  db: Database,
  write: (tx: Database) => Promise<T>,
): Promise<T> =>
  repositoryTransactionDatabase(db, async (tx) => {
    await repositoryQueries(tx).execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended('product-groups', 0))`,
    );
    return write(tx);
  });

type Entry = NonNullable<GroupInput["entry"]>;
export type GroupPlacement = {
  row: GroupInput;
  groupKey: ProductId | null;
  facts: ProductGroupFacts;
  answerHash: string | null;
};

const snapshot = ({ groupKey, facts, answerHash, runId }: Entry) => ({
  groupKey,
  facts,
  answerHash,
  runId,
});

/** A placement someone could see: another group, or other facts. */
export const placementChanges = ({ row, groupKey, facts }: GroupPlacement) =>
  (row.entry?.groupKey ?? null) !== groupKey ||
  canonicalJson(row.entry?.facts ?? {}) !== canonicalJson(facts);

async function upsertEntries(
  tx: Database,
  entries: readonly (Entry & { productId: ProductId })[],
) {
  if (!entries.length) return;
  await repositoryQueries(tx).execute(sql`
    INSERT INTO "ProductCatalogEntry"
      ("productId", "groupKey", facts, "factsHash", "answerHash", "runId")
    SELECT "productId", "groupKey", facts, "factsHash", "answerHash", "runId"
    FROM jsonb_to_recordset(${JSON.stringify(entries)}::jsonb) AS entry(
      "productId" uuid, "groupKey" uuid, facts jsonb, "factsHash" text,
      "answerHash" text, "runId" uuid)
    ORDER BY "productId"
    ON CONFLICT ("productId") DO UPDATE SET
      "groupKey" = excluded."groupKey", facts = excluded.facts,
      "factsHash" = excluded."factsHash", "answerHash" = excluded."answerHash",
      "runId" = excluded."runId", "updatedAt" = now()`);
}

/**
 * Write placements decided from rows read under the lock, with one audit row
 * per Product whose group or facts changed. A placement that only confirms the
 * entry records what it was confirmed from and keeps the entry's Run.
 */
export async function writePlacements(
  tx: Database,
  actor: ActorContext,
  runId: RunId | null,
  placements: readonly GroupPlacement[],
): Promise<number> {
  const next = placements.map((placement) => {
    const { row, groupKey, facts, answerHash } = placement;
    const changed = placementChanges(placement);
    return {
      row,
      changed,
      entry: {
        groupKey,
        facts,
        factsHash: row.inputsHash,
        answerHash,
        runId: changed || !row.entry ? runId : row.entry.runId,
      },
    };
  });
  await upsertEntries(
    tx,
    next.map(({ row, entry }) => ({ productId: row.id, ...entry })),
  );
  const changed = next.filter((placement) => placement.changed);
  await logAuditEntries(
    tx,
    runId ? { ...actor, runId } : actor,
    changed.map(({ row, entry }) => ({
      entityKind: "product",
      entityId: row.id,
      action: "update",
      changes: {
        [AUDIT_KEY]: {
          from: row.entry ? snapshot(row.entry) : null,
          to: snapshot(entry),
        },
      },
    })),
  );
  return changed.length;
}

/** Best-effort: the daily pass places whatever a lost wake leaves stale. */
async function wakePlacement(db: RepositoryQueryInput, id: ProductId) {
  await repositoryAfterCommit(db, async () => {
    try {
      await enqueueBackgroundJob({
        version: BACKGROUND_JOB_MESSAGE_VERSION,
        kind: "product_group",
        productId: id,
      });
    } catch (error) {
      log.error("placement_wake_failed", { error: getErrorMessage(error) });
    }
  });
}

/** Mark a Product to be placed again, creating the entry that says so. */
async function markStale(db: RepositoryQueryInput, id: ProductId) {
  await repositoryQueries(db).execute(sql`
    INSERT INTO "ProductCatalogEntry" ("productId", "factsHash")
    VALUES (${id}::uuid, ${STALE})
    ON CONFLICT ("productId") DO UPDATE SET
      "factsHash" = excluded."factsHash", "updatedAt" = now()`);
}

/** Merge edge handler: the absorbed rows go, the keeper is placed again. */
export async function discardMergedCatalogEntries(
  db: RepositoryQueryInput,
  keepId: ProductId,
  loserIds: readonly ProductId[],
) {
  await repositoryQueries(db).execute(sql`
    DELETE FROM "ProductCatalogEntry"
    WHERE "productId" = ANY(${uuidArrayParam([...loserIds])})`);
  await markStale(db, keepId);
  await wakePlacement(db, keepId);
}

/** Products whose entry is behind their columns, and new ones with none. */
export async function productsAwaitingPlacement(
  db: Database,
  afterId: ProductId | null,
  limit: number,
): Promise<ProductId[]> {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT p.id FROM "Product" p
    LEFT JOIN "ProductCatalogEntry" entry ON entry."productId" = p.id
    WHERE ${notDeleted("p")}
      AND ${afterId ? sql`p.id > ${afterId}::uuid` : sql`true`}
      AND CASE WHEN entry."productId" IS NULL
        THEN p."brandId" IS NOT NULL AND p."createdAt" > now() - ${NEW_PRODUCT_WINDOW}
        ELSE entry."factsHash" <> ${inputsHashSql} END
    ORDER BY p.id LIMIT ${limit}`);
  return z
    .array(z.object({ id: productId }))
    .parse(rows)
    .map((row) => row.id);
}

/** Two live Products Cubby or a person put in one group are never duplicates. */
export async function sharesProductGroup(
  db: Database,
  a: ProductId,
  b: ProductId,
): Promise<boolean> {
  const [first, second] = await loadInputs(
    db,
    sql`p.id = ANY(${uuidArrayParam([a, b])})`,
  );
  return Boolean(
    first?.brandId &&
    first.brandId === second?.brandId &&
    first.entry?.groupKey &&
    first.entry.groupKey === second.entry?.groupKey,
  );
}

const refuse = (message: string): never => {
  throw createAppError("CONSTRAINT_VIOLATION", message);
};

/**
 * Record one correction and make the groups agree with it at once. It releases
 * the corrections it contradicts directly; one that contradicts a third
 * Product's correction is refused, naming what to clear.
 */
export async function correctProductGroup(
  db: Database,
  actor: ActorContext,
  id: ProductId,
  correction:
    | Exclude<ProductGroupCorrection, { productId: unknown }>
    | { kind: "with" | "not_with"; productId: ProductId },
): Promise<void> {
  await withProductGroups(db, async (tx) => {
    const row = await loadGroupInput(tx, id);
    if (!row) throw createAppError("PRODUCT_NOT_FOUND", "Product not found");
    const before = await loadGroupCorrections(tx);
    const decide = (
      subject: ProductId,
      channel: DirectDecision["channel"],
      kind: DirectDecision["kind"],
      value: ProductId | null,
    ): DirectDecision => ({
      channel,
      kind,
      subject: recordScopeKey(GROUP_ENTITY, subject),
      field: GROUP_FIELD,
      value,
    });
    const release = (subject: ProductId) =>
      decide(subject, "assignment", "release", null);

    if (correction.kind === "clear") {
      await appendDecisions(tx, actor, [
        release(id),
        ...[...(before.vetoed.get(id) ?? [])].map((other) =>
          decide(id, "veto", "release", other),
        ),
      ]);
      await markStale(tx, id);
      await wakePlacement(tx, id);
      return;
    }
    if (!row.brandId)
      return refuse(
        `${row.shortcode} has no brand, and only a brand's Products are grouped. Set its brand first.`,
      );
    const rows = new Map(
      (await loadBrandInputs(tx, [row.brandId])).map((peer) => [peer.id, peer]),
    );
    const other =
      correction.kind === "none" ? null : rows.get(correction.productId);
    if (correction.kind !== "none") {
      if (!other || other.id === id)
        return refuse(
          "A group holds different Products of one brand. Check both Products' brands first.",
        );
    }

    const decisions: DirectDecision[] = [];
    if (correction.kind === "none") {
      decisions.push(decide(id, "assignment", "none", null));
      for (const [subject, target] of before.assigned)
        if (target === id) decisions.push(release(subject));
    } else if (other && correction.kind === "with") {
      decisions.push(decide(id, "assignment", "set", other.id));
      if (before.none.has(other.id) || before.assigned.get(other.id) === id)
        decisions.push(release(other.id));
      for (const [subject, target] of [
        [id, other.id],
        [other.id, id],
      ] as const)
        if (before.vetoed.get(subject)?.has(target))
          decisions.push(decide(subject, "veto", "release", target));
    } else if (other) {
      decisions.push(decide(id, "veto", "veto", other.id));
      if (before.assigned.get(id) === other.id) decisions.push(release(id));
      if (before.assigned.get(other.id) === id)
        decisions.push(release(other.id));
    }
    await appendDecisions(tx, actor, decisions);

    const after = await loadGroupCorrections(tx);
    const held = heldWith(after, id);
    const codes = (ids: Iterable<ProductId>) =>
      [...ids].flatMap((held) => rows.get(held)?.shortcode ?? []).join(", ");
    for (const a of held)
      for (const b of held)
        if (a < b && vetoBetween(after, a, b))
          return refuse(
            `${codes([a, b])} are kept apart, but corrections hold ${codes(held)} together. Clear the one that is wrong first.`,
          );

    // Settle this Product with everyone in its old group and its new one.
    const current = currentKeys([...rows.values()]);
    const touched = new Set(
      [id, ...held].flatMap((member) => current.get(member) ?? []),
    );
    const groups = [...touched].map((key) =>
      [...current].flatMap(([member, held]) => (held === key ? [member] : [])),
    );
    const grouped = new Set(groups.flat());
    const loose = [...held].filter((member) => !grouped.has(member));
    // Only a veto may cost this Product its place; joining costs the others.
    const settled = settleGroups(
      [...groups, ...loose.map((member) => [member])],
      after,
      correction.kind === "with" ? id : undefined,
    );
    const used = new Set(current.values());
    const claimed = new Set<ProductId>();
    const keys = new Map<ProductId, ProductId>();
    for (const group of settled) {
      const held = group
        .flatMap((member) => current.get(member) ?? [])
        .find((key) => !claimed.has(key));
      const anchored =
        other && group.includes(other.id) ? current.get(other.id) : undefined;
      const key =
        anchored && !claimed.has(anchored)
          ? anchored
          : (held ?? newGroupKey(group, used));
      used.add(key);
      claimed.add(key);
      for (const member of group) keys.set(member, key);
    }
    const placements = [...new Set([id, ...held, ...grouped])].flatMap(
      (member): GroupPlacement[] => {
        const peer = rows.get(member);
        if (!peer) return [];
        const groupKey = keys.get(member) ?? null;
        if (member !== id && (current.get(member) ?? null) === groupKey)
          return [];
        return [
          {
            row: peer,
            groupKey,
            facts: keptFacts(peer),
            answerHash: null,
          },
        ];
      },
    );
    await writePlacements(tx, actor, null, placements);
  });
}

/** Own columns, plus earlier facts the Product still states. */
export const keptFacts = (row: GroupInput): ProductGroupFacts =>
  verifiedFacts(
    row,
    Object.fromEntries(
      Object.entries(row.entry?.facts ?? {}).map(([key, fact]) => [
        key,
        fact.value,
      ]),
    ),
  );

const auditSnapshot = z.object({
  groupKey: productId.nullable(),
  facts: productGroupFacts,
  answerHash: z.string().nullable(),
  runId: runEntityId.nullable(),
});
const auditRow = z.object({
  productId,
  name: z.string(),
  shortcode: productShortcode,
  from: auditSnapshot.nullable(),
  to: auditSnapshot,
});

type UndoneProduct = Pick<GroupInput, "shortcode" | "name">;

/**
 * Reverse one backfill Run. A Product returns to its earlier group and facts
 * only while its entry is still exactly what the Run wrote and the result
 * respects every correction. The entry's input hash stays, so the undone
 * placement is not repeated until the Product itself changes.
 */
export async function undoProductGroupRun(
  db: Database,
  actor: ActorContext,
  runId: RunId,
  dryRun: boolean,
): Promise<{
  restored: UndoneProduct[];
  skipped: (UndoneProduct & { reason: ProductGroupUndoSkip })[];
}> {
  return withProductGroups(db, async (tx) => {
    const { rows } = await repositoryQueries(tx).execute<
      Record<string, unknown>
    >(sql`
      SELECT p.id AS "productId", p.name, p.shortcode,
        audit.changes->${AUDIT_KEY}->'from' AS "from",
        audit.changes->${AUDIT_KEY}->'to' AS "to"
      FROM "AuditLog" audit JOIN "Product" p ON p.id = audit."entityId"
      WHERE audit."runId" = ${runId}::uuid AND audit."entityKind" = ${GROUP_ENTITY}
        AND audit.changes->${AUDIT_KEY}->'to'->>'runId' = ${runId}
      ORDER BY p.id`);
    const written = z.array(auditRow).parse(rows);
    if (!written.length) return { restored: [], skipped: [] };

    const corrections = await loadGroupCorrections(tx);
    const live = new Map(
      (await loadAllGroupInputs(tx)).map((row) => [row.id, row]),
    );
    // A Product that lost its brand and its group is in neither list above.
    for (const { productId } of written)
      if (!live.has(productId)) {
        const row = await loadGroupInput(tx, productId);
        if (row) live.set(productId, row);
      }
    const skipped: (UndoneProduct & { reason: ProductGroupUndoSkip })[] = [];
    const restorable = new Map<ProductId, z.infer<typeof auditRow>>();
    for (const change of written) {
      const row = live.get(change.productId);
      const skip = (reason: ProductGroupUndoSkip) =>
        skipped.push({
          shortcode: change.shortcode,
          name: change.name,
          reason,
        });
      if (!row) skip("product_removed");
      else if (
        !row.entry ||
        canonicalJson(snapshot(row.entry)) !== canonicalJson(change.to)
      )
        skip("changed_since");
      else if (
        corrections.none.has(row.id) ||
        heldWith(corrections, row.id).size > 1
      )
        skip("held_by_correction");
      else restorable.set(row.id, change);
    }
    // Restoring one Product can bring it back beside one it is kept apart
    // from; leaving it out can do the same to another, so settle until stable.
    for (let settled = false; !settled;) {
      settled = true;
      const keys = currentKeys([...live.values()]);
      for (const [id, change] of restorable)
        if (change.from?.groupKey) keys.set(id, change.from.groupKey);
        else keys.delete(id);
      for (const [id, change] of restorable) {
        const key = keys.get(id);
        const conflict =
          key &&
          [...keys].some(
            ([other, held]) =>
              held === key &&
              other !== id &&
              vetoBetween(corrections, id, other),
          );
        if (!conflict) continue;
        restorable.delete(id);
        skipped.push({
          shortcode: change.shortcode,
          name: change.name,
          reason: "held_by_correction",
        });
        settled = false;
        break;
      }
    }
    const restored = [...restorable].flatMap(([id, change]) => {
      const row = live.get(id);
      return row?.entry ? [{ row, entry: row.entry, change }] : [];
    });
    if (!dryRun && restored.length) {
      await upsertEntries(
        tx,
        restored.map(({ row, entry, change }) => ({
          productId: row.id,
          groupKey: change.from?.groupKey ?? null,
          facts: change.from?.facts ?? {},
          factsHash: entry.factsHash,
          answerHash: change.from?.answerHash ?? null,
          runId: change.from?.runId ?? null,
        })),
      );
      await logAuditEntries(
        tx,
        actor,
        restored.map(({ row, change }) => ({
          entityKind: "product",
          entityId: row.id,
          action: "update",
          changes: { [UNDO_AUDIT_KEY]: { from: change.to, to: change.from } },
        })),
      );
    }
    return {
      restored: restored.map(({ row }) => ({
        shortcode: row.shortcode,
        name: row.name,
      })),
      skipped,
    };
  });
}
