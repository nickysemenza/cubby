import type {
  DataCheck,
  DataCheckOf,
  ScoredEntity,
} from "@cubby/schemas/data-quality";
import type { EntityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import type { QualityRuleSegment } from "@cubby/schemas/quality-rubric";
import type { SQL } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import type {
  RelatedQualityLinks,
  ScoredTable,
} from "~/server/generic/data-quality/repo/registry";

import {
  describeCondition,
  evaluateRule,
  holds,
  type FactLabels,
  type QualityRule,
} from "./rules";

export interface PurchaseVisibility {
  includes: (id: SQL) => SQL;
  expense: (purchaseId: SQL, bookingCode: SQL) => SQL;
  hasPrice: (id: SQL) => SQL;
}

type QualityRuleWording = {
  key: DataCheck;
  /** Null: the check applies to every record of its type. */
  when: QualityRuleSegment[] | null;
  pass: QualityRuleSegment[];
};

type QualityRecord = { id: string; shortcode: string };
export type QualityEvaluation = QualityRecord & {
  checks: Readonly<Partial<Record<DataCheck, EntityQualityCheckState>>>;
};

export type StoredQualityEntries = {
  [E in ScoredEntity]: StoredEntityChecks<E, ScoredTable>;
};

export type QualityDirtyPredicate = (dirtyAlias: string) => SQL;

/** One scored entity's versioned, batch-loaded TypeScript evaluator. */
export interface StoredEntityChecks<
  E extends ScoredEntity,
  T extends ScoredTable,
> {
  entity: E;
  table: T;
  rulesVersion: number;
  evaluate(
    db: Database | DrizzleTransaction,
    ids: readonly string[],
  ): Promise<QualityEvaluation[]>;
  /** Every check's rule in words. */
  describe(): QualityRuleWording[];
  /** The same wording with each fact's result on one record; null if gone. */
  explain(
    db: Database | DrizzleTransaction,
    id: string,
  ): Promise<QualityRuleWording[] | null>;
  liveChecks?(
    table: T,
    visible?: PurchaseVisibility,
  ): Partial<Record<DataCheck, SQL<EntityQualityCheckState>>>;
  /** Compact JSONB overlay SQL for snapshot reads; defaults to `liveChecks`. */
  liveChecksOverlay?(table: T): SQL;
  prepareRelated?(): Promise<void>;
  related?: RelatedQualityLinks;
  /**
   * Physical SQL column names per captured table whose `op = 'update'` changes
   * can affect this evaluator's output. Every column read by `load` (including
   * helpers) must be listed; `INSERT`, `DELETE`, `columns IS NULL`, and broad
   * dirty markers always invalidate regardless of this list.
   */
  watchedColumns?: Readonly<Record<string, readonly string[]>>;
  /**
   * Sound per-table SQL predicates over a `DerivedDirtyTarget` row alias
   * returning `true` iff the dirty target can affect this evaluator.
   */
  dirtyPredicates?: Readonly<Record<string, QualityDirtyPredicate>>;
}

/** A loader owns all source reads for its ID page; functions only inspect its records. */
export function defineStoredEntityChecks<
  E extends ScoredEntity,
  T extends ScoredTable,
  R extends QualityRecord,
>(entry: {
  entity: E;
  table: T;
  rulesVersion: number;
  load(db: Database | DrizzleTransaction, ids: readonly string[]): Promise<R[]>;
  checks: { readonly [C in DataCheckOf<E>]: QualityRule<NoInfer<R>> };
  /** Wording for record facts whose name does not read as one. */
  facts?: FactLabels<NoInfer<R>>;
  liveChecks?(
    table: T,
    visible?: PurchaseVisibility,
  ): Partial<Record<DataCheck, SQL<EntityQualityCheckState>>>;
  liveChecksOverlay?(table: T): SQL;
  prepareRelated?(): Promise<void>;
  related?: RelatedQualityLinks;
  watchedColumns?: Readonly<Record<string, readonly string[]>>;
  dirtyPredicates?: Readonly<Record<string, QualityDirtyPredicate>>;
}): StoredEntityChecks<E, T> {
  const wording = (record?: R): QualityRuleWording[] =>
    Object.entries<QualityRule<R>>(entry.checks).map(([key, rule]) => ({
      // SAFETY: `checks` is keyed by exactly this entity's checks.
      key: key as DataCheckOf<E>,
      when: rule.when
        ? describeCondition(rule.when, entry.facts, record)
        : null,
      // A pass condition may rely on `when`, so it has no result without it.
      pass: describeCondition(
        rule.pass,
        entry.facts,
        record && (!rule.when || holds(rule.when, record)) ? record : undefined,
      ),
    }));
  return {
    entity: entry.entity,
    table: entry.table,
    rulesVersion: entry.rulesVersion,
    liveChecks: entry.liveChecks,
    liveChecksOverlay: entry.liveChecksOverlay,
    prepareRelated: entry.prepareRelated,
    related: entry.related,
    watchedColumns: entry.watchedColumns,
    dirtyPredicates: entry.dirtyPredicates,
    evaluate: async (db, ids) =>
      (await entry.load(db, ids)).map((record) => ({
        id: record.id,
        shortcode: record.shortcode,
        checks: Object.fromEntries(
          Object.entries<QualityRule<R>>(entry.checks).map(([key, rule]) => [
            key,
            evaluateRule(rule, record),
          ]),
        ),
      })),
    describe: () => wording(),
    explain: async (db, id) => {
      const [record] = await entry.load(db, [id]);
      return record ? wording(record) : null;
    },
  };
}
