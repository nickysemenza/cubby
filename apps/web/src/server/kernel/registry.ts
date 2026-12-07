/**
 * The registry built from the explicit module list, and the build-time
 * checks of section 2. `validateKernelGraph` runs when a registry is built,
 * and the registry unit test builds the production registry, so a module that
 * breaks a rule fails CI before it can run.
 */
import type { MachineryCapability } from "@cubby/schemas/kernel/capability";
import type { KernelLane } from "@cubby/schemas/kernel/machinery";
import { getTableColumns, getTableName } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";

import { evidenceBinding } from "~/server/db/kernel-schema";
import type { OwnedColumn } from "~/server/db/owned-columns";

import {
  type AskKind,
  type ColumnRef,
  type DomainModule,
  type EvidenceKind,
  type NeedsYouOfferProvider,
  type Pass,
  type Reconciler,
  type ReadIndex,
} from "./define";
import { entityGateLane, type GateLane } from "./gate";

const BINDINGS = getTableName(evidenceBinding);

/**
 * The kernel-owned binding table. Its rows apply through the binding path,
 * with ownership partitioned by evidence kind for a specialized writer.
 */
export const bindingWrites: ColumnRef = {
  table: evidenceBinding,
  name: BINDINGS,
  columns: ["eventKey"],
  entity: null,
};

export function bindingWritesFor(evidence: EvidenceKind): ColumnRef {
  return {
    ...bindingWrites,
    name: `${BINDINGS}:${evidence.kind}`,
    bindingKind: evidence.kind,
  };
}

export const isBindingWrite = (ref: ColumnRef) => ref.table === evidenceBinding;

/** The household write gate a reconciler's publication takes. */
export const reconcilerGate = (
  reconciler: Pick<Reconciler, "lane" | "writeGate">,
): GateLane => reconciler.writeGate ?? reconciler.lane;

/**
 * Derive the write gate lane for an Ask's Answer publication and invalidation.
 * Explicit declarations win; otherwise any money or mail reconciler declaring
 * the Ask pins it to that lane so its invalidations serialize with its readers.
 */
export function askGateLane(
  registry: KernelRegistry,
  kind: Pick<AskKind, "feature" | "producer" | "gateLane">,
): GateLane {
  if (kind.gateLane) return kind.gateLane;
  let sawMail = false;
  let sawCatalog = false;
  for (const reconciler of registry.reconcilers.values()) {
    if (!reconciler.asks.some((ask) => ask.feature === kind.feature)) continue;
    const gate = reconcilerGate(reconciler);
    if (gate === "mail") sawMail = true;
    else if (gate === "money") return "money";
    else sawCatalog = true;
  }
  if (sawMail) return "mail";
  if (sawCatalog) return "catalog";
  if (kind.producer === "image") {
    return "media";
  }
  if (kind.producer === "embedding") {
    return "catalog";
  }
  return "money";
}

export class KernelGraphError extends Error {
  override name = "KernelGraphError";
}

export type KernelRegistry = {
  readonly fencedIdentityKinds: ReadonlySet<string>;
  readonly indexes: ReadonlyMap<string, readonly ReadIndex[]>;
  readonly modules: readonly DomainModule[];
  readonly evidence: ReadonlyMap<string, EvidenceKind>;
  readonly asks: ReadonlyMap<string, AskKind>;
  readonly reconcilers: ReadonlyMap<string, Reconciler>;
  readonly passes: ReadonlyMap<string, Pass>;
  readonly machinery: ReadonlyMap<string, MachineryCapability>;
  readonly needsYouOffers: readonly NeedsYouOfferProvider[];
  laneOf(kind: string): KernelLane;
  /** Kinds this kind must not run ahead of, transitively, in its lane. */
  upstream(kind: string): readonly string[];
  /** Claim order within a lane: upstream kinds first. */
  rank(kind: string): number;
  /** Tables some reconciler's `discover` reads by row key. */
  readonly discoveryTables: ReadonlySet<string>;
  /** Reconcilers that read `table`, with the columns each reads. */
  readers(
    table: string,
  ): readonly { scope: string; columns: readonly string[] }[];
};

const unique = <T>(
  items: readonly T[],
  name: (item: T) => string,
  what: string,
): Map<string, T> => {
  const map = new Map<string, T>();
  for (const item of items) {
    const key = name(item);
    if (map.has(key)) throw new KernelGraphError(`Duplicate ${what} "${key}"`);
    map.set(key, item);
  }
  return map;
};

const column = (table: string, name: string) => `${table}.${name}`;

