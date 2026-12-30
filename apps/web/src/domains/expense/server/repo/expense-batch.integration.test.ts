import { parseShortcodeFor, type ExpenseId } from "@cubby/schemas/identifiers";
import { ledgerSourceClaimInput } from "@cubby/schemas/ledger-transfer-fields";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { buildKernelContext } from "tooling/scenarios/context";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { unwrapDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  auditLog,
  decision,
  expense,
  expenseAttribution,
  expenseContribution,
  expenseShare,
  ledgerSourceClaim,
  product,
} from "~/server/db/schema";
import { decisionCurrentState } from "~/server/db/tables/field-provenance";
import {
  executeEntity,
  executeEntityUpdates,
} from "~/server/entity-kernel/execute";
import { requireActor } from "~/server/http/request-context";
import { createMcpServer } from "~/server/mcp/server";
import { callMcpTool } from "~/server/testing/mcp-test-utils";
import { createTestRequestContext } from "~/server/testing/request-context";

import { updateExpenses } from "./crud";
import { memberHoldsProductLink } from "./product-link-hold";

async function snapshot(db: Database, ids: ExpenseId[], timestamps = false) {
  const q = unwrapDb(db);
  const withoutTimestamps = <T extends { updatedAt: Date }>(rows: T[]) =>
    timestamps ? rows : rows.map(({ updatedAt: _updatedAt, ...row }) => row);
  return {
    rows: withoutTimestamps(
      await q
        .select()
        .from(expense)
        .where(inArray(expense.id, ids))
        .orderBy(expense.id),
    ),
    decisions: await q
      .select({
        subject: decision.subject,
        field: decision.field,
        kind: decision.kind,
        channel: decision.channel,
        value: decision.value,
        actorKind: decision.actorKind,
        actorId: decision.actorId,
      })
      .from(decision)
      .where(
        inArray(
          decision.subject,
          ids.map((id) => `expense:${id}`),
        ),
      )
      .orderBy(decision.subject, decision.field, decision.at, decision.id),
    audits: (
      await q
        .select({
          entityId: auditLog.entityId,
          action: auditLog.action,
          changes: auditLog.changes,
          userId: auditLog.userId,
          channel: auditLog.channel,
        })
        .from(auditLog)
        .where(inArray(auditLog.entityId, ids))
        .orderBy(auditLog.entityId, auditLog.action, auditLog.changes)
    ).map(({ changes, ...entry }) => ({
      ...entry,
      // Each run makes its own source-claim timestamps.
      changes: timestamps
        ? changes
        : JSON.stringify(changes, (key, value) =>
            key === "createdAt" || key === "updatedAt" ? undefined : value,
          ),
    })),
    claims: await q
      .select({
        expenseId: ledgerSourceClaim.expenseId,
        source: ledgerSourceClaim.source,
        key: ledgerSourceClaim.sourceKey,
        targetAmount: ledgerSourceClaim.targetAmountMinor,
        decision: ledgerSourceClaim.reconciliationDecision,
        evidence: ledgerSourceClaim.normalizedEvidence,
      })
      .from(ledgerSourceClaim)
      .where(inArray(ledgerSourceClaim.expenseId, ids))
      .orderBy(ledgerSourceClaim.expenseId, ledgerSourceClaim.sourceKey),
    roles: await q
      .select({
        expenseId: expenseAttribution.expenseId,
        role: expenseAttribution.role,
        party: expenseAttribution.ledgerPartyId,
        weight: expenseAttribution.weight,
      })
      .from(expenseAttribution)
      .where(inArray(expenseAttribution.expenseId, ids))
      .orderBy(
        expenseAttribution.expenseId,
        expenseAttribution.role,
        expenseAttribution.ledgerPartyId,
      ),
    shares: withoutTimestamps(
      await q
        .select()
        .from(expenseShare)
        .where(inArray(expenseShare.expenseId, ids))
        .orderBy(expenseShare.expenseId, expenseShare.rowKey),
    ),
    contributions: withoutTimestamps(
      await q
        .select()
        .from(expenseContribution)
        .where(inArray(expenseContribution.expenseId, ids))
        .orderBy(
          expenseContribution.expenseId,
          expenseContribution.role,
          expenseContribution.allocationKey,
        ),
    ),
  };
}

