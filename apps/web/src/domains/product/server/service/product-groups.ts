/**
 * Placing Products into groups: one Product after it changes, whatever the
 * daily pass finds behind, and the operator's full regrouping.
 *
 * The model only splits a candidate set. What it may change is decided under
 * the money lock from rows read again there: an answer is dropped when a Product
 * it would write, its entry or a correction naming it has changed since.
 */
import { systemActor, type ActorContext } from "@cubby/schemas/context";
import {
  vendorId as vendorIdSchema,
  type ProductId,
  type RunId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import type { ProductGroupFactKey } from "@cubby/schemas/product-group";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { partition } from "es-toolkit";

import { automaticCatalogPlacementOpen } from "~/domains/product/server/repo/catalog-tables";
import {
  sharedMeasures,
  statesVersions,
  verifiedFacts,
} from "~/domains/product/server/repo/product-group-facts";
import {
  candidateSets,
  cleanSplit,
  closestCandidates,
  correctionsTouching,
  heldWith,
  joinColorTwins,
  keysForSplit,
  MAX_CANDIDATES,
  nameWords,
  placeOne,
  settleAround,
  settleSet,
  splitKits,
  type GroupCorrections,
} from "~/domains/product/server/repo/product-group-plan";
import {
  automaticPlacementOpen,
  currentKeys,
  groupWrite,
  keptFacts,
  loadAllGroupInputs,
  loadBrandInputs,
  loadGroupCorrections,
  loadGroupInput,
  loadGroupInputs,
  placementChanges,
  productsAwaitingPlacement,
  settledPlacements,
  unmoved,
  withSharedMeasures,
  writePlacements,
  type GroupInput,
  type GroupPlacement,
} from "~/domains/product/server/repo/product-groups";
import {
  catalogTablePorts,
  placeCatalogProduct,
  type CatalogTablePorts,
} from "~/domains/product/server/service/catalog-tables";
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
/** One regrouping call stops asking after this; its Answers are kept. */
const ASK_FOR_MS = 60_000;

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
  // The planner keeps a large member-held component together. Its
  // corrections still settle locally, without asking the model to split it.
  if (set.length < 2 || set.length > MAX_CANDIDATES) return unanswered;
  const { split, answerHash } = await ports.split(db, set, runId);
  const ids = set.map((row) => row.id);
  const answered: Answered = {
    groups: [],
    proposed: new Map(
      split.items.flatMap(({ item, ...facts }) => {
        const id = ids[item - 1];
        return id ? [[id, facts] as const] : [];
      }),
    ),
    answerHash,
  };
  const facts = new Map(set.map((row) => [row.id, factsOf(row, answered)]));
  const asked = new Map(set.map((row) => [row.id, row]));
  return {
    ...answered,
    groups: joinColorTwins(cleanSplit(split.groups, ids), set)
      .flatMap((group) =>
        splitKits(group.flatMap((id) => asked.get(id) ?? [])).map((part) =>
          part.map((row) => row.id),
        ),
      )
      .filter((group) =>
        statesVersions(
          sharedMeasures(
            group.flatMap((id) => {
              const product = asked.get(id);
              return product ? [{ product, facts: facts.get(id) ?? {} }] : [];
            }),
          ),
        ),
      ),
  };
}

const factsOf = (row: GroupInput, answered: Answered) => {
  const proposed = answered.proposed.get(row.id);
  return proposed ? verifiedFacts(row, proposed) : keptFacts(row);
};

const withWords = (rows: readonly GroupInput[]) =>
  rows.map((row) => ({ ...row, words: nameWords(row.name, row.brand) }));

/**
 * Place one Product. Only its own membership moves; ungrouped siblings may
 * start a group with it, but nobody else leaves the group they are in. A
 * correction moves everyone it holds together. A dropped answer is not asked
 * again here: the Product stays stale for the daily pass. Does nothing until
 * {@link automaticPlacementOpen}.
 */
