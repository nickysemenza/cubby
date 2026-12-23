/**
 * Placing Products into groups: one Product after it changes, whatever the
 * daily pass finds behind, and the operator's full regrouping.
 *
 * The model only splits a candidate set. What it may change is decided under
 * the group lock from rows read again there, so an answer about a Product that
 * has since been edited is dropped rather than applied.
 */
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import type { ProductId, RunId } from "@cubby/schemas/identifiers";
import type { ProductGroupFactKey } from "@cubby/schemas/product-group";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";

import { verifiedFacts } from "~/domains/product/server/repo/product-group-facts";
import {
  candidateSets,
  cleanSplit,
  closestCandidates,
  heldWith,
  keysForSplit,
  nameWords,
  newGroupKey,
  placeOne,
  settleSet,
  type GroupCorrections,
} from "~/domains/product/server/repo/product-group-plan";
import {
  currentKeys,
  keptFacts,
  loadAllGroupInputs,
  loadBrandInputs,
  loadGroupCorrections,
  loadGroupInput,
  placementChanges,
  productsAwaitingPlacement,
  withProductGroups,
  writePlacements,
  type GroupInput,
  type GroupPlacement,
} from "~/domains/product/server/repo/product-groups";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import { findFundingWait } from "~/server/ai/budget";
import {
  modelAskSpecFor,
  structuredModelInput,
} from "~/server/ai/model-ask-spec";
import { retainModelMedia } from "~/server/ai/model-media";
import { PRODUCT_GROUP_FEATURE } from "~/server/ai/policy/features";
import type { ProductGroupSplit } from "~/server/ai/policy/prompts/product-group";
import {
  answerInputHashOf,
  buildAnswerEnvelope,
} from "~/server/ai/repo/model-answer";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { Database } from "~/server/db";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

const MODEL_CONCURRENCY = 4;

type SplitAnswer = { split: ProductGroupSplit; answerHash: string };

/** The external seam: one stored model answer about one candidate set. */
export type ProductGroupPorts = {
  split(
    db: Database,
    set: readonly GroupInput[],
    runId: RunId | null,
  ): Promise<SplitAnswer>;
};

/** The request holds names only, so the same words reuse the same `Answer`. */
const splitRequest = (set: readonly GroupInput[]) =>
  PRODUCT_GROUP_FEATURE.request(set[0]?.brand ?? "", set);

export async function productGroupAnswerHash(set: readonly GroupInput[]) {
  return answerInputHashOf(
    buildAnswerEnvelope(
      modelAskSpecFor(PRODUCT_GROUP_FEATURE),
      await retainModelMedia(
        structuredModelInput(PRODUCT_GROUP_FEATURE, splitRequest(set)),
      ),
    ),
  );
}

export const productGroupPorts: ProductGroupPorts = {
  split: async (db, set, runId) => ({
    split: await runStructuredFeature(
      PRODUCT_GROUP_FEATURE,
      splitRequest(set),
      {
        db,
        operation: "productGroup",
        ...(runId && { runId }),
      },
    ),
    answerHash: await productGroupAnswerHash(set),
  }),
};

type Answered = {
  groups: ProductId[][];
  proposed: Map<ProductId, Partial<Record<ProductGroupFactKey, string | null>>>;
  answerHash: string | null;
};

const unanswered: Answered = {
  groups: [],
  proposed: new Map(),
  answerHash: null,
};

async function answerSet(
  db: Database,
  set: readonly GroupInput[],
  runId: RunId | null,
  ports: ProductGroupPorts,
): Promise<Answered> {
  if (set.length < 2) return unanswered;
  const { split, answerHash } = await ports.split(db, set, runId);
  const ids = set.map((row) => row.id);
  return {
    groups: cleanSplit(split.groups, ids),
    proposed: new Map(
      split.items.flatMap(({ item, ...facts }) => {
        const id = ids[item - 1];
        return id ? [[id, facts] as const] : [];
      }),
    ),
    answerHash,
  };
}

const factsOf = (row: GroupInput, answered: Answered) => {
  const proposed = answered.proposed.get(row.id);
  return proposed ? verifiedFacts(row, proposed) : keptFacts(row);
};

const withWords = (rows: readonly GroupInput[]) =>
  rows.map((row) => ({ ...row, words: nameWords(row.name, row.brand) }));

/** Members of one set whose columns still read as they did when asked. */
const unchangedRows = (
  asked: readonly GroupInput[],
  fresh: ReadonlyMap<ProductId, GroupInput>,
) =>
  asked.flatMap((row) => {
    const now = fresh.get(row.id);
    return now?.inputsHash === row.inputsHash ? [now] : [];
  });

/**
 * Place one Product. Only its own membership moves; ungrouped siblings may
 * start a group with it, but nobody else leaves the group they are in.
 */
