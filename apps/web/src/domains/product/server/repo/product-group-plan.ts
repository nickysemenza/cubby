/**
 * Pure planning for product groups: which Products to compare, and how the
 * model's split, corrections and existing groups settle into group keys.
 *
 * A group never crosses brands and a Product without a brand is never grouped.
 * Corrections win over the model; a disagreement leaves a Product ungrouped.
 */
import type { ProductId } from "@cubby/schemas/identifiers";
import { escapeRegExp } from "es-toolkit";

/** The most Products one model question compares. */
export const MAX_CANDIDATES = 24;
/** Shared name words over the shorter name's, before two Products compare. */
const SHARED_WORDS = 0.5;

const FILLER = new Set(
  "a an and by for from in of on or the to with ct count pack packs pk pc pcs piece pieces set size oz ounce ounces fl lb lbs pound pounds g gram grams kg mg ml l liter liters gal gallon qt pt inch inches ft feet mm cm small medium large".split(
    " ",
  ),
);

/** Name words that say what the item is: no brand, number, unit or filler. */
export function nameWords(name: string, brand: string | null): Set<string> {
  const words = (text: string) =>
    text
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .map((word) => (word.length > 3 ? word.replace(/s$/u, "") : word));
  const own = new Set(words(brand ?? ""));
  return new Set(
    words(name).filter(
      (word) =>
        word.length > 1 &&
        !/^\d/u.test(word) &&
        !FILLER.has(word) &&
        !own.has(word),
    ),
  );
}

type Named = { id: ProductId; words: ReadonlySet<string> };

function similarity(a: Named, b: Named): number {
  const [short, long] =
    a.words.size <= b.words.size ? [a.words, b.words] : [b.words, a.words];
  if (!short.size) return 0;
  let shared = 0;
  for (const word of short) if (long.has(word)) shared += 1;
  return shared / short.size;
}

const byId = <T extends { id: ProductId }>(a: T, b: T) =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** The same-brand Products most like this one, closest first. */
export function closestCandidates<T extends Named>(
  target: T,
  peers: readonly T[],
): T[] {
  return peers
    .filter((peer) => peer.id !== target.id)
    .map((peer) => ({ peer, score: similarity(target, peer) }))
    .filter(({ score }) => score >= SHARED_WORDS)
    .sort((a, b) => b.score - a.score || byId(a.peer, b.peer))
    .slice(0, MAX_CANDIDATES - 1)
    .map(({ peer }) => peer);
}

function connected<T extends Named>(
  items: readonly T[],
  linked: (a: T, b: T) => boolean,
): T[][] {
  const open = new Set(items);
  const sets: T[][] = [];
  for (const start of items) {
    if (!open.delete(start)) continue;
    const set = [start];
    for (const current of set)
      for (const other of open)
        if (linked(current, other)) {
          open.delete(other);
          set.push(other);
        }
    sets.push(set.sort(byId));
  }
  return sets;
}

/**
 * Split one brand into candidate sets for the backfill. A set too large for
 * one question is split at a stricter likeness, then cut in name-word order.
 * Products a correction holds together always share a set.
 */
export function candidateSets<T extends Named>(
  items: readonly T[],
  held: (a: ProductId, b: ProductId) => boolean,
  threshold = SHARED_WORDS,
): T[][] {
  return connected(
    items,
    (a, b) => held(a.id, b.id) || similarity(a, b) >= threshold,
  ).flatMap((set) => {
    if (set.length <= MAX_CANDIDATES) return [set];
    if (threshold < 1)
      return candidateSets(set, held, Math.min(1, threshold + 0.2));
    const key = (item: T) => [...item.words].sort().join(" ");
    const bundles = connected(set, (a, b) => held(a.id, b.id)).sort((a, b) =>
      key(a[0]!).localeCompare(key(b[0]!)),
    );
    const cut: T[][] = [[]];
    for (const bundle of bundles) {
      const last = cut.at(-1)!;
      if (last.length && last.length + bundle.length > MAX_CANDIDATES)
        cut.push([...bundle]);
      else last.push(...bundle);
    }
    return cut.map((part) => part.sort(byId));
  });
}