export async function placeProduct(
  db: Database,
  id: ProductId,
  ports: ProductGroupPorts = productGroupPorts,
): Promise<boolean> {
  if (!(await automaticPlacementOpen(db))) return false;
  const row = await loadGroupInput(db, id);
  if (!row || row.entry?.factsHash === row.inputsHash) return false;
  const hasGroupState = Boolean(
    row.entry &&
    (row.entry.groupKey ||
      row.entry.factsHash ||
      Object.keys(row.entry.facts).length),
  );
  if (!row.brandId && !hasGroupState) return false;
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
  const asked = [row, ...peers].sort((a, b) => (a.id < b.id ? -1 : 1));
  const answered = await answerSet(db, asked, null, ports);

  return groupWrite(db, async (tx) => {
    const fresh = new Map(
      (row.brandId
        ? await loadBrandInputs(tx, [row.brandId])
        : await loadGroupInputs(tx, [id])
      ).map((peer) => [peer.id, peer]),
    );
    const own = fresh.get(id);
    const corrections = await loadGroupCorrections(tx);
    // An undo or an edit may have landed while the model was answering.
    if (
      !own ||
      !unmoved(row, own) ||
      !(await automaticPlacementOpen(tx)) ||
      correctionsTouching(corrections, [id]) !==
        correctionsTouching(before, [id])
    )
      return false;
    const current = currentKeys([...fresh.values()]);
    const write = async (placements: GroupPlacement[]) =>
      (await writePlacements(
        tx,
        systemActor(),
        null,
        withSharedMeasures(placements, [...fresh.values()]),
        current,
      )) > 0;

    if (decided)
      return write(
        settledPlacements(id, fresh, settleAround(id, corrections, current)),
      );

    const usable = new Set(
      asked.flatMap((peer) =>
        fresh.get(peer.id)?.inputsHash === peer.inputsHash ? [peer.id] : [],
      ),
    );
    const group = (
      answered.groups.find((members) => members.includes(id)) ?? []
    ).filter((member) => usable.has(member));
    const placed = placeOne(id, group, usable, current, corrections);
    const joining = new Set([
      id,
      ...(placed && "peers" in placed ? placed.peers : []),
    ]);
    const moving = asked.filter((peer) => joining.has(peer.id));
    if (!moving.every((peer) => unmoved(peer, fresh.get(peer.id))))
      return false;
    const groupKey =
      placed && ("key" in placed ? placed.key : crypto.randomUUID());
    return write(
      moving.map((peer) => ({
        row: peer,
        groupKey,
        facts: factsOf(peer, answered),
        answerHash: answered.answerHash,
      })),
    );
  });
}

