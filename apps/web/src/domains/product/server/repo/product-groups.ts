/**
 * Product groups: the same maker's same item in other sizes, counts, colors
 * or flavors (ADR 0022).
 *
 * `ProductCatalogEntry` is the projection. Corrections are `Decision` rows on
 * the Product's `group` field and outlive every entry: an assignment names the
 * Product it belongs with (or none), a veto one it must not join. Every write
 * here holds the exclusive money lock, as merges, deletes and imports do, and
 * re-reads what it decides from. A group is one key within one brand.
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
import { namesMakerSql, notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  repositoryAfterCommit,
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntries } from "~/server/generic/audit-log/repo/audit-log";
import { canonicalJson } from "~/server/lib/canonical-json";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
  enqueueBackgroundJobs,
} from "~/server/worker/background-jobs";

import { sharedMeasures, verifiedFacts } from "./product-group-facts";
import {
  correctionsInForce,
  heldWith,
  settleAround,
  vetoBetween,
  type GroupCorrections,
  type GroupPairCorrection,
} from "./product-group-plan";

const log = createLogger("product-groups");

/** The Decision field and audit key a Product's group is recorded under. */
const GROUP_ENTITY = "product";
const GROUP_FIELD = "group";
const AUDIT_KEY = "productGroup";
const UNDO_AUDIT_KEY = "undoProductGroup";

/** What a placement was decided from. */
export const inputsHashSql = sql`md5(jsonb_build_array(p.name, p."brandId", p."categoryId", p.size, p.color)::text)`;

const groupEntry = z.object({
  groupKey: z.uuid().nullable(),
  facts: productGroupFacts,
  factsHash: z.string(),
  answerHash: z.string().nullable(),
  runId: runEntityId.nullable(),
});
type Entry = z.infer<typeof groupEntry>;

const inputRow = z.object({
  id: productId,
  shortcode: productShortcode,
  name: z.string(),
  brandId: vendorId.nullable(),
  brand: z.string().nullable(),
  category: z.string().nullable(),
  size: z.string().nullable(),
  color: z.string().nullable(),
  model: z.string().nullable(),
  inputsHash: z.string(),
  entry: groupEntry.nullable(),
});
export type GroupInput = z.infer<typeof inputRow>;

/** Generic / Unbranded is a system Vendor that names no maker to group by. */
const namesMaker = namesMakerSql("brand");

/**
 * Products as grouping reads them: `brandId` is null without a maker, so every
 * rule about Products without a brand covers Generic / Unbranded ones too.
 */
