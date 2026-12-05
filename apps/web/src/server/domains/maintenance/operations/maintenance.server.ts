import type { DoSqlOut } from "@cubby/schemas/maintenance";
import { createLogger } from "@cubby/worker-tracing";

import { maintenanceContract } from "~/contracts/maintenance.contract";
import { getCoordinatorHostEnv, getRuntimeInfo } from "~/server/cf-env";
import { repairImageDimensions } from "~/server/domains/image/service/image-dimension-repair.service";
import { classifyImageProvenance } from "~/server/domains/image/service/image-provenance-classify.service";
import { backfillImageSearchDocuments } from "~/server/domains/image/service/image-search-backfill.service";
import {
  launchMaintenanceRun,
  readMaintenanceStatus,
} from "~/server/domains/maintenance/service/maintenance.service";
import { requireMemberControl } from "~/server/domains/run/repo/agent-capabilities";
import type { DurableSqlOperation } from "~/server/durable-sql-rpc";
import { requestDerivedRebuild } from "~/server/generic/derived/repo/rebuild";
import { wakeAfterCommit } from "~/server/kernel/wake";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const maintenanceHandlers = implementOperationDomain(
  maintenanceContract,
  {
    run: (context) =>
      launchMaintenanceRun(context.db, context.actorContext, "manual"),
    status: (context) => readMaintenanceStatus(context.db),
    runtime: async () => getRuntimeInfo(),
    rebuildDerived: async (context) => {
      const receipt = await requestDerivedRebuild(context.db);
      await wakeAfterCommit(context.db);
      return receipt;
    },
    repairImageDimensions: (context, input) =>
      repairImageDimensions(context.db, input),
    classifyImageProvenance: (context, input) =>
      classifyImageProvenance(context.db, input, context.actorContext),
    backfillImageSearch: (context, input) =>
      backfillImageSearchDocuments(context.db, input),
    doSqlRead: async (context, input): Promise<DoSqlOut> => {
      requireMemberControl(context.actorContext);
      return executeDoSql(
        input.binding,
        input.name,
        input.sql
          ? {
              kind: "query",
              sql: input.sql,
              params: input.params ?? [],
              write: false,
            }
          : { kind: "schema" },
      );
    },
    doSqlWrite: async (context, input): Promise<DoSqlOut> => {
      requireMemberControl(context.actorContext);
      doSqlLog.warn("operator_do_sql_write", {
        userId: context.auth.userId,
        binding: input.binding,
        name: input.name,
      });
      return executeDoSql(input.binding, input.name, {
        kind: "query",
        sql: input.sql,
        params: input.params ?? [],
        write: true,
      });
    },
  },
);

const doSqlLog = createLogger("maintenance.do-sql");

async function executeDoSql(
  binding: DoSqlOut["binding"],
  name: string,
  operation: DurableSqlOperation,
): Promise<DoSqlOut> {
  const cfEnv = getCoordinatorHostEnv();
  const namespace = cfEnv?.[binding];
  if (!namespace) {
    return {
      ok: false,
      binding,
      name,
      columns: [],
      rows: [],
      rowsRead: 0,
      rowsWritten: 0,
      truncated: false,
      error: `Durable Object binding ${binding} is unavailable in this runtime.`,
    };
  }
  const result = await namespace.getByName(name).operatorSql(operation);
  if (!result.ok) {
    return {
      ok: false,
      binding,
      name,
      columns: [],
      rows: [],
      rowsRead: 0,
      rowsWritten: 0,
      truncated: false,
      error: result.error,
    };
  }
  return {
    ok: true,
    binding,
    name,
    columns: result.columns,
    rows: result.rows,
    rowsRead: result.rowsRead,
    rowsWritten: result.rowsWritten,
    truncated: result.truncated,
    error: null,
  };
}