/** Queue entry: a funding window outlasts the queue's own retries. */
export async function runProductGroupJob(
  db: Database,
  id: ProductId,
  ports: ProductGroupPorts = productGroupPorts,
  catalogPorts: CatalogTablePorts = catalogTablePorts,
): Promise<void> {
  try {
    await placeProduct(db, id, ports);
    await placeCatalogProduct(db, id, catalogPorts);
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
  catalogPorts: CatalogTablePorts = catalogTablePorts,
): Promise<{
  placed: number;
  failures: Error[];
  nextAfterId: ProductId | null;
}> {
  const [groupOpen, catalogOpen] = await Promise.all([
    automaticPlacementOpen(db),
    automaticCatalogPlacementOpen(db),
  ]);
  if (!groupOpen && !catalogOpen)
    return { placed: 0, failures: [], nextAfterId: null };
  const ids = await productsAwaitingPlacement(db, afterId, limit, {
    groups: groupOpen,
    catalog: catalogOpen,
  });
  let placed = 0;
  const failures: Error[] = [];
  for (const id of ids) {
    try {
      const grouped = groupOpen ? await placeProduct(db, id, ports) : false;
      const cataloged = catalogOpen
        ? await placeCatalogProduct(db, id, catalogPorts)
        : false;
      if (grouped || cataloged) placed += 1;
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

type AnsweredSet = { set: readonly GroupInput[]; answered: Answered };

/**
 * One brand's placements, all its sets keyed together: two sets can never
 * claim one key, and a key someone in an unanswered set holds is not claimed.
 */
function regroup(
  sets: readonly AnsweredSet[],
  brandRows: readonly GroupInput[],
  corrections: GroupCorrections,
): GroupPlacement[] {
  const planned = new Set(sets.flatMap(({ set }) => set.map((row) => row.id)));
  const keys = keysForSplit(
    sets.flatMap(({ set, answered }) =>
      settleSet(
        set.map((row) => row.id),
        answered.groups,
        corrections,
      ),
    ),
    currentKeys(brandRows),
    new Set(
      brandRows.flatMap((row) =>
        planned.has(row.id) ? [] : (row.entry?.groupKey ?? []),
      ),
    ),
  );
  return withSharedMeasures(
    sets.flatMap(({ set, answered }) =>
      set.map((row) => ({
        row,
        groupKey: keys.get(row.id) ?? null,
        facts: factsOf(row, answered),
        answerHash: answered.answerHash,
      })),
    ),
    brandRows,
  );
}

export type RegroupPage = {
  runId: RunId | null;
  scanned: number;
  changed: number;
  groups: { brand: string | null; members: GroupPlacement[] }[];
  ungrouped: GroupInput[];
  failures: { rows: readonly GroupInput[]; message: string }[];
  remaining: number;
  nextAfterBrandId: VendorId | null;
};

/** One brand's candidate sets; a Product held in no group is never compared. */
function brandSets(
  rows: readonly GroupInput[],
  corrections: GroupCorrections,
): GroupInput[][] {
  const alone = (row: GroupInput) => corrections.none.has(row.id);
  return [
    ...rows.filter(alone).map((row) => [row]),
    ...candidateSets(
      withWords(rows.filter((row) => !alone(row))),
      (a, b) =>
        corrections.assigned.get(a) === b || corrections.assigned.get(b) === a,
    ),
  ];
}

/**
 * Load only the brands needed for a targeted regrouping call. Unfiltered
 * catalog sweeps still load all branded Products because `remaining` and
 * `nextAfterBrandId` count every remaining brand's candidate sets in JS.
 */
async function loadRegroupInputs(
  db: Database,
  input: {
    brandIds?: readonly string[];
    productIds?: readonly ProductId[];
    afterBrandId?: VendorId;
  },
): Promise<GroupInput[]> {
  if (input.brandIds) {
    const brandIds = [
      ...new Set(
        input.brandIds.flatMap((id) => {
          const parsed = vendorIdSchema.safeParse(id);
          return parsed.success &&
            (!input.afterBrandId || parsed.data > input.afterBrandId)
            ? [parsed.data]
            : [];
        }),
      ),
    ];
    return brandIds.length ? loadBrandInputs(db, brandIds) : [];
  }
  if (input.productIds) {
    if (!input.productIds.length) return [];
    const targetRows = await loadGroupInputs(db, input.productIds);
    const brandIds = [
      ...new Set(
        targetRows.flatMap((row) =>
          row.brandId &&
          (!input.afterBrandId || row.brandId > input.afterBrandId)
            ? [row.brandId]
            : [],
        ),
      ),
    ];
    return brandIds.length ? loadBrandInputs(db, brandIds) : [];
  }
  return loadAllGroupInputs(db);
}

/**
 * Regroup one page of whole brands, the only place existing groups are cut
 * again. Every Product examined gets an entry, so one without was never placed.
 * Brands page in id order, so no edit moves a Product past the cursor except to
 * a brand whose own job places it. A dry run returns every group it would leave
 * and writes nothing but the model's `Answer`s, so applying the same page asks
 * nothing new.
 */
export async function regroupProducts(
  db: Database,
  actor: ActorContext,
  input: {
    dryRun: boolean;
    batchSize: number;
    brandIds?: readonly string[];
    productIds?: readonly ProductId[];
    afterBrandId?: VendorId;
  },
  ports: ProductGroupPorts = productGroupPorts,
): Promise<RegroupPage> {
  const corrections = await loadGroupCorrections(db);
  const brands = new Map<VendorId, GroupInput[]>();
  for (const row of await loadRegroupInputs(db, input)) {
    if (!row.brandId) continue;
    const bucket = brands.get(row.brandId);
    if (bucket) bucket.push(row);
    else brands.set(row.brandId, [row]);
  }
  const wantedBrands = input.brandIds && new Set(input.brandIds);
  const wantedIds = input.productIds && new Set(input.productIds);
  const work = [...brands]
    .filter(
      ([brandId]) =>
        (!wantedBrands || wantedBrands.has(brandId)) &&
        (!input.afterBrandId || brandId > input.afterBrandId),
    )
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([brandId, rows]) => {
      const sets = brandSets(rows, corrections).filter(
        (set) => !wantedIds || set.some((row) => wantedIds.has(row.id)),
      );
      const size = sets.reduce((sum, set) => sum + set.length, 0);
      return size ? [{ brandId, rows, sets, size }] : [];
    });

  let scanned = 0;
  let taken = 0;
  for (const { size } of work) {
    if (taken && scanned + size > input.batchSize) break;
    scanned += size;
    taken += 1;
  }
  const page = work.slice(0, taken);
  const rest = work.slice(taken);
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
    remaining: rest.reduce((sum, { size }) => sum + size, 0),
    nextAfterBrandId: rest.length ? page.at(-1)!.brandId : null,
  };

  const deadline = Date.now() + ASK_FOR_MS;
  const answers = new Map<readonly GroupInput[], Answered>();
  await mapConcurrently(
    page.flatMap(({ sets }) => sets),
    MODEL_CONCURRENCY,
    async (set) => {
      try {
        if (
          set.length > 1 &&
          set.length <= MAX_CANDIDATES &&
          Date.now() > deadline
        )
          throw new Error("This call ran out of time to ask. Run it again.");
        answers.set(set, await answerSet(db, set, runId, ports));
      } catch (error) {
        result.failures.push({ rows: set, message: getErrorMessage(error) });
      }
    },
  );

  for (const { brandId, rows, sets } of page) {
    const answeredSets = sets.flatMap((set) => {
      const answered = answers.get(set);
      return answered ? [{ set, answered }] : [];
    });
    const fail = (set: readonly GroupInput[], message: string) =>
      result.failures.push({ rows: set, message });
    const apply = () =>
      groupWrite(db, async (tx) => {
        const now = await loadBrandInputs(tx, [brandId]);
        const fresh = new Map(now.map((row) => [row.id, row]));
        const latest = await loadGroupCorrections(tx);
        // A set holds everyone its corrections connect, so one that reads
        // the same still reaches nobody outside it.
        const [usable, moved] = partition(answeredSets, ({ set }) => {
          const ids = set.map((row) => row.id);
          return (
            set.every((row) => unmoved(row, fresh.get(row.id))) &&
            correctionsTouching(latest, ids) ===
              correctionsTouching(corrections, ids)
          );
        });
        const planned = regroup(usable, now, latest);
        await writePlacements(tx, actor, runId, planned, currentKeys(now));
        return { planned, moved };
      });
    let placements: GroupPlacement[] = [];
    if (input.dryRun) placements = regroup(answeredSets, rows, corrections);
    else
      try {
        const { planned, moved } = await apply();
        placements = planned;
        for (const { set } of moved)
          fail(
            set,
            "A Product or correction changed while its set was being read. Run it again.",
          );
      } catch (error) {
        // The Run's other brands stand, so its id must still be returned.
        for (const { set } of answeredSets) fail(set, getErrorMessage(error));
      }
    const members = new Map<string, GroupPlacement[]>();
    for (const placement of placements) {
      const { row, groupKey } = placement;
      if (placementChanges(placement)) result.changed += 1;
      if (groupKey) {
        const bucket = members.get(groupKey);
        if (bucket) bucket.push(placement);
        else members.set(groupKey, [placement]);
      } else if (row.entry?.groupKey) result.ungrouped.push(row);
    }
    for (const group of members.values())
      result.groups.push({
        brand: group[0]!.row.brand,
        members: group,
      });
  }
  return result;
}
