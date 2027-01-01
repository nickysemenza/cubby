import { and, sql, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { recordScope } from "./work-declarations";
import {
  selectWorkCandidates,
  type WorkCandidateColumns,
  type WorkCte,
  type WorkScope,
  type WorkSource,
} from "./work-source";

type RecordSource = Pick<
  WorkSource,
  "id" | "family" | "inputLabel" | "outcomeCheck"
> & {
  entity: NonNullable<WorkSource["entity"]>;
  executor: Exclude<WorkSource["executor"], "dynamic">;
  reason: string;
  read: (scope: WorkScope) => {
    from: PgTable | SQL;
    eligible: SQL | undefined;
    columns: Pick<WorkCandidateColumns, "name" | "date" | "amount" | "key"> & {
      id: SQL;
      /** Says more of a row than the source's own reason. */
      reason?: SQL;
    } & ({ shared: true } | { owners: SQL; exclusiveOwner?: SQL });
    ctes?: readonly WorkCte[];
  };
};

/** Set-based record gaps use the same candidates for causes, pages and record links. */
export const recordWorkSource = ({
  read,
  reason,
  ...declaration
}: RecordSource): WorkSource => ({
  ...declaration,
  link: { kind: "record" },
  preserveReason: true,
  setBased: true,
  reasons: [{ key: declaration.id, label: declaration.inputLabel ?? reason }],
  candidates: async (db, scope) => {
    const { from, eligible, columns, ctes } = read(scope);
    return {
      ctes,
      query: selectWorkCandidates(db, declaration, {
        ...columns,
        owners: "owners" in columns ? columns.owners : sql`ARRAY[]::uuid[]`,
        entity: declaration.entity,
        reason: columns.reason ?? reason,
        reasonKeys: [declaration.id],
      })
        .from(from)
        .where(and(eligible, recordScope(scope, columns.id))),
    };
  },
});