export async function placeProduct(
  db: Database,
  id: ProductId,
  ports: ProductGroupPorts = productGroupPorts,
): Promise<boolean> {
  const row = await loadGroupInput(db, id);
  if (!row || row.entry?.factsHash === row.inputsHash) return false;
  const before = await loadGroupCorrections(db);
  const decided = before.none.has(id) || heldWith(before, id).size > 1;
  const peers =
    row.brandId && !decided
      ? closestCandidates(
          { ...row, words: nameWords(row.name, row.brand) },
          withWords(await loadBrandInputs(db, [row.brandId])).filter(
            (peer) => !before.none.has(peer.id),
          ),
        )
      : [];
  // Nothing to say about a Product that is alone and never had an entry.
  if (!peers.length && !row.entry && !decided) return false;
  const asked = [row, ...peers].sort((a, b) => (a.id < b.id ? -1 : 1));
  const answered = await answerSet(db, asked, null, ports);

  return withProductGroups(db, async (tx) => {
    const fresh = new Map(
      (row.brandId ? await loadBrandInputs(tx, [row.brandId]) : []).map(
        (peer) => [peer.id, peer],
      ),
    );
    const own = row.brandId ? fresh.get(id) : await loadGroupInput(tx, id);
    // An edit since the question was asked has queued its own placement.
    if (!own || own.inputsHash !== row.inputsHash) return false;
    const corrections = await loadGroupCorrections(tx);
    const current = currentKeys([...fresh.values()]);
    const used = new Set(current.values());
    const place = (
      peer: GroupInput,
      groupKey: ProductId | null,
    ): GroupPlacement => ({
      row: peer,
      groupKey,
      facts: factsOf(peer, answered),
      answerHash: answered.answerHash,
    });

    const held = heldWith(corrections, id);
    if (held.size > 1 && !corrections.none.has(id)) {
      const mates = [...held].filter((member) => member !== id);
      const key =
        mates.flatMap((mate) => current.get(mate) ?? [])[0] ??
        newGroupKey([...held], used);
      const joining = [...held].flatMap((member) => {
        const peer = fresh.get(member);
        return peer && (member === id || !current.has(member))
          ? [place(peer, key)]
          : [];
      });
      return (await writePlacements(tx, systemActor(), null, joining)) > 0;
    }

    const usable = new Set(unchangedRows(asked, fresh).map((peer) => peer.id));
    const group = (
      answered.groups.find((members) => members.includes(id)) ?? []
    ).filter((member) => usable.has(member));
    const placed = placeOne(id, group, usable, current, corrections);
    const placements =
      placed && "peers" in placed
        ? (() => {
            const members = [id, ...placed.peers];
            // The Product's own former group keeps its key.
            const key = newGroupKey(members, used);
            return members.flatMap((member) => {
              const peer = fresh.get(member);
              return peer ? [place(peer, key)] : [];
            });
          })()
        : [place(own, placed?.key ?? null)];
    return (await writePlacements(tx, systemActor(), null, placements)) > 0;
  });
}

/** Queue entry: a funding window outlasts the queue's own retries. */
export async function runProductGroupJob(
  db: Database,
  id: ProductId,
  ports: ProductGroupPorts = productGroupPorts,
): Promise<void> {
  try {
    await placeProduct(db, id, ports);
  } catch (error) {
    const wait = findFundingWait(error);
    if (!wait) throw error;
    const queued = await enqueueBackgroundJob(
      {
        version: BACKGROUND_JOB_MESSAGE_VERSION,
        kind: "product_group",
        productId: id,
      },
      {
        delaySeconds: Math.max(
          1,
          Math.ceil((wait.until.getTime() - Date.now()) / 1000),
        ),
      },
    );
    if (!queued) throw error;
  }
}

/** The daily backstop places a bounded page of whatever a lost job left. */
export async function placeAwaitingProductsPage(
  db: Database,
  { afterId, limit = 10 }: { afterId: ProductId | null; limit?: number },
  ports: ProductGroupPorts = productGroupPorts,
): Promise<{
  placed: number;
  failures: Error[];
  nextAfterId: ProductId | null;
}> {
  const ids = await productsAwaitingPlacement(db, afterId, limit);
  let placed = 0;
  const failures: Error[] = [];
  for (const id of ids) {
    try {
      if (await placeProduct(db, id, ports)) placed += 1;
    } catch (error) {
      failures.push(
        error instanceof Error ? error : new Error(getErrorMessage(error)),
      );
      // Out of funds until the window turns; tomorrow's pass resumes.
      if (findFundingWait(error))
        return { placed, failures, nextAfterId: null };
    }
  }
  return {
    placed,
    failures,
    nextAfterId: ids.length === limit ? (ids.at(-1) ?? null) : null,
  };
}

/** One set's placements from its current rows, corrections and keys. */
function regroup(
  rows: readonly GroupInput[],
  answered: Answered,
  current: ReadonlyMap<ProductId, ProductId>,
  corrections: GroupCorrections,
): GroupPlacement[] {
  const ids = rows.map((row) => row.id);
  const keys = keysForSplit(
    settleSet(ids, answered.groups, corrections),
    current,
    corrections,
  );
  return rows.map((row) => ({
    row,
    groupKey: keys.get(row.id) ?? null,
    facts: factsOf(row, answered),
    answerHash: answered.answerHash,
  }));
}

