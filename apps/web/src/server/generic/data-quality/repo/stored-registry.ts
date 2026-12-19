import type {
  DataCheck,
  DataCheckOf,
  ScoredEntity,
} from "@cubby/schemas/data-quality";
import type { EntityQualityCheckState } from "@cubby/schemas/data-quality-shape";
import type { SQL } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import type {
  RelatedQualityLinks,
  ScoredTable,
} from "~/server/generic/data-quality/repo/registry";

import type { QualityCheck } from "./builders";

export interface PurchaseVisibility {
  includes: (id: SQL) => SQL;
  expense: (purchaseId: SQL, bookingCode: SQL) => SQL;
  hasPrice: (id: SQL) => SQL;
}

type QualityRecord = { id: string; shortcode: string };
export type QualityEvaluation = QualityRecord & {
  checks: Readonly<Partial<Record<DataCheck, EntityQualityCheckState>>>;
};

export type StoredQualityEntries = {
  [E in ScoredEntity]: StoredEntityChecks<E, ScoredTable>;
};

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
  liveChecks?(
    table: T,
    visible?: PurchaseVisibility,
  ): Partial<Record<DataCheck, SQL<EntityQualityCheckState>>>;
  prepareRelated?(): Promise<void>;
  related?: RelatedQualityLinks;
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
  checks: { readonly [C in DataCheckOf<E>]: QualityCheck<R> };
  liveChecks?(
    table: T,
    visible?: PurchaseVisibility,
  ): Partial<Record<DataCheck, SQL<EntityQualityCheckState>>>;
  prepareRelated?(): Promise<void>;
  related?: RelatedQualityLinks;
}): StoredEntityChecks<E, T> {
  return {
    entity: entry.entity,
    table: entry.table,
    rulesVersion: entry.rulesVersion,
    liveChecks: entry.liveChecks,
    prepareRelated: entry.prepareRelated,
    related: entry.related,
    evaluate: async (db, ids) =>
      (await entry.load(db, ids)).map((record) => ({
        id: record.id,
        shortcode: record.shortcode,
        checks: Object.fromEntries(
          Object.entries<QualityCheck<R>>(entry.checks).map(([key, check]) => [
            key,
            check(record),
          ]),
        ),
      })),
  };
}
