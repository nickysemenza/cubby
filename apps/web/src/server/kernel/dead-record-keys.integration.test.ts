import { moneyToMinor } from "@cubby/shared";
import { eq, inArray, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import {
  DECLARED_EDGE_DELETE_HOOKS,
  DECLARED_EDGE_DELETE_POLICIES,
} from "~/server/db/generated/declared-edges.gen";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { recordKey } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { seedBankTransaction } from "~/server/domains/financial-transaction/repo/bank.fixtures";
import {
  deleteVendors,
  mergeVendors,
} from "~/server/domains/vendor/repo/vendor";
import { findRecordKeyLivenessViolations } from "~/server/generic/problems/repo/detectors-integrity";
import { deleteByPolicy } from "~/server/generic/removal/repo/dispositions";

import { settleDeadRecordKeys } from "./dead-record-keys";
import { loadProductionKernel } from "./production-loader";

describe("RecordKeys on removed records", () => {
  const ctx = withTestDb();

  const ownKey = (row: {
    scopeKind: string;
    scopeKey: string;
    entity: string;
    naturalKey: string;
    entityId: string;
  }) => getDb(ctx.db).insert(recordKey).values(row);
  const keysOn = (ids: string[]) =>
    getDb(ctx.db)
      .select()
      .from(recordKey)
      .where(inArray(recordKey.entityId, ids));

  async function syntheticTransaction() {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic gift card",
      identity: { kind: "stored_value" },
      ledgerPartyId: member.id,
    });
    return seedBankTransaction(ctx.db, {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(12.34),
      transactionDate: null,
      postedDate: "2026-11-02",
      merchant: "Synthetic Store",
    });
  }

  it("moves another scope's key onto the survivor of a member Vendor merge", async () => {
    const keeper = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic kept Vendor",
    });
    const loser = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic absorbed Vendor",
    });
    const scopeKey = crypto.randomUUID();
    await ownKey({
      scopeKind: "purchaseEvent",
      scopeKey,
      entity: "vendor",
      naturalKey: "vendor:synthetic",
      entityId: loser.id,
    });

    await mergeVendors(
      ctx.db,
      { keepId: keeper.shortcode, mergeIds: [loser.shortcode] },
      ctx.actor,
    );

    const [key] = await getDb(ctx.db)
      .select()
      .from(recordKey)
      .where(eq(recordKey.scopeKey, scopeKey));
    expect(key).toMatchObject({
      entityId: keeper.id,
      mergedAt: expect.any(Date),
      rejectedAt: null,
    });
    expect(await findRecordKeyLivenessViolations(ctx.db)).toEqual([]);
  });

  it("rejects another scope's key on a member-deleted Vendor", async () => {
    const removed = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic deleted Vendor",
    });
    await ownKey({
      scopeKind: "purchaseEvent",
      scopeKey: crypto.randomUUID(),
      entity: "vendor",
      naturalKey: "vendor:synthetic-deleted",
      entityId: removed.id,
    });

    await deleteVendors(ctx.db, [removed.shortcode], ctx.actor);

    expect(await keysOn([removed.id])).toEqual([
      expect.objectContaining({
        entityId: removed.id,
        rejectedAt: expect.any(Date),
        mergedAt: null,
      }),
    ]);
    expect(await findRecordKeyLivenessViolations(ctx.db)).toEqual([]);
  });

  it("rejects the bankEvent key of a member-deleted FinancialTransaction", async () => {
    const transaction = await syntheticTransaction();
    await ownKey({
      scopeKind: "bankEvent",
      scopeKey: crypto.randomUUID(),
      entity: "financialTransaction",
      naturalKey: `legacy:${transaction.id}`,
      entityId: transaction.id,
    });

    await deleteByPolicy(ctx.db, {
      entity: "financialTransaction",
      policy: DECLARED_EDGE_DELETE_POLICIES.financialTransaction,
      ids: [transaction.id],
      actor: ctx.actor,
      ...DECLARED_EDGE_DELETE_HOOKS.financialTransaction,
    });

    // Its own manual bankEvent key and the legacy key both stop writing it.
    expect(await keysOn([transaction.id])).toEqual([
      expect.objectContaining({ rejectedAt: expect.any(Date), mergedAt: null }),
      expect.objectContaining({ rejectedAt: expect.any(Date), mergedAt: null }),
    ]);
    expect(await findRecordKeyLivenessViolations(ctx.db)).toEqual([]);
  });

  it("settles keys already left active on removed records, once", async () => {
    const keeper = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic surviving Vendor",
    });
    const merged = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic merged Vendor",
    });
    const transaction = await syntheticTransaction();
    // The pre-fix state: removals that left every other scope's key active.
    const q = repositoryQueries(ctx.db);
    await q.execute(sql`
      UPDATE "Vendor" SET "deletedAt" = now() WHERE id = ${merged.id}::uuid`);
    await q.execute(sql`
      UPDATE "Entity" SET "deletedAt" = now(), "mergedIntoId" = ${keeper.id}::uuid
      WHERE id = ${merged.id}::uuid`);
    await q.execute(sql`
      UPDATE "FinancialTransaction" SET "deletedAt" = now() WHERE id = ${transaction.id}::uuid`);
    await q.execute(sql`
      UPDATE "Entity" SET "deletedAt" = now() WHERE id = ${transaction.id}::uuid`);
    for (const scopeKey of [crypto.randomUUID(), crypto.randomUUID()])
      await ownKey({
        scopeKind: "purchaseEvent",
        scopeKey,
        entity: "vendor",
        naturalKey: "vendor:synthetic-merged",
        entityId: merged.id,
      });
    await ownKey({
      scopeKind: "bankEvent",
      scopeKey: crypto.randomUUID(),
      entity: "financialTransaction",
      naturalKey: `legacy:${transaction.id}`,
      entityId: transaction.id,
    });
    // Two Vendor keys, and the transaction's manual and legacy keys.
    const violations = await findRecordKeyLivenessViolations(ctx.db);
    expect(violations).toHaveLength(4);
    // A deleted target keeps its shortcode, so each finding names its record.
    expect(
      violations
        .filter((violation) => violation.entity === "vendor")
        .map((violation) => violation.entityHandle),
    ).toEqual([merged.shortcode, merged.shortcode]);
    expect(violations.every((violation) => violation.entityHandle)).toBe(true);

    const { registry } = await loadProductionKernel();
    const sweep = () =>
      withTransactionDatabase(ctx.db, (tx) =>
        settleDeadRecordKeys(tx, registry, { limit: 50 }),
      );
    expect(await sweep()).toBe(4);

    expect(await findRecordKeyLivenessViolations(ctx.db)).toEqual([]);
    expect(await keysOn([keeper.id, merged.id])).toEqual([
      expect.objectContaining({
        entityId: keeper.id,
        mergedAt: expect.any(Date),
        rejectedAt: null,
      }),
      expect.objectContaining({
        entityId: keeper.id,
        mergedAt: expect.any(Date),
        rejectedAt: null,
      }),
    ]);
    expect(await keysOn([transaction.id])).toEqual([
      expect.objectContaining({ rejectedAt: expect.any(Date), mergedAt: null }),
      expect.objectContaining({ rejectedAt: expect.any(Date), mergedAt: null }),
    ]);
    expect(await sweep()).toBe(0);
  });
});