/** Columns each reconciler reads, as `table.column`; `*` covers a whole table. */
function readColumns(reconciler: Reconciler): Set<string> {
  const read = new Set<string>();
  for (const ref of reconciler.reads) {
    if (ref.type === "table") {
      if (!ref.history)
        for (const name of ref.columns) read.add(column(ref.name, name));
    } else if (ref.type === "evidence")
      read.add(column(getTableName(ref.evidence.table), "*"));
    else read.add(column(BINDINGS, "eventKey"));
  }
  return read;
}

/**
 * Section 2's rules: one writer per column, a `fields` scope never claims a
 * column another reconciler owns, and no read-write cycle between scope kinds.
 */
export function validateKernelGraph(reconcilers: readonly Reconciler[]): void {
  const owners = new Map<string, string>();
  for (const reconciler of reconcilers)
    for (const ref of reconciler.writes)
      for (const name of ref.columns) {
        const key = column(ref.name, name);
        const owner = owners.get(key);
        if (owner && owner !== reconciler.scope)
          throw new KernelGraphError(
            owner === "fields" || reconciler.scope === "fields"
              ? `The fields scope claims ${key}, which ${owner === "fields" ? reconciler.scope : owner} owns`
              : `Reconcilers ${owner} and ${reconciler.scope} both write ${key}`,
          );
        owners.set(key, reconciler.scope);
      }
  for (const reader of reconcilers)
    for (const ref of reader.reads) {
      if (ref.type !== "table" || !ref.history) continue;
      if (
        reader.lane !== "catalog" ||
        reconcilers.some(
          (writer) =>
            writer.lane !== "money" &&
            writer.writes.some(
              (target) =>
                target.name === ref.name &&
                target.columns.some((name) => ref.columns.includes(name)),
            ),
        )
      )
        throw new KernelGraphError(
          "Committed history sources must be Catalog reads of money columns",
        );
    }
  const edges = new Map<string, Set<string>>();
  for (const reader of reconcilers) {
    const read = readColumns(reader);
    for (const writer of reconcilers) {
      if (writer.scope === reader.scope) continue;
      const feeds = writer.writes.some((ref) =>
        ref.columns.some(
          (name) =>
            read.has(column(ref.name, name)) || read.has(column(ref.name, "*")),
        ),
      );
      if (!feeds) continue;
      const next = edges.get(writer.scope) ?? new Set<string>();
      next.add(reader.scope);
      edges.set(writer.scope, next);
    }
  }
  const state = new Map<string, "open" | "closed">();
  const path: string[] = [];
  const visit = (scope: string) => {
    if (state.get(scope) === "closed") return;
    if (state.get(scope) === "open") {
      const cycle = [...path.slice(path.indexOf(scope)), scope];
      throw new KernelGraphError(
        `Read-write cycle between scope kinds: ${cycle.join(" → ")}`,
      );
    }
    state.set(scope, "open");
    path.push(scope);
    for (const next of edges.get(scope) ?? []) visit(next);
    path.pop();
    state.set(scope, "closed");
  };
  for (const reconciler of reconcilers) visit(reconciler.scope);
}

/**
 * Every money-lane write target declares how a held rewrite is reviewed, each
 * declared column is one the target writes, and an entity whose money a
 * reconciler writes takes the money gate for its own CRUD. The production
 * kernel runs this when it loads, so a new money column or entity is
 * classified where it is written instead of guessed from its name.
 */
export function validateReviewDeclarations(
  reconcilers: readonly Reconciler[],
): void {
  for (const reconciler of reconcilers)
    for (const target of reconciler.writes) {
      if (isBindingWrite(target)) continue;
      const review = target.review;
      if (!review) {
        if (reconciler.lane === "money")
          throw new KernelGraphError(
            `Money-lane target ${reconciler.scope} → ${target.name} declares no review columns`,
          );
        continue;
      }
      const written = new Set([
        ...target.columns,
        ...(target.createOnly ?? []),
      ]);
      for (const name of [...review.money, ...review.ownership])
        if (!written.has(name))
          throw new KernelGraphError(
            `${reconciler.scope} reviews ${target.name}.${name}, which it does not write`,
          );
      if (
        target.entity &&
        (review.money.length || review.moneyRecord) &&
        entityGateLane(target.entity) !== "money"
      )
        throw new KernelGraphError(
          `${target.entity} carries money written by ${reconciler.scope} but its CRUD skips the money gate`,
        );
    }
}

/** A dependency on an entire reconciled table turns a write into household-wide replay. */
export function validateKernelReadKeys(
  reconcilers: readonly Reconciler[],
  keys: Iterable<string>,
): void {
  const written = new Set(
    reconcilers.flatMap((reconciler) =>
      reconciler.writes.map((target) => `table:${target.name}`),
    ),
  );
  for (const key of keys)
    if (written.has(key))
      throw new KernelGraphError(
        `Table-wide dependency on reconciled table ${key}`,
      );
}

