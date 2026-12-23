import type { DoSqlOut } from "@cubby/schemas/maintenance";
import {
  providerGateProvider,
  type ProviderGateState,
} from "@cubby/schemas/provider-gate";

import { repairImageDimensions } from "~/domains/image/server/service/image-dimension-repair.service";
import { classifyImageProvenance } from "~/domains/image/server/service/image-provenance-classify.service";
import { backfillImageSearchDocuments } from "~/domains/image/server/service/image-search-backfill.service";
import { maintenanceContract } from "~/domains/maintenance/maintenance.contract";
import { convergeProductIdentity } from "~/domains/maintenance/server/operations/converge-product-identity";
import {
  groupProducts,
  undoProductGroups,
} from "~/domains/maintenance/server/operations/group-products";
import {
  layoutCatalog,
  undoCatalogLayout,
} from "~/domains/maintenance/server/operations/layout-catalog";
import { repairReferentialLiveness } from "~/domains/maintenance/server/operations/repair-referential-liveness";
import {
  launchMaintenanceRun,
  readMaintenanceStatus,
} from "~/domains/maintenance/server/service/maintenance.service";
import { recoverMailTracking } from "~/domains/purchase-import/server/operations/recover-mail-tracking";
import { requireMemberControl } from "~/domains/run/server/repo/agent-capabilities";
import { getCoordinatorHostEnv, getRuntimeInfo } from "~/server/cf-env";
import type { DurableSqlOperation } from "~/server/durable-sql-rpc";
import { createAppError } from "~/server/errors/app-error";
import { requestDerivedRebuild } from "~/server/generic/derived/repo/rebuild";
import { externalAccountStub } from "~/server/generic/external-account/client";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { isDirectMember } from "~/server/lib/member-actor";
import {
  clearCronProviderGate,
  getCronGateStub,
} from "~/server/machinery/cron-gate/client";
import type { CronGateProviderState } from "~/server/machinery/cron-gate/rpc";
import { createLogger } from "~/server/observability/log";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";
import { enqueueBackgroundJob } from "~/server/worker/background-jobs";

export const maintenanceHandlers = implementOperationDomain(
  maintenanceContract,
  {
    run: (context) =>
      launchMaintenanceRun(context.db, context.actorContext, "manual"),
    status: (context) => readMaintenanceStatus(context.db),
    runtime: async () => getRuntimeInfo(),
    refreshQuality: async (context, input) => {
      if (
        !isDirectMember(context.actorContext) ||
        !(await context.currentParty())
      )
        throw createAppError(
          "HOUSEHOLD_MEMBER_REQUIRED",
          "Refreshing quality requires a household member’s own session.",
        );
      return {
        queued: await enqueueBackgroundJob({
          version: 4,
          kind:
            input.target === "conversions"
              ? "derived_conversions"
              : "derived_quality",
        }),
      };
    },
    rebuildDerived: (context) => requestDerivedRebuild(context.db),
    repairImageDimensions: (context, input) =>
      repairImageDimensions(context.db, input),
    classifyImageProvenance: (context, input) =>
      classifyImageProvenance(context.db, input, context.actorContext),
    backfillImageSearch: (context) => backfillImageSearchDocuments(context.db),
    recoverMailTracking: (context, input) =>
      recoverMailTracking(context.db, context.actorContext, input),
    convergeProductIdentity: (context, input) =>
      convergeProductIdentity(context.db, context.actorContext, input),
    groupProducts: (context, input) =>
      groupProducts(context.db, context.actorContext, input),
    undoProductGroups: (context, input) =>
      undoProductGroups(context.db, context.actorContext, input),
    layoutCatalog: (context, input) =>
      layoutCatalog(context.db, context.actorContext, input),
    undoCatalogLayout: (context, input) =>
      undoCatalogLayout(context.db, context.actorContext, input),
    repairReferentialLiveness: (context, input) =>
      repairReferentialLiveness(context.db, context.actorContext, input),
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
    clearProviderGate: async (context, input) => {
      requireMemberControl(context.actorContext);
      const provider = providerGateProvider.safeParse(
        input.gateKey.split(":", 1)[0],
      );
      if (!provider.success)
        throw createAppError(
          "PROVIDER_GATE_KEY_INVALID",
          `Invalid provider gate key "${input.gateKey}"; expected <provider>:<scope>.`,
        );
      if (provider.data === "shop" || provider.data === "parcel") {
        // Member provider accounts hold their own gate: `<provider>:<member shortcode>`.
        const scope = input.gateKey.slice(provider.data.length + 1);
        const partyId = await resolveOrThrow(context.db, "ledgerParty", scope);
        const account = externalAccountStub(provider.data, partyId);
        if (!account)
          throw createAppError(
            "PROVIDER_GATE_KEY_INVALID",
            `No ${provider.data} account storage for "${input.gateKey}".`,
          );
        await account.clearRateLimit();
        return account.providerGateState({
          provider: provider.data,
          gateKey: input.gateKey,
          label: input.gateKey,
        });
      }
      const state = await clearCronProviderGate(
        getCronGateStub(),
        input.gateKey,
      );
      return providerGateStateOf(input.gateKey, provider.data, state);
    },
  },
);

/** Projects a cleared `CronGateDO` provider row onto the contract's gate state. */
function providerGateStateOf(
  gateKey: string,
  provider: ProviderGateState["provider"],
  state: CronGateProviderState | null,
): ProviderGateState {
  return {
    gateKey,
    provider,
    label: gateKey,
    connected: true,
    status: state?.status ?? "open",
    blockedUntil:
      state?.blockedUntilMs == null
        ? null
        : new Date(state.blockedUntilMs).toISOString(),
    streak: state?.streak ?? 0,
    upstream429Count: state?.upstream429Count ?? 0,
    localDeferralCount: 0,
    lastErrorDetail: null,
    waitingRunCount: 0,
    updatedAt: state ? new Date(state.updatedAtMs).toISOString() : null,
  };
}

const doSqlLog = createLogger("maintenance.do-sql");

function validateMcpDoName(
  binding: DoSqlOut["binding"],
  name: string,
): string | null {
  if (
    binding === "PURCHASE_IMPORT_RUN" &&
    !/^import-run:[A-Za-z0-9_-]{1,120}$/u.test(name)
  ) {
    return "PURCHASE_IMPORT_RUN expects name formatted as import-run:<runId>.";
  }
  return null;
}

async function executeDoSql(
  binding: DoSqlOut["binding"],
  name: string,
  operation: DurableSqlOperation,
): Promise<DoSqlOut> {
  const nameError = validateMcpDoName(binding, name);
  if (nameError) {
    return {
      ok: false,
      binding,
      name,
      columns: [],
      rows: [],
      rowsRead: 0,
      rowsWritten: 0,
      truncated: false,
      error: nameError,
    };
  }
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