async function loadInputs(
  db: RepositoryQueryInput,
  where: SQL,
): Promise<GroupInput[]> {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT p.id, p.shortcode, p.name, brand.id AS "brandId", brand.name AS brand,
      category.name AS category, p.size, p.color, p.model, ${inputsHashSql} AS "inputsHash",
      CASE WHEN entry."productId" IS NULL THEN NULL ELSE jsonb_build_object(
        'groupKey', entry."groupKey", 'facts', entry.facts,
        'factsHash', entry."factsHash", 'answerHash', entry."answerHash",
        'runId', entry."runId") END AS entry
    FROM "Product" p
    LEFT JOIN "ProductCatalogEntry" entry ON entry."productId" = p.id
    LEFT JOIN "Vendor" brand ON brand.id = p."brandId" AND ${namesMaker}
    LEFT JOIN "ProductCategory" category ON category.id = p."categoryId"
    WHERE ${notDeleted("p")} AND ${where}
    ORDER BY p.id`);
  return z.array(inputRow).parse(rows);
}

/** Products by id, for the ones no brand list covers. */
export const loadGroupInputs = (
  db: RepositoryQueryInput,
  ids: readonly ProductId[],
) => loadInputs(db, sql`p.id = ANY(${uuidArrayParam([...ids])})`);

export const loadGroupInput = async (
  db: RepositoryQueryInput,
  id: ProductId,
): Promise<GroupInput | null> => (await loadGroupInputs(db, [id]))[0] ?? null;

export const loadBrandInputs = (
  db: RepositoryQueryInput,
  brandIds: readonly VendorId[],
) => loadInputs(db, sql`p."brandId" = ANY(${uuidArrayParam([...brandIds])})`);

/** Every Product a backfill may group. */
export const loadAllGroupInputs = (db: RepositoryQueryInput) =>
  loadInputs(db, sql`brand.id IS NOT NULL`);

/** The one way to write groups; ask the model before it, never inside. */
export const groupWrite = <T>(
  db: Database,
  write: (tx: Database) => Promise<T>,
): Promise<T> => withMoneyLock(db, write);

/**
 * Whether Cubby may place Products by itself: only once a backfill has been
 * applied and not undone. Every other group write is a person's own.
 */
export async function automaticPlacementOpen(
  db: RepositoryQueryInput,
): Promise<boolean> {
  const { rows } = await repositoryQueries(db).execute<Record<string, unknown>>(
    sql`SELECT 1 FROM "ProductCatalogEntry" WHERE "runId" IS NOT NULL LIMIT 1`,
  );
  return rows.length > 0;
}

/** Each grouped Product's key, for the rows of one brand. */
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
  channel: z.enum(["assignment", "veto"]),
  kind: z.enum(["set", "none", "release", "veto"]),
  other: productId.nullable(),
});

/**
 * Every group correction as stated, and where each Product it names is now: a
 * merged record's `current` includes the Products it was merged into.
 */
const statedCorrections = sql`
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
    )`;

/**
 * Products this one, or one merged into it, was kept apart from, as stated:
 * a removed Product or one of another brand today is included.
 */
async function loadStatedVetoes(
  db: RepositoryQueryInput,
  id: ProductId,
): Promise<ProductId[]> {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    ${statedCorrections}
    SELECT DISTINCT stated.other FROM stated
    JOIN followed ON followed.origin = stated.subject
    WHERE followed.current = ${id}::uuid AND stated.channel = ${"veto"}
      AND stated.kind = ${"veto"} AND stated.other IS NOT NULL`);
  return z
    .array(z.object({ other: productId }))
    .parse(rows)
    .map((row) => row.other);
}

/**
 * Corrections in force. A merged Product's corrections follow it to the
 * keeper, and the newest of theirs wins. One naming a removed Product, or
 * Products whose brands no longer match, is kept but has no effect, as is one
 * a newer correction contradicts ({@link correctionsInForce}).
 */
