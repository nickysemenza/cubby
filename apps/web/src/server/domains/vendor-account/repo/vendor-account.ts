import type { ActorContext } from "@cubby/schemas/context";
import {
  type VendorAccountCreateInput,
  type VendorAccountUpdateData,
} from "@cubby/schemas/entities/vendorAccount";
import { vendorAccountRawOut as rawVendorAccountOut } from "@cubby/schemas/entity-contracts/vendorAccount";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type {
  VendorAccountId,
  VendorAccountShortcode,
  VendorId,
} from "@cubby/schemas/identifiers";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { runStatus } from "@cubby/schemas/run-fields";
import { ACTIVE_RUN_STATUSES } from "@cubby/shared/client-constants";
import { and, count, eq, inArray, max, sql } from "drizzle-orm";

import {
  vendorAccountRepositoryReadSchema,
  vendorAccountSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.vendorAccount.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import { vendorAccountLabelSql } from "~/server/db/computed/vendor-account-label";
import { unwrapDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ledgerParty, purchase, run, vendorAccount } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { patchEntityRows } from "~/server/entity-kernel/repo/entity-patch";
import {
  type MutationReceipt,
  defineMutationWriter,
} from "~/server/entity-kernel/repo/repository";
import {
  asActor,
  defineRepository,
} from "~/server/entity-kernel/repo/repository";
import { createEntityReader } from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import { DECLARED_EDGE_MERGE_POLICIES } from "~/server/generated/declared-edges.gen";
import { DECLARED_EDGE_DELETE_POLICIES } from "~/server/generated/declared-edges.gen";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { listScaffold } from "~/server/generic/list/repo/list";
import { finalizeMerge } from "~/server/generic/merge/repo/core";
import { applyMergePolicy } from "~/server/generic/removal/repo/dispositions";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

const completedRun = sqlEnumConstant(runStatus, runStatus.enum.completed);

/**
 * A Vendor merge's `fold-member-accounts`: each loser account moves to the
 * keeper, or, when the keeper already has an account for that member, folds
 * into it (references re-pointed, duplicate retired).
 */
export async function foldVendorAccountsInto(
  tx: DrizzleTransaction,
  args: {
    keepVendorId: VendorId;
    loserVendorIds: readonly VendorId[];
    actor: ActorContext;
  },
): Promise<{ moved: number; folded: number }> {
  const accounts = await tx
    .select()
    .from(vendorAccount)
    .where(
      and(
        inArray(vendorAccount.vendorId, [
          args.keepVendorId,
          ...args.loserVendorIds,
        ]),
        notDeleted(vendorAccount),
      ),
    )
    .orderBy(vendorAccount.createdAt)
    .for("update");
  const survivors = new Map(
    accounts
      .filter((account) => account.vendorId === args.keepVendorId)
      .map((account) => [account.ledgerPartyId, account]),
  );
  let moved = 0;
  let folded = 0;
  for (const account of accounts) {
    if (account.vendorId === args.keepVendorId) continue;
    const survivor = survivors.get(account.ledgerPartyId);
    if (!survivor) {
      await tx
        .update(vendorAccount)
        .set({ vendorId: args.keepVendorId })
        .where(eq(vendorAccount.id, account.id));
      await logAuditEntry(tx, args.actor, {
        entityKind: "vendorAccount",
        entityId: account.id,
        action: "update",
        changes: {
          vendorId: { from: account.vendorId, to: args.keepVendorId },
        },
      });
      survivors.set(account.ledgerPartyId, {
        ...account,
        vendorId: args.keepVendorId,
      });
      moved++;
      continue;
    }
    // `Run_one_active_vendor_account_key`: one live Run per account.
    const active = await tx
      .select({ vendorAccountId: run.vendorAccountId })
      .from(run)
      .where(
        and(
          inArray(run.vendorAccountId, [survivor.id, account.id]),
          inArray(run.status, [...ACTIVE_RUN_STATUSES]),
        ),
      );
    if (new Set(active.map((row) => row.vendorAccountId)).size > 1)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Both vendor accounts ${survivor.shortcode} and ${account.shortcode} have an active import Run; finish or stop one before merging their vendors.`,
      );
    await applyMergePolicy(tx, {
      entity: "vendorAccount",
      policy: DECLARED_EDGE_MERGE_POLICIES.vendorAccount,
      keepId: parseEntityId("vendorAccount", survivor.id),
      loserIds: [parseEntityId("vendorAccount", account.id)],
      liveOnly: false,
    });
    const inventoryOwnerDefaultEnabled =
      survivor.inventoryOwnerDefaultEnabled ||
      account.inventoryOwnerDefaultEnabled;
    const standingMailPurchaser =
      survivor.standingMailPurchaser || account.standingMailPurchaser;
    // The survivor's own browser decisions win; it adopts the merged
    // account's only where it inherited.
    const browserOverrides = {
      browserPassiveCaptureOverride:
        survivor.browserPassiveCaptureOverride ??
        account.browserPassiveCaptureOverride,
      browserQuietBackfillOverride:
        survivor.browserQuietBackfillOverride ??
        account.browserQuietBackfillOverride,
      browserBackgroundFetchOverride:
        survivor.browserBackgroundFetchOverride ??
        account.browserBackgroundFetchOverride,
    };
    const browserChanges = Object.fromEntries(
      (
        Object.keys(browserOverrides) as (keyof typeof browserOverrides)[]
      ).flatMap((key) =>
        browserOverrides[key] === survivor[key]
          ? []
          : [[key, { from: survivor[key], to: browserOverrides[key] }]],
      ),
    );
    const survivorChanges = {
      ...browserChanges,
      ...(standingMailPurchaser !== survivor.standingMailPurchaser
        ? {
            standingMailPurchaser: {
              from: survivor.standingMailPurchaser,
              to: standingMailPurchaser,
            },
          }
        : {}),
      mergedFrom: { from: null, to: [account.id] },
      ...(inventoryOwnerDefaultEnabled !== survivor.inventoryOwnerDefaultEnabled
        ? {
            inventoryOwnerDefaultEnabled: {
              from: survivor.inventoryOwnerDefaultEnabled,
              to: inventoryOwnerDefaultEnabled,
            },
          }
        : {}),
    };
    await tx
      .update(vendorAccount)
      .set({
        inventoryOwnerDefaultEnabled,
        standingMailPurchaser,
        ...browserOverrides,
      })
      .where(eq(vendorAccount.id, survivor.id));
    survivors.set(account.ledgerPartyId, {
      ...survivor,
      inventoryOwnerDefaultEnabled,
      standingMailPurchaser,
      ...browserOverrides,
    });
    await finalizeMerge(tx, {
      entity: "vendorAccount",
      table: vendorAccount,
      keepId: parseEntityId("vendorAccount", survivor.id),
      loserIds: [parseEntityId("vendorAccount", account.id)],
      removal: "soft",
      actor: args.actor,
      survivorChanges,
    });
    folded++;
  }
  return { moved, folded };
}

/**
 * When each account last ran and last finished a run, read from Run (served by
 * `Run_vendorAccount_started_idx`) rather than stored on the account, so the
 * two can never disagree with the run history they summarize.
 */
const loadVendorAccountRunActivity = async (
  db: Database | DrizzleTransaction,
  ids: readonly VendorAccountId[],
) => {
  const activity = new Map<
    VendorAccountId,
    { lastRunAt: Date | null; lastSuccessAt: Date | null }
  >();
  if (ids.length === 0) return activity;
  const rows = await unwrapDb(db)
    .select({
      vendorAccountId: run.vendorAccountId,
      lastRunAt: max(run.startedAt),
      lastSuccessAt:
        sql<Date | null>`max(${run.endedAt}) FILTER (WHERE ${run.status} = ${completedRun})`.mapWith(
          run.endedAt,
        ),
    })
    .from(run)
    .where(inArray(run.vendorAccountId, [...ids]))
    .groupBy(run.vendorAccountId);
  for (const row of rows) {
    if (row.vendorAccountId === null) continue;
    activity.set(parseEntityId("vendorAccount", row.vendorAccountId), {
      lastRunAt: row.lastRunAt,
      lastSuccessAt: row.lastSuccessAt,
    });
  }
  return activity;
};

// `lastRunAt` and `displayName` are computed, not columns.
export const vendorAccountScaffold = listScaffold(
  "vendorAccount",
  vendorAccount,
  {
    readSchema: vendorAccountRepositoryReadSchema,
    derived: {
      displayName: { sql: vendorAccountLabelSql, nulls: "high" },
      lastRunAt: sql`(SELECT max(r."startedAt") FROM "Run" r WHERE r."vendorAccountId" = ${vendorAccount.id})`,
    },
    // includes-deleted: both FKs are required, so a tombstoned vendor or party
    // still names the account's scope rather than failing the read.
    read: {
      title: vendorAccountLabelSql,
      references: {
        vendorId: { kind: "lookup", missing: "error", includeDeleted: true },
        ledgerPartyId: {
          kind: "lookup",
          missing: "error",
          includeDeleted: true,
        },
      },
      bindings: (bind) => {
        const activity = bind.batch(({ db, rows }) =>
          loadVendorAccountRunActivity(
            db,
            rows.map((row) => row.id),
          ),
        );
        const counts = bind.batch(async ({ db, rows }) => {
          const values = await unwrapDb(db)
            .select({ accountId: purchase.vendorAccountId, count: count() })
            .from(purchase)
            .where(
              and(
                inArray(
                  purchase.vendorAccountId,
                  rows.map((row) => row.id),
                ),
                notDeleted(purchase),
              ),
            )
            .groupBy(purchase.vendorAccountId);
          return new Map(values.map((row) => [row.accountId, row.count]));
        });
        return [
          activity.fields(
            rawVendorAccountOut.pick({ lastRunAt: true, lastSuccessAt: true }),
            (row, loaded) => ({
              lastRunAt: loaded.get(row.id)?.lastRunAt ?? null,
              lastSuccessAt: loaded.get(row.id)?.lastSuccessAt ?? null,
            }),
          ),
          counts.fields(
            rawVendorAccountOut.pick({ purchaseCount: true }),
            (row, loaded) => ({ purchaseCount: loaded.get(row.id) ?? 0 }),
          ),
        ];
      },
    },
  },
);

type VendorAccountReferencePatch = {
  vendorId?: ReturnType<typeof parseEntityId<"vendor">>;
  ledgerPartyId?: ReturnType<typeof parseEntityId<"ledgerParty">>;
};

const reader = createEntityReader({
  entity: "vendorAccount",
  scaffold: vendorAccountScaffold,
  output: rawVendorAccountOut,
});

/** One live Vendor Account by public code, or null. */
export const readVendorAccount = reader.getByShortcode;

async function resolveReferences(
  db: Database | DrizzleTransaction,
  data: Pick<VendorAccountCreateInput, "vendorId" | "ledgerPartyId">,
) {
  return {
    vendorId: await resolveOrThrow(db, "vendor", data.vendorId),
    ledgerPartyId: await resolveMemberParty(db, data.ledgerPartyId),
  };
}

async function resolveMemberParty(
  db: Database | DrizzleTransaction,
  shortcode: VendorAccountCreateInput["ledgerPartyId"],
) {
  const ledgerPartyId = await resolveOrThrow(db, "ledgerParty", shortcode);
  const [party] = await unwrapDb(db)
    .select({ kind: ledgerParty.kind })
    .from(ledgerParty)
    .where(and(eq(ledgerParty.id, ledgerPartyId), notDeleted(ledgerParty)))
    .limit(1);
  if (party?.kind !== "member") {
    throw new Error("Vendor accounts must belong to a member ledger party");
  }
  return ledgerPartyId;
}

export const createVendorAccount = defineMutationWriter({
  entity: "vendorAccount",
  read: async (
    receipt: MutationReceipt<"vendorAccount">,
    db: Database,
    _data: VendorAccountCreateInput,
    _actor: ActorContext,
  ) => ({
    output: await reader.getByID(db, receipt.entityId),
    entityId: receipt.entityId,
  }),
  write: async (
    readOutput,
    db: Database,
    data: VendorAccountCreateInput,
    actor: ActorContext,
  ) => {
    const id = await withTransaction(db, async (tx) => {
      const refs = await resolveReferences(tx, data);
      const row = await insertWithShortcode(tx, "vendorAccount", {
        ...refs,
        inventoryOwnerDefaultEnabled: data.inventoryOwnerDefaultEnabled,
        standingMailPurchaser: data.standingMailPurchaser,
        browserPassiveCaptureOverride:
          data.browserPassiveCaptureOverride ?? null,
        browserQuietBackfillOverride: data.browserQuietBackfillOverride ?? null,
        browserBackgroundFetchOverride:
          data.browserBackgroundFetchOverride ?? null,
      });
      await logAuditEntry(tx, actor, {
        entityKind: "vendorAccount",
        entityId: row.id,
        action: "create",
      });
      return parseEntityId("vendorAccount", row.id);
    });
    return readOutput({ entityId: id });
  },
});

export const updateVendorAccount = defineMutationWriter({
  entity: "vendorAccount",
  read: async (
    receipt: MutationReceipt<"vendorAccount">,
    db: Database,
    _shortcode: VendorAccountShortcode,
    _data: VendorAccountUpdateData,
    _actor: ActorContext,
  ) => ({
    output: await reader.getByID(db, receipt.entityId),
    entityId: receipt.entityId,
  }),
  write: async (
    readOutput,
    db: Database,
    shortcode: VendorAccountShortcode,
    data: VendorAccountUpdateData,
    actor: ActorContext,
  ) => {
    const id = await resolveOrThrow(db, "vendorAccount", shortcode);
    const refs: VendorAccountReferencePatch = {};
    if (data.vendorId) {
      refs.vendorId = await resolveOrThrow(db, "vendor", data.vendorId);
    }
    if (data.ledgerPartyId) {
      refs.ledgerPartyId = await resolveMemberParty(db, data.ledgerPartyId);
    }
    const patch = {
      inventoryOwnerDefaultEnabled: data.inventoryOwnerDefaultEnabled,
      standingMailPurchaser: data.standingMailPurchaser,
      // Null resets an override to the member's Browser Companion default.
      browserPassiveCaptureOverride: data.browserPassiveCaptureOverride,
      browserQuietBackfillOverride: data.browserQuietBackfillOverride,
      browserBackgroundFetchOverride: data.browserBackgroundFetchOverride,
      ...refs,
    };
    await withTransaction(db, async (tx) => {
      await patchEntityRows(
        tx,
        actor,
        {
          entity: "vendorAccount",
          table: vendorAccount,
          fields: entityFieldModels.vendorAccount.audit,
        },
        [id],
        patch,
      );
    });
    return readOutput({ entityId: id });
  },
});

export const vendorAccountRepository = defineRepository("vendorAccount", {
  schemas: vendorAccountSchemaBindings,
  lifecycle: { delete: DECLARED_EDGE_DELETE_POLICIES.vendorAccount },
  scaffold: vendorAccountScaffold,
  create: asActor(createVendorAccount),
  update: asActor(updateVendorAccount),
});