/** Corrections in force between live Products, merged records followed. */
export type GroupCorrections = {
  /** Products held in no group. */
  none: ReadonlySet<ProductId>;
  /** Subject → the Product it belongs with; never one held in no group. */
  assigned: ReadonlyMap<ProductId, ProductId>;
  /** Subject → Products it must not be grouped with. */
  vetoed: ReadonlyMap<ProductId, ReadonlySet<ProductId>>;
};

export const vetoBetween = (
  corrections: GroupCorrections,
  a: ProductId,
  b: ProductId,
) =>
  Boolean(
    corrections.vetoed.get(a)?.has(b) || corrections.vetoed.get(b)?.has(a),
  );

export type GroupPairCorrection = {
  subject: ProductId;
  other: ProductId;
  /** Kept apart, rather than held together. */
  apart: boolean;
};

/**
 * Newest first, each correction applies unless a newer one already says
 * otherwise: nobody is both held together, however indirectly, and kept apart.
 * A Product held in no group holds nobody, whoever was told to belong with it.
 */
export function correctionsInForce(
  none: ReadonlySet<ProductId>,
  newestFirst: readonly GroupPairCorrection[],
): GroupCorrections {
  const assigned = new Map<ProductId, ProductId>();
  const vetoed = new Map<ProductId, Set<ProductId>>();
  const inForce = { none, assigned, vetoed };
  for (const { subject, other, apart } of newestFirst) {
    const held = heldWith(inForce, subject);
    if (apart) {
      if (!held.has(other))
        vetoed.set(subject, (vetoed.get(subject) ?? new Set()).add(other));
    } else if (!none.has(subject) && !none.has(other)) {
      const joining = [...heldWith(inForce, other)];
      if (
        ![...held].some((a) => joining.some((b) => vetoBetween(inForce, a, b)))
      )
        assigned.set(subject, other);
    }
  }
  return inForce;
}

/**
 * The corrections naming any of these Products, in a comparable form. An
 * answer applies only while they still read as they did when it was asked.
 */
export function correctionsTouching(
  { none, assigned, vetoed }: GroupCorrections,
  ids: Iterable<ProductId>,
): string {
  const named = new Set(ids);
  const pairs = (edges: Iterable<readonly [ProductId, ProductId]>) =>
    [...edges]
      .filter(([a, b]) => named.has(a) || named.has(b))
      .map((pair) => pair.join(" "))
      .sort();
  return JSON.stringify([
    [...none].filter((id) => named.has(id)).sort(),
    pairs(assigned),
    pairs(
      [...vetoed].flatMap(([subject, others]) =>
        [...others].map((other) => [subject, other] as const),
      ),
    ),
  ]);
}

/** Every Product a correction holds together with this one, itself included. */
export function heldWith(
  corrections: GroupCorrections,
  id: ProductId,
  live: (id: ProductId) => boolean = () => true,
): Set<ProductId> {
  const held = new Set([id]);
  if (!live(id)) return held;
  for (const current of held)
    for (const [subject, target] of corrections.assigned)
      if (live(subject) && live(target)) {
        if (subject === current) held.add(target);
        if (target === current) held.add(subject);
      }
  return held;
}

const BARE_TOOL = /\b(?:(?:bare[\s-]+)?tool[\s-]+only|bare[\s-]+tool)\b/iu;
const KIT = /\bkit\b/iu;

/**
 * A bare tool, a kit and a plain listing are different items whatever the
 * model says, so a proposed group is split between them.
 */
export function splitKits<T extends { name: string }>(
  group: readonly T[],
): T[][] {
  const formOf = ({ name }: T) =>
    BARE_TOOL.test(name) ? "bare" : KIT.test(name) ? "kit" : "plain";
  return ["bare", "kit", "plain"]
    .map((form) => group.filter((item) => formOf(item) === form))
    .filter((part) => part.length > 1);
}

type Colored = {
  id: ProductId;
  name: string;
  color: string | null;
  model: string | null;
};

const plain = (text: string) =>
  text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();