const claim = ledgerSourceClaimInput.parse({
  source: "synthetic-provider",
  providerId: "synthetic-expense-batch-row",
  normalizedEvidence: {
    amount: 10,
    occurredOn: "2026-01-05",
    description: "Synthetic",
    context: null,
    disambiguator: null,
  },
  reconciliation: { decision: "amounts_match" },
});

describe("Expense batch saves", () => {
  const ctx = withTestDb();
  const line = (name: string) =>
    createRepoEntity(ctx, "expense", {
      name,
      trade: "other",
      date: "2026-01-05",
      cost: 10,
    });

  it("records one field-bearing creation for an Expense", async () => {
    const created = await line("Synthetic supplies");
    const entries = await unwrapDb(ctx.db)
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(inArray(auditLog.entityId, [created.entityId]));
    expect(entries).toHaveLength(1);
    expect(entries[0]?.changes?.cost?.to).toBe("1000");
  });

  it("restores an unlinked principal's ledger fields and retains the member's unlink hold", async () => {
    const { output, entityId } = await createRepoEntity(ctx, "expense", {
      name: "Synthetic counter item",
      lineKind: "principal",
      trade: "other",
      date: "2026-01-05",
      cost: 10,
    });
    const linked = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic counter product",
    });
    const kernel = buildKernelContext(ctx.db, ctx.actor.userId);
    const id = output.id;
    const db = unwrapDb(ctx.db);
    const held = async () =>
      (
        await db
          .select({ held: memberHoldsProductLink })
          .from(expense)
          .where(eq(expense.id, entityId))
      )[0]?.held;
    const before = await snapshot(ctx.db, [entityId]);
    expect(await held()).toBe(false);

    await executeEntity(kernel, {
      action: "update",
      entity: "expense",
      id,
      data: { productId: linked.shortcode, productQuantity: 2 },
    });
    expect((await snapshot(ctx.db, [entityId])).rows[0]).toMatchObject({
      productId: linked.id,
      productQuantity: 2,
      productQuantityUnit: null,
    });
    expect(await held()).toBe(false);

    await executeEntity(kernel, {
      action: "update",
      entity: "expense",
      id,
      data: { productId: null, productQuantity: null },
    });
    const after = await snapshot(ctx.db, [entityId]);
    expect(after.rows).toEqual(before.rows);
    expect(after.claims).toEqual(before.claims);
    expect(after.roles).toEqual(before.roles);
    expect(after.shares).toEqual(before.shares);
    expect(after.contributions).toEqual(before.contributions);
    expect(after.audits.length).toBe(before.audits.length + 2);
    expect(after.decisions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: "productId",
          kind: "none",
          actorKind: "member",
        }),
        expect.objectContaining({
          field: "productQuantity",
          kind: "none",
          actorKind: "member",
        }),
      ]),
    );
    expect(await held()).toBe(true);
    const principal = requireActor(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    for (const field of ["productId", "productQuantity"]) {
      const result = await callMcpTool(
        createMcpServer(),
        "field_authority",
        {
          action: "apply",
          input: { operationAction: "release", entity: "expense", id, field },
        },
        principal,
      );
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(
        `expense.${field} is not a suggested field`,
      );
    }
    expect(await held()).toBe(true);
    expect(await snapshot(ctx.db, [entityId])).toEqual(after);
  });

  it("audits a unit backfill and its explicit inverse, and clears a stale unit on a quantity change", async () => {
    const linked = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic weighed product",
    });
    const { output, entityId } = await createRepoEntity(ctx, "expense", {
      name: "Synthetic weighed line",
      lineKind: "principal",
      trade: "other",
      date: "2026-01-05",
      cost: 10,
      productId: linked.shortcode,
      productQuantity: 1.25,
    });
    const update = (data: {
      productQuantityUnit?: "lb" | null;
      productQuantity?: number;
    }) =>
      executeEntity(buildKernelContext(ctx.db, ctx.actor.userId), {
        action: "update",
        entity: "expense",
        id: output.id,
        data,
      });
    const db = unwrapDb(ctx.db);
    const read = async () => {
      const [row] = await db
        .select()
        .from(expense)
        .where(eq(expense.id, entityId));
      if (!row) throw new Error("Expected the Expense under test");
      const { updatedAt: _updatedAt, ...fields } = row;
      return fields;
    };
    const before = await read();
    await update({ productQuantityUnit: "lb" });
    expect(await read()).toEqual({ ...before, productQuantityUnit: "lb" });
    await update({ productQuantityUnit: null });
    expect(await read()).toEqual(before);
    expect(
      (
        await db
          .select({ kind: decisionCurrentState.kind })
          .from(decisionCurrentState)
          .where(
            and(
              eq(decisionCurrentState.subject, `expense:${entityId}`),
              eq(decisionCurrentState.channel, "assignment"),
              eq(decisionCurrentState.slot, "productQuantityUnit"),
            ),
          )
      )[0]?.kind,
    ).toBe("release");
    expect(
      await db
        .select({
          change: sql`${auditLog.changes} -> 'productQuantityUnit'`,
        })
        .from(auditLog)
        .where(eq(auditLog.entityId, entityId)),
    ).toEqual(
      expect.arrayContaining([
        { change: { from: null, to: "lb" } },
        { change: { from: "lb", to: null } },
      ]),
    );

    await update({ productQuantityUnit: "lb" });
    await update({ productQuantity: 2 });
    expect(await read()).toEqual({ ...before, productQuantity: 2 });
  });

  it("keeps the same kernel statement count for 3 and 16 lines", async () => {
    const save = async (size: number) => {
      const rows = [];
      for (let index = 0; index < size; index++)
        rows.push(await line(`Budget line ${index}`));
      const ids = rows.map(({ output }) => output.id);
      return withDatabaseOperationMetrics(async (metrics) => {
        const result = await expectStatementBudget(
          () =>
            executeEntity(buildKernelContext(ctx.db, ctx.actor.userId), {
              action: "bulkUpdate",
              entity: "expense",
              ids,
              data: { trade: "plumbing", notes: "Checked" },
            }),
          { statements: 24, parameters: 45 },
        );
        expect(result).toMatchObject({
          updatedReferences: ids.map((id) => ({ id, entity: "expense" })),
          skipped: [],
        });
        return metrics.queryCount;
      });
    };
    const small = await save(3);
    const large = await save(16);
    expect(large).toBe(small);
  });

  it("edits existing claims from the same provider as a set", async () => {
    const measure = async (size: number) => {
      const edits = [];
      for (let i = 0; i < size; i++) {
        const row = await line("Synthetic receipt");
        const source = { ...claim, providerId: row.output.id };
        edits.push({ id: row.output.id, data: { sourceClaims: [source] } });
      }
      await updateExpenses(ctx.db, edits, ctx.actor);
      const changed = edits.map(({ id, data }) => ({
        id,
        data: {
          sourceClaims: data.sourceClaims.map((source) => ({
            ...source,
            normalizedEvidence: {
              ...source.normalizedEvidence,
              description: "Reviewed",
            },
          })),
        },
      }));
      return withDatabaseOperationMetrics(async (metrics) => {
        expect(await updateExpenses(ctx.db, changed, ctx.actor)).toHaveLength(
          size,
        );
        return metrics.queryCount;
      });
    };
    const small = await measure(3);
    expect(await measure(16)).toBe(small);
  });
  it("matches singles for stored rows, assignments, raw and nested audits, and projections", async () => {
    const first = await line("Link and allocate");
    const second = await line("Explicit equal assignment");
    const third = await line("Change notes");
    const lineIds = [first.entityId, second.entityId, third.entityId];
    const linked = await insertFieldsFixture(ctx.db, "product", {
      name: "Example bracket",
    });
    const party = await createRepoEntity(ctx, "ledgerParty", {
      kind: "guest",
      name: "Example guest",
    });
    const updates = [
      {
        action: "update",
        entity: "expense",
        id: first.output.id,
        data: {
          trade: "plumbing",
          productId: linked.shortcode,
          productQuantity: 2,
          beneficiaries: [{ partyId: party.output.id, weight: 1 }],
          funders: [{ partyId: null, weight: 1 }],
          sourceClaims: [claim],
        },
      },
      {
        action: "update",
        entity: "expense",
        id: second.output.id,
        data: { trade: "other", sourceClaims: [], funders: null },
      },
      {
        action: "update",
        entity: "expense",
        id: third.output.id,
        data: { notes: "Synthetic revision" },
      },
    ] satisfies Parameters<typeof executeEntityUpdates>[1];
    const before = await snapshot(ctx.db, lineIds, true);
    let singles: Awaited<ReturnType<typeof snapshot>> | undefined;
    const rollback = new Error("Roll back reference saves");
    await expect(
      withTransactionDatabase(ctx.db, async (tx) => {
        const kernel = buildKernelContext(tx, ctx.actor.userId);
        for (const update of updates) await executeEntity(kernel, update);
        singles = await snapshot(tx, lineIds);
        throw rollback;
      }),
    ).rejects.toBe(rollback);

    const outcomes = await executeEntityUpdates(
      buildKernelContext(ctx.db, ctx.actor.userId),
      updates,
      "reference",
    );
    expect(outcomes?.map(({ ok }) => ok)).toEqual([true, true, true]);
    const saved = await snapshot(ctx.db, lineIds);
    expect(saved).toEqual(singles);
    expect(
      saved.audits.filter(({ action }) => action === "update"),
    ).toHaveLength(3);
    expect(saved.decisions.length - before.decisions.length).toBeGreaterThan(1);
    const afterWithTimes = await snapshot(ctx.db, lineIds, true);
    expect(
      afterWithTimes.rows.find(({ id }) => id === second.entityId),
    ).toEqual(before.rows.find(({ id }) => id === second.entityId));
  });

  it("rolls back set writes and early single follow-ups when the middle line refuses", async () => {
    const first = await line("Earlier successful line");
    const middle = await line("Blocked middle line");
    const last = await line("Later line");
    const ids = [first.entityId, middle.entityId, last.entityId];
    const item = await insertFieldsFixture(ctx.db, "product", {
      name: "Example first item",
    });
    const blocked = await insertFieldsFixture(ctx.db, "product", {
      name: "Example blocked item",
    });
    const category = await insertFieldsFixture(ctx.db, "spendingCategory", {
      name: "Example restaurant",
      productExpectation: "not_allowed",
    });
    const readProduct = () =>
      unwrapDb(ctx.db).select().from(product).where(eq(product.id, item.id));
    const before = await snapshot(ctx.db, ids, true);
    const productBefore = await readProduct();
    await expect(
      updateExpenses(
        ctx.db,
        [
          {
            id: first.output.id,
            data: {
              trade: "plumbing",
              productId: parseShortcodeFor("product", item.shortcode),
              productQuantity: 1,
              sourceClaims: [claim],
            },
          },
          {
            id: middle.output.id,
            data: {
              productId: parseShortcodeFor("product", blocked.shortcode),
              productQuantity: 1,
              spendingCategoryId: parseShortcodeFor(
                "spendingCategory",
                category.shortcode,
              ),
            },
          },
          { id: last.output.id, data: { notes: "Never committed" } },
        ],
        ctx.actor,
      ),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringContaining(middle.output.id),
      blockers: [
        expect.objectContaining({ byTargetId: { [middle.output.id]: 1 } }),
      ],
    });
    expect(await snapshot(ctx.db, ids, true)).toEqual(before);
    expect(await readProduct()).toEqual(productBefore);
  });

  it("applies duplicate edits in order and rechecks claims after each edit", async () => {
    const { output, entityId } = await line("Repeated edit");
    const before = await snapshot(ctx.db, [entityId], true);
    const attach = { id: output.id, data: { sourceClaims: [claim] } };
    const reprice = { id: output.id, data: { cost: 11 } };
    await expect(
      updateExpenses(ctx.db, [attach, reprice], ctx.actor),
    ).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringContaining(
        `${output.id}: Changing the Expense cost`,
      ),
    });
    expect(await snapshot(ctx.db, [entityId], true)).toEqual(before);

    await updateExpenses(
      ctx.db,
      [attach, { ...reprice, data: { ...reprice.data, sourceClaims: null } }],
      ctx.actor,
    );
    const after = await snapshot(ctx.db, [entityId]);
    expect(after.rows[0]?.cost).toBe(1100n);
    expect(
      after.audits.filter(({ action }) => action === "update"),
    ).toHaveLength(3);
  });
});