export type RegroupPage = {
  runId: RunId | null;
  scanned: number;
  changed: number;
  groups: { brand: string | null; members: GroupPlacement[] }[];
  ungrouped: GroupInput[];
  failures: { rows: GroupInput[]; message: string }[];
  remaining: number;
  nextAfter: GroupInput | null;
};

/**
 * Regroup one page of whole candidate sets, the only place existing groups are
 * cut again. A dry run returns every group it would leave and writes nothing
 * but the model's `Answer`s, so applying the same page asks nothing new.
 */
export async function regroupProducts(
  db: Database,
  actor: ActorContext,
  input: {
    dryRun: boolean;
    batchSize: number;
    brandIds?: readonly string[];
    productIds?: readonly ProductId[];
    after?: ProductId;
  },
  ports: ProductGroupPorts = productGroupPorts,
): Promise<RegroupPage> {
  const all = await loadAllGroupInputs(db);
  const corrections = await loadGroupCorrections(db);
  const brands = new Map<string, GroupInput[]>();
  const strays: GroupInput[][] = [];
  for (const row of all) {
    if (!row.brandId) strays.push([row]);
    else brands.set(row.brandId, [...(brands.get(row.brandId) ?? []), row]);
  }
  const wantedBrands = input.brandIds && new Set(input.brandIds);
  const wantedIds = input.productIds && new Set(input.productIds);
  const sets = [
    ...strays,
    ...[...brands.values()].flatMap((rows) =>
      candidateSets(
        withWords(rows.filter((row) => !corrections.none.has(row.id))),
        (a, b) =>
          corrections.assigned.get(a) === b ||
          corrections.assigned.get(b) === a,
      ),
    ),
  ]
    .filter(
      (set) =>
        // One Product on its own matters only if it must leave a group.
        (set.length > 1 || set[0]?.entry?.groupKey) &&
        (!wantedBrands || wantedBrands.has(set[0]?.brandId ?? "")) &&
        (!wantedIds || set.some((row) => wantedIds.has(row.id))),
    )
    .sort((a, b) => (a[0]!.id < b[0]!.id ? -1 : 1))
    .filter((set) => !input.after || set[0]!.id > input.after);

  const page: GroupInput[][] = [];
  let scanned = 0;
  for (const set of sets) {
    if (scanned >= input.batchSize) break;
    page.push(set);
    scanned += set.length;
  }
  const rest = sets.slice(page.length);
  const runId =
    input.dryRun || !page.length
      ? null
      : await ensureRun(
          db,
          { ...actor, runId: null },
          {
            purpose: "maintenance",
            execution: false,
            ...(actor.runId && { parentRunId: actor.runId }),
            notes: "Group Products that are one item in other sizes or colors",
          },
        );
  const result: RegroupPage = {
    runId,
    scanned,
    changed: 0,
    groups: [],
    ungrouped: [],
    failures: [],
    remaining: rest.reduce((sum, set) => sum + set.length, 0),
    nextAfter: rest.length ? page.at(-1)![0]! : null,
  };

  const answers = await mapConcurrently(page, MODEL_CONCURRENCY, async (set) =>
    answerSet(db, set, runId, ports).then(
      (answered) => ({ set, answered }),
      (error: unknown) => ({ set, error }),
    ),
  );
  const simulated = currentKeys(all);
  const report = (placements: readonly GroupPlacement[]) => {
    const members = new Map<ProductId, GroupPlacement[]>();
    for (const placement of placements) {
      const { row, groupKey } = placement;
      if (placementChanges(placement)) result.changed += 1;
      if (groupKey) {
        simulated.set(row.id, groupKey);
        members.set(groupKey, [...(members.get(groupKey) ?? []), placement]);
      } else {
        simulated.delete(row.id);
        if (row.entry?.groupKey) result.ungrouped.push(row);
      }
    }
    for (const group of members.values())
      result.groups.push({
        brand: group[0]?.row.brand ?? null,
        members: group,
      });
  };
  for (const item of answers) {
    const { set } = item;
    if ("error" in item) {
      result.failures.push({ rows: set, message: getErrorMessage(item.error) });
      continue;
    }
    if (input.dryRun) {
      report(regroup(set, item.answered, simulated, corrections));
      continue;
    }
    const placements = await withProductGroups(db, async (tx) => {
      const brandId = set[0]?.brandId;
      const rows = brandId
        ? await loadBrandInputs(tx, [brandId])
        : [await loadGroupInput(tx, set[0]!.id)].flatMap((row) => row ?? []);
      const fresh = unchangedRows(
        set,
        new Map(rows.map((row) => [row.id, row])),
      );
      // A half-changed set is another question; its own jobs will ask it.
      if (fresh.length !== set.length) return null;
      const planned = regroup(
        fresh,
        item.answered,
        currentKeys(rows),
        await loadGroupCorrections(tx),
      );
      await writePlacements(tx, actor, runId, planned);
      return planned;
    });
    if (placements) report(placements);
    else
      result.failures.push({
        rows: set,
        message:
          "A Product changed while its set was being read. Run it again.",
      });
  }
  return result;
}