/** The name without its own color and parenthesized model; null without a color. */
function nameBesideColor({ name, color, model }: Colored): string | null {
  const own = color && plain(color);
  if (!own) return null;
  const code = model && plain(model);
  const text = code
    ? plain(plain(name).replace(`(${code})`, "")).replaceAll(" ,", ",")
    : plain(name);
  const escaped = escapeRegExp(own);
  const parts = text.split(
    new RegExp(String.raw`(?<![\p{L}\p{N}])${escaped}(?![\p{L}\p{N}])`, "u"),
  );
  // A color stated twice may also name the item, as in "Orange Oil, Orange".
  return parts.length === 2 ? plain(parts.join(" * ")) : null;
}

/**
 * The model's groups, with Products whose names differ only in their own color
 * always together. The model sometimes leaves one of them out; nothing in
 * those names could make it another item.
 */
export function joinColorTwins(
  groups: readonly (readonly ProductId[])[],
  products: readonly Colored[],
): ProductId[][] {
  const twins = new Map<string, Colored[]>();
  for (const product of products) {
    const rest = nameBesideColor(product);
    if (rest) twins.set(rest, [...(twins.get(rest) ?? []), product]);
  }
  let joined = groups.map((group) => [...group]);
  for (const set of twins.values()) {
    const colors = new Set(set.map(({ color }) => plain(color ?? "")));
    if (colors.size < 2) continue;
    const ids = set.map(({ id }) => id);
    const touched = joined.filter((group) =>
      group.some((id) => ids.includes(id)),
    );
    joined = [
      ...joined.filter((group) => !touched.includes(group)),
      [...new Set([...touched.flat(), ...ids])],
    ];
  }
  return joined;
}

/** The model's split, kept only where it is unambiguous. */
export function cleanSplit(
  groups: readonly (readonly number[])[],
  ids: readonly ProductId[],
): ProductId[][] {
  const seen = new Map<number, number>();
  for (const group of groups)
    for (const item of new Set(group))
      seen.set(item, (seen.get(item) ?? 0) + 1);
  return groups
    .map((group) =>
      [...new Set(group)].flatMap((item) => {
        const id = ids[item - 1];
        return id && seen.get(item) === 1 ? [id] : [];
      }),
    )
    .filter((group) => group.length > 1);
}

/**
 * Settle Products into groups after corrections. Products held together move
 * as one unit into the group of the Product the correction pointed at. Where a
 * veto separates two units, the held one stays, then the one that did not ask
 * to be kept apart. `keep` names a unit that must not be the one to leave.
 */
function settleGroups(
  split: readonly (readonly ProductId[])[],
  corrections: GroupCorrections,
  keep?: ProductId,
): ProductId[][] {
  const live = new Set(split.flat().filter((id) => !corrections.none.has(id)));
  const unitOf = new Map<ProductId, readonly ProductId[]>();
  for (const id of live) {
    if (unitOf.has(id)) continue;
    const unit = [
      ...heldWith(corrections, id, (other) => live.has(other)),
    ].sort();
    for (const member of unit) unitOf.set(member, unit);
  }
  const anchor = (unit: readonly ProductId[]) =>
    unit.find((id) => !corrections.assigned.has(id)) ?? unit[0];
  const objections = (
    unit: readonly ProductId[],
    group: readonly (readonly ProductId[])[],
  ) =>
    group
      .flat()
      .filter((other) =>
        unit.some((id) => corrections.vetoed.get(id)?.has(other)),
      ).length;
  return split
    .flatMap((group) => {
      const units = [...new Set(group.map((id) => unitOf.get(id)))].flatMap(
        (unit) => (unit && group.includes(anchor(unit)!) ? [unit] : []),
      );
      const order = [...units].sort(
        (a, b) =>
          Number(b.includes(keep!)) - Number(a.includes(keep!)) ||
          Number(b.length > 1) - Number(a.length > 1) ||
          objections(a, units) - objections(b, units) ||
          (a[0]! < b[0]! ? -1 : 1),
      );
      const kept: (readonly ProductId[])[] = [];
      const apart: ProductId[][] = [];
      for (const unit of order)
        if (
          kept
            .flat()
            .some((other) =>
              unit.some((id) => vetoBetween(corrections, id, other)),
            )
        )
          apart.push([...unit]);
        else kept.push(unit);
      return [kept.flat().sort(), ...apart];
    })
    .filter((group) => group.length > 1);
}

