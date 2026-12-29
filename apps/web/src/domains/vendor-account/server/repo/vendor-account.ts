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
import type {
  SetVendorAccountOwnerDefaultInput,
  VendorAccountOwnerDefaultUndo,
} from "@cubby/schemas/inventory-ownership";
import { runStatus } from "@cubby/schemas/run-fields";
import { ACTIVE_RUN_STATUSES } from "@cubby/schemas/values/client-constants";
import { and, count, eq, inArray, max, sql } from "drizzle-orm";

import {
  vendorAccountRepositoryReadSchema,
  vendorAccountSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.vendorAccount.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import { vendorAccountLabelSql } from "~/server/db/computed/vendor-account-label";
import { unwrapDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ledgerParty,
  purchase,
  run,
  utilityBill,
  vendorAccount,
} from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { patchEntityRows } from "~/server/entity-kernel/repo/entity-patch";
import {
  type MutationReceipt,
  readMutationById,
} from "~/server/entity-kernel/repo/mutation-writer";
import { defineMutationWriter } from "~/server/entity-kernel/repo/repository";
import {
  asActor,
  defineRepository,
} from "~/server/entity-kernel/repo/repository";
import { createEntityReader } from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { recordChange } from "~/server/generic/changes/repo/change";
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
    // `UtilityBill_account_statement_uidx`: one bill per account and date.
    const [shared] = await tx
      .select({ date: utilityBill.statementDate })
      .from(utilityBill)
      .where(inArray(utilityBill.vendorAccountId, [survivor.id, account.id]))
      .groupBy(utilityBill.statementDate)
      .having(sql`count(*) > 1`)
      .limit(1);
    if (shared)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Vendor accounts ${survivor.shortcode} and ${account.shortcode} both have a utility bill dated ${shared.date}; correct one before merging their vendors.`,
      );
    await applyMergePolicy(tx, {
      entity: "vendorAccount",
      keepId: parseEntityId("vendorAccount", survivor.id),
      loserIds: [parseEntityId("vendorAccount", account.id)],
      liveOnly: false,
    });
    const inventoryOwnerDefaultEnabled =
      survivor.inventoryOwnerDefaultEnabled &&
      account.inventoryOwnerDefaultEnabled;
    const standingMailPurchaser =
      survivor.standingMailPurchaser || account.standingMailPurchaser;
    const survivorChanges = {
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
      })
      .where(eq(vendorAccount.id, survivor.id));
    survivors.set(account.ledgerPartyId, {
      ...survivor,
      inventoryOwnerDefaultEnabled,
      standingMailPurchaser,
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
  ) => readMutationById(reader.getByID, db, receipt.entityId),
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
  ) => readMutationById(reader.getByID, db, receipt.entityId),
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
      ...refs,
    };
    await withTransaction(db, async (tx) => {
      if (refs.vendorId) {
        const [current] = await tx
          .select({ id: vendorAccount.id, vendorId: vendorAccount.vendorId })
          .from(vendorAccount)
          .where(and(eq(vendorAccount.id, id), notDeleted(vendorAccount)))
          .for("update")
          .limit(1);
        if (current && current.vendorId !== refs.vendorId) {
          const [attachedPurchase] = await tx
            .select({ id: purchase.id })
            .from(purchase)
            .where(and(eq(purchase.vendorAccountId, id), notDeleted(purchase)))
            .limit(1);
          if (attachedPurchase) {
            throw createAppError(
              "CONSTRAINT_VIOLATION",
              "Cannot change VendorAccount vendor while live Purchases reference this account. Move or clear vendorAccountId on those Purchases first.",
            );
          }
          const [attachedBillPayment] = await tx
            .select({ id: utilityBill.id })
            .from(utilityBill)
            .innerJoin(purchase, eq(utilityBill.purchaseId, purchase.id))
            .where(
              and(
                eq(utilityBill.vendorAccountId, id),
                notDeleted(purchase),
                sql`${purchase.vendorId} IS DISTINCT FROM ${refs.vendorId}`,
              ),
            )
            .limit(1);
          if (attachedBillPayment) {
            throw createAppError(
              "CONSTRAINT_VIOLATION",
              "Cannot change VendorAccount vendor while a live UtilityBill links to a Purchase from another vendor. Move or clear that bill payment first.",
            );
          }
        }
      }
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

export async function setVendorAccountOwnerDefault(
  db: Database,
  input: SetVendorAccountOwnerDefaultInput,
  actor: ActorContext,
): Promise<{ message: string; undo: VendorAccountOwnerDefaultUndo | null }> {
  const id = await resolveOrThrow(db, "vendorAccount", input.vendorAccountId);
  return await withTransaction(db, async (tx) => {
    const [current] = await tx
      .select({
        id: vendorAccount.id,
        enabled: vendorAccount.inventoryOwnerDefaultEnabled,
        partyShortcode: ledgerParty.shortcode,
        updatedAt: vendorAccount.updatedAt,
        displayName: vendorAccountLabelSql,
      })
      .from(vendorAccount)
      .innerJoin(ledgerParty, eq(ledgerParty.id, vendorAccount.ledgerPartyId))
      .where(and(eq(vendorAccount.id, id), notDeleted(vendorAccount)))
      .for("update", { of: vendorAccount })
      .limit(1);
    if (!current) {
      throw createAppError(
        "VENDOR_ACCOUNT_NOT_FOUND",
        `Vendor account not found: ${input.vendorAccountId}`,
      );
    }
    const label = current.displayName?.trim() || input.vendorAccountId;
    if (
      current.enabled !== input.expectedEnabled ||
      current.partyShortcode !== input.expectedLedgerPartyId ||
      (input.expectedUpdatedAt !== undefined &&
        current.updatedAt.toISOString() !== input.expectedUpdatedAt)
    ) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        input.expectedUpdatedAt !== undefined
          ? `${label} changed since then, so undo was skipped.`
          : `${label} changed since you looked. Refresh and try again.`,
      );
    }
    if (current.enabled === input.enabled) {
      return {
        message: input.enabled
          ? `Already defaulting owner from ${label}`
          : `Already stopped defaulting owner from ${label}`,
        undo: null,
      };
    }
    await patchEntityRows(
      tx,
      actor,
      {
        entity: "vendorAccount",
        table: vendorAccount,
        fields: entityFieldModels.vendorAccount.audit,
      },
      [id],
      { inventoryOwnerDefaultEnabled: input.enabled },
    );
    const [after] = await tx
      .select({ updatedAt: vendorAccount.updatedAt })
      .from(vendorAccount)
      .where(eq(vendorAccount.id, id))
      .limit(1);
    await recordChange(tx, {
      kind: "source",
      categories: ["vendorAccount", "inventory", "product"],
    });
    const isUndo = input.expectedUpdatedAt !== undefined;
    return {
      message: input.enabled
        ? `Now defaulting owner from ${label}`
        : `Stopped defaulting owner from ${label}`,
      undo:
        !isUndo && after
          ? {
              vendorAccountId: input.vendorAccountId,
              enabled: !input.enabled,
              expectedEnabled: input.enabled,
              expectedLedgerPartyId: input.expectedLedgerPartyId,
              expectedUpdatedAt: after.updatedAt.toISOString(),
            }
          : null,
    };
  });
}

export const vendorAccountRepository = defineRepository("vendorAccount", {
  schemas: vendorAccountSchemaBindings,
  scaffold: vendorAccountScaffold,
  create: asActor(createVendorAccount.read),
  update: asActor(updateVendorAccount.read),
});