/** Every column a registered reconciler owns, for the write boundary. */
export function ownedColumns(registry: KernelRegistry): OwnedColumn[] {
  return [...registry.reconcilers.values()].flatMap((reconciler) =>
    reconciler.writes
      .filter((ref) => !isBindingWrite(ref))
      .flatMap((ref) => {
        const columns = getTableColumns(ref.table);
        const schema = getTableConfig(ref.table).schema ?? null;
        return ref.columns.map((name) => ({
          schema,
          table: ref.name,
          column: columns[name]?.name ?? name,
          scope: reconciler.scope,
        }));
      }),
  );
}

export function buildRegistry(
  modules: readonly DomainModule[],
): KernelRegistry {
  unique(modules, (module) => module.name, "kernel module");
  const reconcilers = unique(
    modules.flatMap((module) => module.reconcilers),
    (reconciler) => reconciler.scope,
    "scope kind",
  );
  for (const reconciler of reconcilers.values())
    for (const upstream of reconciler.after)
      if (!reconcilers.has(upstream))
        throw new KernelGraphError(
          `Scope kind ${reconciler.scope} runs after unknown kind ${upstream}`,
        );
  validateKernelGraph([...reconcilers.values()]);

  const upstreamOf = new Map<string, string[]>();
  const upstream = (kind: string, seen = new Set<string>()): string[] => {
    const cached = upstreamOf.get(kind);
    if (cached) return cached;
    if (seen.has(kind))
      throw new KernelGraphError(`Scheduling cycle through ${kind}`);
    seen.add(kind);
    const reconciler = reconcilers.get(kind);
    const direct = (reconciler?.after ?? []).filter(
      (other) => reconcilers.get(other)?.lane === reconciler?.lane,
    );
    const all = [
      ...new Set(direct.flatMap((other) => [other, ...upstream(other, seen)])),
    ];
    upstreamOf.set(kind, all);
    return all;
  };
  const rankOf = new Map<string, number>();
  const rank = (kind: string): number => {
    const cached = rankOf.get(kind);
    if (cached !== undefined) return cached;
    const after = reconcilers.get(kind)?.after ?? [];
    const value = after.length ? 1 + Math.max(...after.map(rank)) : 0;
    rankOf.set(kind, value);
    return value;
  };
  const readersByTable = new Map<
    string,
    { scope: string; columns: string[] }[]
  >();
  for (const reconciler of reconcilers.values())
    for (const ref of reconciler.reads) {
      if (ref.type !== "table") continue;
      const list = readersByTable.get(ref.name) ?? [];
      list.push({ scope: reconciler.scope, columns: [...ref.columns] });
      readersByTable.set(ref.name, list);
    }

  const indexes = new Map<string, ReadIndex[]>();
  for (const reconciler of reconcilers.values())
    for (const ref of reconciler.reads) {
      if (ref.type !== "table") continue;
      const known = indexes.get(ref.name) ?? [];
      for (const index of ref.indexes ?? [])
        if (!known.some((item) => item.name === index.name)) known.push(index);
      indexes.set(ref.name, known);
    }
  return {
    fencedIdentityKinds: new Set(
      [...reconcilers.values()].flatMap(
        (reconciler) => reconciler.identityKinds ?? [],
      ),
    ),
    indexes,
    modules,
    evidence: unique(
      modules.flatMap((module) => module.evidence),
      (evidence) => evidence.kind,
      "evidence kind",
    ),
    asks: unique(
      modules.flatMap((module) => module.asks),
      (kind) => kind.feature,
      "ask feature",
    ),
    reconcilers,
    passes: unique(
      modules.flatMap((module) => module.passes),
      (pass) => pass.name,
      "pass",
    ),
    machinery: unique(
      modules.flatMap((module) => module.machinery),
      (capability) => capability.entity,
      "machinery capability",
    ),
    needsYouOffers: modules.flatMap((module) => module.needsYouOffers),
    laneOf(kind) {
      const reconciler = reconcilers.get(kind);
      if (!reconciler) throw new KernelGraphError(`Unknown scope kind ${kind}`);
      return reconciler.lane;
    },
    upstream: (kind) => upstream(kind),
    rank,
    readers: (table) => readersByTable.get(table) ?? [],
    discoveryTables: new Set(
      [...reconcilers.values()].flatMap((reconciler) =>
        (reconciler.discoversFrom ?? []).map((table) => getTableName(table)),
      ),
    ),
  };
}