/** One candidate set's groups; every other Product in it is ungrouped. */
export function settleSet(
  ids: readonly ProductId[],
  groups: readonly (readonly ProductId[])[],
  corrections: GroupCorrections,
): ProductId[][] {
  const grouped = new Set(groups.flat());
  return settleGroups(
    [...groups, ...ids.filter((id) => !grouped.has(id)).map((id) => [id])],
    corrections,
  );
}

/**
 * Each group's key. The group most of a key's holders are in keeps it, so an
 * unchanged group is not rewritten, but only when nobody of the brand outside
 * these groups holds that key (`heldElsewhere`). Any other group gets a new
 * random key, so a key never comes to name a different group.
 */
export function keysForSplit(
  groups: readonly (readonly ProductId[])[],
  current: ReadonlyMap<ProductId, string>,
  heldElsewhere: ReadonlySet<string> = new Set(),
): Map<ProductId, string> {
  const claims = groups
    .flatMap((group, index) => {
      const votes = new Map<string, number>();
      for (const id of group) {
        const key = current.get(id);
        if (key && !heldElsewhere.has(key))
          votes.set(key, (votes.get(key) ?? 0) + 1);
      }
      return [...votes].map(([key, count]) => ({ index, key, count }));
    })
    .sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1));
  const keys = new Map<number, string>();
  const claimed = new Set<string>();
  for (const { index, key } of claims) {
    if (keys.has(index) || claimed.has(key)) continue;
    keys.set(index, key);
    claimed.add(key);
  }
  return new Map(
    groups.flatMap((group, index) => {
      const key = keys.get(index) ?? crypto.randomUUID();
      return group.map((id) => [id, key] as const);
    }),
  );
}

/**
 * Settle what a correction decides about one Product: everyone it is held
 * with ends together, and the groups any of them were in are settled around
 * that. Returns the key, or null, of every Product in those groups.
 */
export function settleAround(
  id: ProductId,
  corrections: GroupCorrections,
  current: ReadonlyMap<ProductId, string>,
  keep?: ProductId,
): Map<ProductId, string | null> {
  const held = [...heldWith(corrections, id)];
  const touched = new Set(held.flatMap((member) => current.get(member) ?? []));
  const groups = [
    ...[...touched].map((key) =>
      [...current].flatMap(([member, own]) => (own === key ? [member] : [])),
    ),
    ...held.filter((member) => !current.has(member)).map((member) => [member]),
  ];
  const keys = keysForSplit(settleGroups(groups, corrections, keep), current);
  return new Map(
    groups.flat().map((member) => [member, keys.get(member) ?? null]),
  );
}

/**
 * Where one new or renamed Product goes. Only its own membership moves:
 * `null` leaves it ungrouped, a key joins that group, and `peers` start a new
 * group with Products that have none.
 */
export function placeOne(
  id: ProductId,
  answerGroup: readonly ProductId[],
  candidates: ReadonlySet<ProductId>,
  current: ReadonlyMap<ProductId, string>,
  corrections: GroupCorrections,
): { key: string } | { peers: ProductId[] } | null {
  const peers = answerGroup.filter(
    (other) =>
      other !== id &&
      !corrections.none.has(other) &&
      !vetoBetween(corrections, id, other) &&
      // Never start a group with part of what a correction holds together.
      (current.has(other) || heldWith(corrections, other).size === 1),
  );
  const keys = new Set(peers.flatMap((peer) => current.get(peer) ?? []));
  if (keys.size > 1) {
    const own = current.get(id);
    return own && keys.has(own) ? { key: own } : null;
  }
  const [key] = keys;
  if (key) {
    const members = [...current].flatMap(([member, held]) =>
      held === key && member !== id ? [member] : [],
    );
    if (members.some((member) => vetoBetween(corrections, id, member)))
      return null;
    // Agreeing with a minority of the group it was shown is not sure enough.
    const shown = members.filter((member) => candidates.has(member));
    const agreed = shown.filter((member) => peers.includes(member));
    return agreed.length * 2 >= shown.length ? { key } : null;
  }
  const group = settleGroups([[id, ...peers]], corrections, id).find(
    (settled) => settled.includes(id),
  );
  return group ? { peers: group.filter((other) => other !== id) } : null;
}
