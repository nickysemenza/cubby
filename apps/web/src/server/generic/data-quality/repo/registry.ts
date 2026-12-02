import type { ScoredEntity } from "@cubby/schemas/data-quality";
import { isNull, sql, type AnyColumn, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

/** The columns every scored table exposes to the generic SQL and hydration. */
export type ScoredTable = PgTable & {
  id: AnyColumn;
  shortcode: AnyColumn;
  deletedAt?: AnyColumn;
};

/** Immutable records have no tombstone column. */
export const liveQualityRow = (t: ScoredTable): SQL =>
  t.deletedAt ? isNull(t.deletedAt) : sql`TRUE`;

/** Statement-local evidence explicitly requested by a caller. */
export type QualityReadContext = {
  /** Unsupported fields return undefined to retain their canonical scalar read. */
  readonly derivedValue?: (
    field: string,
    entityId: AnyColumn,
  ) => SQL | undefined;
};

/** Return live (ownerId, relatedId) pairs from the records carrying the link. */
export type RelatedQualityLinks = Partial<
  Record<
    ScoredEntity,
    {
      pairs: (requested: (ownerId: SQL) => SQL) => SQL;
      detailOnly?: boolean;
    }
  >
>;