export async function loadGroupCorrections(
  db: RepositoryQueryInput,
): Promise<GroupCorrections> {
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    ${statedCorrections}, survivor AS (
      SELECT followed.origin, p.id, p."brandId"
      FROM followed JOIN "Product" p ON p.id = followed.current
      WHERE ${notDeleted("p")}
    )
    SELECT subject.id AS subject, stated.channel, stated.kind, other.id AS other
    FROM stated
    JOIN survivor subject ON subject.origin = stated.subject
    LEFT JOIN survivor other ON other.origin = stated.other
      AND other."brandId" = subject."brandId"
    -- A merge can leave a correction naming one Product twice; it says nothing.
    WHERE other.id IS DISTINCT FROM subject.id
    ORDER BY stated.at DESC`);
  const none = new Set<ProductId>();
  const pairs: GroupPairCorrection[] = [];
  const settled = new Set<string>();
  for (const row of z.array(correctionRow).parse(rows)) {
    const { subject, other, channel, kind } = row;
    const slot = channel === "veto" ? `${subject}:${other}` : subject;
    if (settled.has(slot)) continue;
    settled.add(slot);
    if (kind === "none") none.add(subject);
    else if (kind !== "release" && other)
      pairs.push({ subject, other, apart: kind === "veto" });
  }
  return correctionsInForce(none, pairs);
}

export type GroupPlacement = {
  row: GroupInput;
  groupKey: string | null;
  facts: ProductGroupFacts;
  answerHash: string | null;
  /** Moved by another Product's placement; its own, if due, still is. */
  aside?: boolean;
};

/** Whether a Product and its entry still read as they did. */
export const unmoved = (before: GroupInput, now: GroupInput | undefined) =>
  now?.inputsHash === before.inputsHash &&
  now.model === before.model &&
  canonicalJson(now.entry) === canonicalJson(before.entry);

const EMPTY: Entry = {
  groupKey: null,
  facts: {},
  factsHash: "",
  answerHash: null,
  runId: null,
};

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
 * entry records what it was confirmed from. An entry names the last backfill
 * Run that changed it, whoever changes it later. The audit row also names the
 * group mates left behind, for undo; `current` is each Product's key before
 * this write.
 */
export async function writePlacements(
  tx: Database,
  actor: ActorContext,
  runId: RunId | null,
  placements: readonly GroupPlacement[],
  current: ReadonlyMap<ProductId, string>,
): Promise<number> {
  const mates = (id: ProductId) => {
    const key = current.get(id);
    return [...current].flatMap(([other, held]) =>
      key && held === key && other !== id ? [other] : [],
    );
  };
  const next = placements.map((placement) => {
    const { row, groupKey, facts, answerHash, aside } = placement;
    const changed = placementChanges(placement);
    return {
      row,
      changed,
      entry: {
        groupKey,
        facts,
        factsHash: aside && row.entry ? row.entry.factsHash : row.inputsHash,
        answerHash,
        runId: (changed && runId) || (row.entry?.runId ?? null),
      },
    };
  });
  await upsertEntries(
    tx,
    next.map(({ row, entry }) => ({ productId: row.id, ...entry })),
  );
  await wakeColorNames(
    tx,
    next.flatMap(({ row, entry: { facts } }) =>
      facts.color &&
      facts.color.from !== "color" &&
      facts.color.value !== row.entry?.facts.color?.value
        ? [row.id]
        : [],
    ),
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
          from: { ...(row.entry ?? EMPTY), with: mates(row.id) },
          to: entry,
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

/**
 * Tables show these Products a color their own column does not state: describe
 * any name nobody has yet. Best-effort, like every color fill.
 */
export async function wakeColorNames(
  db: RepositoryQueryInput,
  ids: readonly ProductId[],
) {
  if (!ids.length) return;
  await repositoryAfterCommit(db, async () => {
    try {
      await enqueueBackgroundJobs(
        ids.map((recordId) => ({
          version: BACKGROUND_JOB_MESSAGE_VERSION,
          kind: "field_fill",
          entity: "product",
          recordId,
          fields: ["color"],
        })),
      );
    } catch (error) {
      log.error("color_name_wake_failed", { error: getErrorMessage(error) });
    }
  });
}

/** Have a placed Product placed again; one never placed already will be. */
const markStale = (
  db: RepositoryQueryInput,
  id: ProductId,
  includeCatalog = false,
) =>
  repositoryQueries(db).execute(sql`
    UPDATE "ProductCatalogEntry"
    SET "factsHash" = '',
      ${includeCatalog ? sql`"cellsHash" = '',` : sql``}
      "updatedAt" = now()
    WHERE "productId" = ${id}::uuid`);

/** Merge edge handler: the absorbed rows go, the keeper is placed again. */
export async function discardMergedCatalogEntries(
  db: RepositoryQueryInput,
  keepId: ProductId,
  loserIds: readonly ProductId[],
) {
  await repositoryQueries(db).execute(sql`
    DELETE FROM "ProductCatalogEntry"
    WHERE "productId" = ANY(${uuidArrayParam([...loserIds])})`);
  await markStale(db, keepId, true);
  await wakePlacement(db, keepId);
}

/** Mark catalog placements stale for every listed Product and wake placement. */
export async function markProductsPlacementStaleAndWake(
  db: RepositoryQueryInput,
  productIds: readonly ProductId[],
) {
  if (productIds.length === 0) return;
  await repositoryQueries(db).execute(sql`
    UPDATE "ProductCatalogEntry"
    SET "factsHash" = '',
        "cellsHash" = '',
        "updatedAt" = now()
    WHERE "productId" = ANY(${uuidArrayParam([...productIds])})
  `);
  for (const id of productIds) {
    await wakePlacement(db, id);
  }
}

/** A member of the group sits in an earlier table of the same category, or in one at all. */
const splitFromGroupSql = sql`EXISTS (
  SELECT 1 FROM "Product" mate
  JOIN "ProductCatalogEntry" mate_entry ON mate_entry."productId" = mate.id
  JOIN "CatalogTable" theirs ON theirs.id = mate_entry."tableId"
    AND theirs."categoryId" = p."categoryId"
  LEFT JOIN "CatalogTable" own ON own.id = entry."tableId"
  WHERE ${notDeleted("mate")} AND mate."brandId" = brand.id
    AND mate."categoryId" = p."categoryId"
    AND mate_entry."groupKey" = entry."groupKey"
    AND (own.id IS NULL OR (theirs.position, theirs.id) < (own.position, own.id)))`;

/**
 * Products whose group or catalog entry is behind their columns, plus branded
 * ones never grouped and ones in a laid-out category never catalog-placed.
 */
export async function productsAwaitingPlacement(
  db: Database,
  afterId: ProductId | null,
  limit: number,
  options: { groups?: boolean; catalog?: boolean } = {
    groups: true,
    catalog: false,
  },
): Promise<ProductId[]> {
  const needsGroup = options.groups
    ? sql`(CASE WHEN entry."productId" IS NULL THEN brand.id IS NOT NULL
        ELSE (brand.id IS NOT NULL OR entry."groupKey" IS NOT NULL
          OR entry."factsHash" <> '' OR entry.facts <> '{}'::jsonb)
          AND entry."factsHash" <> ${inputsHashSql} END)`
    : sql`false`;
  const needsCatalog = options.catalog
    ? sql`(
        (p."categoryId" IS NOT NULL
          AND EXISTS (SELECT 1 FROM "CatalogTable" ct WHERE ct."categoryId" = p."categoryId")
          AND (entry."productId" IS NULL
            OR entry."cellsHash" <> ${inputsHashSql}))
        OR ${splitFromGroupSql}
        OR (entry."tableId" IS NOT NULL
          AND (p."categoryId" IS NULL
            OR NOT EXISTS (SELECT 1 FROM "CatalogTable" ct
              WHERE ct.id = entry."tableId" AND ct."categoryId" = p."categoryId"))))`
    : sql`false`;
  const { rows } = await repositoryQueries(db).execute<
    Record<string, unknown>
  >(sql`
    SELECT p.id FROM "Product" p
    LEFT JOIN "ProductCatalogEntry" entry ON entry."productId" = p.id
    LEFT JOIN "Vendor" brand ON brand.id = p."brandId" AND ${namesMaker}
    WHERE ${notDeleted("p")}
      AND ${afterId ? sql`p.id > ${afterId}::uuid` : sql`true`}
      AND (${needsGroup} OR ${needsCatalog})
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
  const [first, second] = await loadGroupInputs(db, [a, b]);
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
 * Record one correction and make the groups agree with it at once. As the
 * newest, it wins over any it contradicts; those stay recorded.
 */
export async function correctProductGroup(
  db: Database,
  actor: ActorContext,
  id: ProductId,
  correction:
    | Exclude<ProductGroupCorrection, { productId: unknown }>
    | { kind: "with" | "not_with"; productId: ProductId },
): Promise<void> {
  await groupWrite(db, async (tx) => {
    const row = await loadGroupInput(tx, id);
    if (!row) throw createAppError("PRODUCT_NOT_FOUND", "Product not found");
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
    if (correction.kind === "clear") {
      await appendDecisions(tx, actor, [
        decide(id, "assignment", "release", null),
        ...(await loadStatedVetoes(tx, id)).map((other) =>
          decide(id, "veto", "release", other),
        ),
      ]);
      await markStale(tx, id);
      await wakePlacement(tx, id);
      return;
    }
    if (!row.brandId)
      return refuse(
        `${row.shortcode} has no brand that names a maker (none, or Generic / Unbranded), and only one maker's Products are grouped. Set its brand first.`,
      );
    const rows = new Map(
      (await loadBrandInputs(tx, [row.brandId])).map((peer) => [peer.id, peer]),
    );
    const other =
      correction.kind === "none" ? null : rows.get(correction.productId);
    if (correction.kind !== "none" && (!other || other.id === id))
      return refuse(
        "A group holds different Products of one brand. Check both Products' brands first.",
      );

    const decisions: DirectDecision[] = [];
    if (correction.kind === "none") {
      decisions.push(decide(id, "assignment", "none", null));
    } else if (other && correction.kind === "with") {
      decisions.push(decide(id, "assignment", "set", other.id));
      if ((await loadGroupCorrections(tx)).none.has(other.id))
        decisions.push(decide(other.id, "assignment", "release", null));
    } else if (other) {
      decisions.push(decide(id, "veto", "veto", other.id));
    }
    await appendDecisions(tx, actor, decisions);

    const current = currentKeys([...rows.values()]);
    // Only a veto may cost this Product its place; joining costs the others.
    const keys = settleAround(
      id,
      await loadGroupCorrections(tx),
      current,
      correction.kind === "with" ? id : undefined,
    );
    await writePlacements(
      tx,
      actor,
      null,
      withSharedMeasures(settledPlacements(id, rows, keys), [...rows.values()]),
      current,
    );
  });
}

/** What {@link settleAround} changes, and always the Product itself. */
export const settledPlacements = (
  id: ProductId,
  rows: ReadonlyMap<ProductId, GroupInput>,
  keys: ReadonlyMap<ProductId, string | null>,
): GroupPlacement[] =>
  [...keys].flatMap(([member, groupKey]) => {
    const row = rows.get(member);
    if (!row) return [];
    if (member !== id && (row.entry?.groupKey ?? null) === groupKey) return [];
    return [
      {
        row,
        groupKey,
        facts: keptFacts(row),
        answerHash: null,
        aside: member !== id,
      },
    ];
  });

const restated = (row: GroupInput, facts: ProductGroupFacts) =>
  verifiedFacts(
    row,
    Object.fromEntries(
      Object.entries(facts).map(([key, fact]) => [key, fact.value]),
    ),
  );

/** Own columns, plus earlier facts the Product still states. */
export const keptFacts = (row: GroupInput): ProductGroupFacts =>
  restated(row, row.entry?.facts ?? {});

/**
 * The placements, with each resulting group's measures shared between its
 * members. A member already there that gains one is written aside, unless it
 * is stale: its facts may no longer hold, and its own placement is due.
 */
export function withSharedMeasures(
  placements: readonly GroupPlacement[],
  brandRows: readonly GroupInput[],
): GroupPlacement[] {
  const placed = new Set(placements.map(({ row }) => row.id));
  const touched = new Set(placements.map(({ groupKey }) => groupKey));
  const groups = new Map<string, GroupPlacement[]>();
  const add = (placement: GroupPlacement) => {
    const { groupKey } = placement;
    if (groupKey)
      groups.set(groupKey, [...(groups.get(groupKey) ?? []), placement]);
  };
  placements.forEach(add);
  for (const row of brandRows) {
    const groupKey = row.brandId && row.entry?.groupKey;
    if (!row.entry || !groupKey || placed.has(row.id) || !touched.has(groupKey))
      continue;
    if (row.entry.factsHash !== row.inputsHash) continue;
    const { facts, answerHash } = row.entry;
    add({ row, groupKey, facts, answerHash, aside: true });
  }
  const shared = [...groups.values()].flatMap((group) => {
    const facts = sharedMeasures(
      group.map((member) => ({ product: member.row, facts: member.facts })),
    );
    return group.map((member, index) => ({
      ...member,
      facts: facts[index]!,
    }));
  });
  const byId = new Map(shared.map((member) => [member.row.id, member]));
  return [
    ...placements.map((placement) => byId.get(placement.row.id) ?? placement),
    ...shared.filter(
      (member) => !placed.has(member.row.id) && placementChanges(member),
    ),
  ];
}

const stillStates = (row: GroupInput, facts: ProductGroupFacts) => {
  const verified = restated(row, facts);
  return Object.entries(facts).every(([key, fact]) => {
    const current = verified[key as keyof ProductGroupFacts];
    return (
      current !== undefined &&
      current.value === fact.value &&
      current.from === fact.from
    );
  });
};

const auditRow = z.object({
  productId,
  name: z.string(),
  shortcode: productShortcode,
  from: groupEntry.extend({ with: z.array(productId) }),
  to: groupEntry,
});

type UndoneProduct = Pick<GroupInput, "shortcode" | "name">;

/**
 * Reverse one backfill Run. A Product returns to its earlier group and facts
 * only while it and its entry are still exactly what the Run read and wrote,
 * it still states those facts, the group holds nobody it was not with before,
 * and every correction is respected. The entry's input hash stays, so the
 * undone placement is not repeated until the Product itself changes. No entry
 * names the Run afterwards, not even a skipped one.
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
  return groupWrite(db, async (tx) => {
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
    const ids = written.map((change) => change.productId);
    const live = new Map(
      (
        await loadInputs(
          tx,
          sql`(p.id = ANY(${uuidArrayParam(ids)}) OR p."brandId" IN (
            SELECT "brandId" FROM "Product" WHERE id = ANY(${uuidArrayParam(ids)})))`,
        )
      ).map((row) => [row.id, row]),
    );
    const skipped: (UndoneProduct & { reason: ProductGroupUndoSkip })[] = [];
    const restorable = new Map<ProductId, z.infer<typeof auditRow>>();
    const skip = (
      { shortcode, name }: UndoneProduct,
      reason: ProductGroupUndoSkip,
    ) => skipped.push({ shortcode, name, reason });
    for (const change of written) {
      const row = live.get(change.productId);
      const { from, to } = change;
      if (!row) skip(change, "product_removed");
      else if (
        row.inputsHash !== to.factsHash ||
        canonicalJson(row.entry) !== canonicalJson(to)
      )
        skip(change, "changed_since");
      else if (
        corrections.none.has(row.id) ||
        heldWith(corrections, row.id).size > 1
      )
        skip(change, "held_by_correction");
      else if (!stillStates(row, from.facts)) skip(change, "facts_changed");
      else restorable.set(row.id, change);
    }
    // Leaving one Product out can change the group another returns to, so
    // settle until stable.
    for (let settled = false; !settled;) {
      settled = true;
      const holders = new Map<string, ProductId[]>();
      for (const [id, row] of live) {
        const change = restorable.get(id);
        const key = change ? change.from.groupKey : row.entry?.groupKey;
        const group = `${row.brandId}:${key}`;
        if (key) holders.set(group, [...(holders.get(group) ?? []), id]);
      }
      for (const [id, change] of restorable) {
        const { groupKey, with: mates } = change.from;
        const others = (
          holders.get(`${live.get(id)?.brandId}:${groupKey}`) ?? []
        ).filter((other) => other !== id);
        const reason = others.some((other) => !mates.includes(other))
          ? "group_changed"
          : others.some((other) => vetoBetween(corrections, id, other))
            ? "held_by_correction"
            : null;
        if (!reason) continue;
        restorable.delete(id);
        skip(change, reason);
        settled = false;
        break;
      }
    }
    const restored = [...restorable].map(([productId, change]) => {
      const { from, to, shortcode, name } = change;
      const entry = { ...groupEntry.parse(from), factsHash: to.factsHash };
      return { productId, shortcode, name, entry, to };
    });
    if (!dryRun) {
      await upsertEntries(
        tx,
        restored.map(({ productId, entry }) => ({ productId, ...entry })),
      );
      await repositoryQueries(tx).execute(
        sql`UPDATE "ProductCatalogEntry" SET "runId" = NULL WHERE "runId" = ${runId}::uuid`,
      );
      await logAuditEntries(
        tx,
        actor,
        restored.map(({ productId, entry, to }) => ({
          entityKind: "product",
          entityId: productId,
          action: "update",
          changes: { [UNDO_AUDIT_KEY]: { from: to, to: entry } },
        })),
      );
    }
    return {
      restored: restored.map(({ shortcode, name }) => ({ shortcode, name })),
      skipped,
    };
  });
}
