import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, eq, and, inArray } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { describe, it, expect } from "vite-plus/test";

import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { unwrapDb } from "~/server/db/helpers/core";
import {
  purchase,
  expenseAttribution,
  expense,
  externalSource,
  financialTransaction,
  sourceTransactionRecord,
  auditLog,
} from "~/server/db/schema";
import {
  decision,
  decisionCurrentState,
} from "~/server/db/tables/field-provenance";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
import { insertWithShortcode as insert } from "~/server/generic/shortcode/repo/shortcode-utils";

import {
  createBankTransactions,
  updateBankTransactions,
} from "./bank-mutations";
import { updatePurchaseEventRecords } from "./purchase-event-mutations";
import { reconcileBankTransaction } from "./reconcile-bank-transaction";

describe.each(["expense", "financialTransaction"] as const)(
  "%s money patches",
  (entity) => {
    const ctx = withTestDb();
    const seed = async (count: number) => {
      const account =
        entity === "financialTransaction"
          ? await createRepoEntity(ctx, "financialAccount")
          : null;
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        const row = account
          ? await createRepoEntity(ctx, "financialTransaction", {
              accountId: account.output.id,
              notes: null,
              kind: "purchase",
            })
          : await createRepoEntity(ctx, "expense", {
              trade: "other",
              notes: null,
            });
        ids.push(row.entityId);
      }
      return ids;
    };
    const save = (
      changes: { id: string; values: { notes: string | null } }[],
    ) =>
      entity === "expense"
        ? updatePurchaseEventRecords(ctx.db, "expense", changes, ctx.actor)
        : updateBankTransactions(ctx.db, changes, ctx.actor);
    it.each([3, 16])("bounds statements for %i distinct notes", async (n) => {
      const ids = await seed(n);
      await expectStatementBudget(
        () =>
          save(ids.map((id, i) => ({ id, values: { notes: "note " + i } }))),
        { statements: 7, parameters: 2 },
      );
      expect(
        await unwrapDb(ctx.db)
          .select()
          .from(auditLog)
          .where(
            and(eq(auditLog.action, "update"), inArray(auditLog.entityId, ids)),
          ),
      ).toHaveLength(n);
    });

    it("matches singles for repeated IDs, equal assignments and explicit clears", async () => {
      const [a, b, c, d] = await seed(4);
      const db = unwrapDb(ctx.db);
      const table = entity === "expense" ? expense : financialTransaction;
      const snapshot = async (id: string) => {
        const [row] = await db
          .select({ notes: table.notes, updatedAt: table.updatedAt })
          .from(table)
          .where(sql`${table.id} = ${id}`);
        const decisions = await db
          .select({
            slot: decision.slot,
            field: decision.field,
            kind: decision.kind,
            value: decision.value,
            actorKind: decision.actorKind,
            actorId: decision.actorId,
            proposalHash: decision.proposalHash,
          })
          .from(decision)
          .where(
            and(
              eq(decision.subject, entity + ":" + id),
              eq(decision.field, "notes"),
            ),
          )
          .orderBy(decision.kind, sql`${decision.value}::text`);
        const audits = await db
          .select({
            changes: auditLog.changes,
            userId: auditLog.userId,
            channel: auditLog.channel,
          })
          .from(auditLog)
          .where(and(eq(auditLog.entityId, id), eq(auditLog.action, "update")))
          .orderBy(sql`${auditLog.changes}::text`);
        return { row, decisions, audits };
      };
      const steps = (first: string, second: string) => [
        { id: first, values: { notes: "changed" } },
        { id: second, values: { notes: null } },
        { id: first, values: { notes: null } },
      ];
      const before = await snapshot(b!);
      await save(steps(a!, b!));
      for (const step of steps(c!, d!)) await save([step]);
      const after = await snapshot(b!);
      expect(after.row).toEqual(before.row);
      expect(after.decisions.length).toBe(before.decisions.length + 1);
      for (const [left, right] of [
        [a!, c!],
        [b!, d!],
      ] as const) {
        const x = await snapshot(left),
          y = await snapshot(right);
        expect({ ...x, row: x.row?.notes }).toEqual({
          ...y,
          row: y.row?.notes,
        });
      }
      // Money assignments keep transaction time. The existing trigger breaks
      // same-slot ties by UUID, including repeated edits within one call.
      const subject = entity + ":" + a;
      const rows = await db
        .select({ id: decision.id, at: decision.at })
        .from(decision)
        .where(and(eq(decision.subject, subject), eq(decision.slot, "notes")))
        .orderBy(sql`${decision.at} desc, ${decision.id} desc`);
      expect(rows[0]!.at).toEqual(rows[1]!.at);
      const [current] = await db
        .select()
        .from(decisionCurrentState)
        .where(
          and(
            eq(decisionCurrentState.subject, subject),
            eq(decisionCurrentState.slot, "notes"),
          ),
        );
      expect(current?.decisionId).toBe(rows[0]!.id);
      expect((await snapshot(a!)).audits).toHaveLength(2);
    });
  },
);

describe("money follow-ups", () => {
  const ctx = withTestDb();
  it("keeps omitted purchase columns when neighboring patches name different fields", async () => {
    const vendor = await createRepoEntity(ctx, "vendor");
    const first = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.output.id,
      notes: "keep",
    });
    const second = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-06-03",
      notes: "clear",
    });
    const rate = 1.123456789012345;
    await updatePurchaseEventRecords(
      ctx.db,
      "purchase",
      [
        {
          id: first.entityId,
          values: {
            date: "2026-06-02",
            statedTotal: 1234567890123n,
            sourceCurrency: "CAD",
            fxRate: rate,
          },
        },
        { id: second.entityId, values: { notes: null } },
      ],
      ctx.actor,
    );
    const read = () =>
      unwrapDb(ctx.db)
        .select()
        .from(purchase)
        .where(
          inArray(purchase.id, [
            parseEntityId("purchase", first.entityId),
            parseEntityId("purchase", second.entityId),
          ]),
        );
    const rows = await read();
    expect(rows.find((row) => row.id === first.entityId)).toMatchObject({
      date: "2026-06-02",
      statedTotal: 1234567890123n,
      notes: "keep",
      fxRate: rate,
    });
    expect(rows.find((row) => row.id === second.entityId)).toMatchObject({
      date: "2026-06-03",
      notes: null,
    });
    await expect(
      updatePurchaseEventRecords(
        ctx.db,
        "purchase",
        [{ id: first.entityId, values: { fxRate: Infinity } }],
        ctx.actor,
      ),
    ).rejects.toThrow(/Invalid|finite/i);
    expect(
      (await read()).find((row) => row.id === first.entityId)?.fxRate,
    ).toBe(rate);
  });
  it("pins member classifications and dismisses both open proof questions", async () => {
    const account = await createRepoEntity(ctx, "financialAccount");
    const db = unwrapDb(ctx.db);
    const ids = [];
    for (let index = 0; index < 2; index++) {
      const row = await createRepoEntity(ctx, "financialTransaction", {
        accountId: account.output.id,
        kind: "purchase",
      });
      const id = parseEntityId("financialTransaction", row.entityId);
      ids.push(id);
      await db
        .update(financialTransaction)
        .set({ proofTier: "assumed" })
        .where(eq(financialTransaction.id, id));
      for (const dedupeKey of [
        `anomaly:large_assumed_charge:${id}`,
        `missing-fact:row:${id}`,
      ]) {
        await upsertNeedsYouQuestion(ctx.db, {
          dedupeKey,
          kind: "world_anomaly",
          clusterKey: "synthetic",
          prompt: "Review proof",
          primaryEntity: "financialTransaction",
          primaryEntityId: id,
          primaryShortcode: row.output.id,
          actions: [],
        });
      }
    }
    await updateBankTransactions(
      ctx.db,
      ids.map((id) => ({ id, values: { kind: "purchase" as const } })),
      ctx.actor,
    );
    expect(
      await db
        .select({ proofTier: financialTransaction.proofTier })
        .from(financialTransaction)
        .where(inArray(financialTransaction.id, ids)),
    ).toEqual(ids.map(() => ({ proofTier: "member_pinned" })));
    expect(
      await db
        .select({ status: needsYouQuestion.status })
        .from(needsYouQuestion)
        .where(inArray(needsYouQuestion.primaryEntityId, ids)),
    ).toEqual(Array.from({ length: 4 }, () => ({ status: "dismissed" })));
  });
  it("rolls back an earlier run and its Decisions on an invalid attribution weight", async () => {
    const row = await createRepoEntity(ctx, "expense", { trade: "other" });
    const db = unwrapDb(ctx.db);
    const [saved] = await db
      .insert(expenseAttribution)
      .values({
        expenseId: parseEntityId("expense", row.entityId),
        role: "beneficiary",
        weight: 1,
      })
      .returning();
    const id = saved!.id;
    const save = (values: Partial<typeof expenseAttribution.$inferInsert>[]) =>
      updatePurchaseEventRecords(
        ctx.db,
        "ExpenseAttribution",
        values.map((value) => ({ id, values: value })),
        ctx.actor,
      );
    const read = () =>
      db.select().from(expenseAttribution).where(eq(expenseAttribution.id, id));
    await expect(
      save([{ weight: 2 }, { weight: 0 }, { weight: 4 }]),
    ).rejects.toThrow(/ExpenseAttribution|weight/);
    expect(await read()).toEqual([saved]);
    expect(
      await db
        .select()
        .from(decision)
        .where(eq(decision.subject, "ExpenseAttribution:" + id)),
    ).toHaveLength(0);
    const deletedAt = new Date("2026-01-02T03:04:05.123Z");
    await save([{ weight: 1234567890123, deletedAt }]);
    expect(await read()).toMatchObject([{ weight: 1234567890123, deletedAt }]);
    await save([{ deletedAt: null }]);
    expect(await read()).toMatchObject([
      { weight: 1234567890123, deletedAt: null },
    ]);
  });

  it("guards fallback sourceTransactionRecord linking with version bump, audit, and acceptedTransactionId IS NULL", async () => {
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic Fallback Card",
      identity: { kind: "credit_card", network: "visa" },
    });
    await unwrapDb(ctx.db)
      .insert(externalSource)
      .values({ slug: "monarch", label: "Monarch" })
      .onConflictDoNothing();
    const batch = await insert(ctx.db, "transactionImport", {
      source: "monarch",
      label: "synthetic-fallback.csv",
      fingerprint: "synthetic-fallback",
    });

    // Event row with reviewState="pending" causes reconcileBankTransaction to skip,
    // exercising createBankTransactions' direct fallback insert + linking path.
    const eventId = parseEntityId(
      "sourceTransactionRecord",
      crypto.randomUUID(),
    );
    const eventRow = await insert(ctx.db, "sourceTransactionRecord", {
      id: eventId,
      eventId,
      currentObservationId: eventId,
      source: "monarch",
      batchId: batch.id,
      identityScope: "monarch:fallback",
      identityKind: "provider",
      providerIdentity: "syn-fallback-1",
      accountId: account.entityId,
      accountDescriptor: "Synthetic Fallback Card",
      statementDate: "2026-09-10",
      amount: 4_500n,
      providerAmount: -4_500n,
      rawDescription: "SYNTHETIC FALLBACK SHOP",
      providerStatus: "posted",
      reviewState: "identity_conflict",
      factFingerprint: "syn-fallback-1",
    });

    const fallbackInput = {
      kind: "purchase" as const,
      status: "posted" as const,
      amount: 45,
      transactionDate: "2026-09-10",
      postedDate: "2026-09-10",
      merchant: "Synthetic Fallback Shop",
      rawDescription: "SYNTHETIC FALLBACK SHOP",
      sourceCategory: null,
      notes: null,
      spendingCategoryId: null,
      merchantVendorId: null,
      itemizationExpectation: null,
      proofTier: "member_pinned" as const,
      purchaseId: null,
      allocations: [],
      sourceRefs: [{ source: "monarch", externalId: eventRow.shortcode }],
    };

    const [created] = await createBankTransactions(
      ctx.db,
      [
        {
          accountId: parseEntityId("financialAccount", account.entityId),
          data: fallbackInput,
        },
      ],
      ctx.actor,
    );
    expect(created).toBeDefined();

    const db = unwrapDb(ctx.db);
    const [updatedEvent] = await db
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, eventId));
    expect(updatedEvent?.acceptedTransactionId).toBe(created!.id);
    expect(updatedEvent?.version).toBe(eventRow.version + 1);

    const audits = await db
      .select()
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "sourceTransactionRecord"),
          eq(auditLog.entityId, eventId),
        ),
      );
    expect(audits).toHaveLength(1);

    // Retrying fallback linking when acceptedTransactionId is already set must refuse
    // instead of silently overwriting acceptedTransactionId.
    await expect(
      createBankTransactions(
        ctx.db,
        [
          {
            accountId: parseEntityId("financialAccount", account.entityId),
            data: fallbackInput,
          },
        ],
        ctx.actor,
      ),
    ).rejects.toMatchObject({
      reason: "FINANCIAL_TRANSACTION_SOURCE_REF_CONFLICT",
    });

    const [stillLinked] = await db
      .select()
      .from(sourceTransactionRecord)
      .where(eq(sourceTransactionRecord.id, eventId));
    expect(stillLinked?.acceptedTransactionId).toBe(created!.id);
  });

  it("emits large_assumed_charge signal when bookAlways books an unsettled ambiguous duplicate as assumed", async () => {
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic BookAlways Card",
      identity: { kind: "credit_card", network: "visa" },
      sourceAliases: [
        {
          source: "monarch",
          alias: "Synthetic BookAlways Card",
          externalAccountId: null,
        },
        {
          source: "copilot",
          alias: "Synthetic BookAlways Card",
          externalAccountId: null,
        },
      ],
    });
    await unwrapDb(ctx.db)
      .insert(externalSource)
      .values([
        { slug: "monarch", label: "Monarch" },
        { slug: "copilot", label: "Copilot" },
      ])
      .onConflictDoNothing();
    const batchA = await insert(ctx.db, "transactionImport", {
      source: "monarch",
      label: "synthetic-ba-a.csv",
      fingerprint: "synthetic-ba-a",
    });
    const batchB = await insert(ctx.db, "transactionImport", {
      source: "copilot",
      label: "synthetic-ba-b.csv",
      fingerprint: "synthetic-ba-b",
    });

    // Seed two existing transactions with the same $600 amount on the same account
    // from another source with distinct descriptors so the incoming row is an
    // unsettled cross-source ambiguous duplicate (closestFungibleCandidate = null).
    for (const [index, [merchant, desc]] of (
      [
        ["Synthetic Alpha Outfitters", "SYNTHETIC ALPHA OUTFITTERS"],
        ["Synthetic Beta Supply", "SYNTHETIC BETA SUPPLY"],
      ] as const
    ).entries()) {
      const existingTx = await insert(ctx.db, "financialTransaction", {
        accountId: account.entityId,
        amount: 60_000n,
        kind: "purchase",
        status: "posted",
        postedDate: "2026-08-10",
        transactionDate: "2026-08-10",
        merchant,
        rawDescription: desc,
        proofTier: "proven",
      });
      const recId = parseEntityId(
        "sourceTransactionRecord",
        crypto.randomUUID(),
      );
      await insert(ctx.db, "sourceTransactionRecord", {
        id: recId,
        eventId: recId,
        currentObservationId: recId,
        source: "monarch",
        batchId: batchA.id,
        identityScope: "monarch:ba",
        identityKind: "provider",
        providerIdentity: `syn-ba-existing-${index}`,
        accountId: account.entityId,
        accountDescriptor: "Synthetic BookAlways Card",
        statementDate: "2026-08-10",
        amount: 60_000n,
        providerAmount: -60_000n,
        merchant,
        rawDescription: desc,
        providerStatus: "posted",
        reviewState: "ready",
        factFingerprint: `syn-ba-existing-${index}`,
        acceptedTransactionId: existingTx.id,
      });
    }

    // Incoming row on a credit card (baseCreatePlan resolves purchase without holding)
    // that hits ambiguous duplicate settlement -> existenceTier = "assumed".
    const incomingId = parseEntityId(
      "sourceTransactionRecord",
      crypto.randomUUID(),
    );
    await insert(ctx.db, "sourceTransactionRecord", {
      id: incomingId,
      eventId: incomingId,
      currentObservationId: incomingId,
      source: "copilot",
      batchId: batchB.id,
      identityScope: "copilot:ba",
      identityKind: "provider",
      providerIdentity: "syn-ba-incoming",
      accountId: account.entityId,
      accountDescriptor: "Synthetic BookAlways Card",
      statementDate: "2026-08-11",
      amount: 60_000n,
      providerAmount: -60_000n,
      merchant: "Synthetic Gamma Hardware",
      rawDescription: "SYNTHETIC GAMMA HARDWARE",
      providerStatus: "posted",
      reviewState: "ready",
      factFingerprint: "syn-ba-incoming",
    });

    const outcome = await reconcileBankTransaction(ctx.db, incomingId, {
      actor: ctx.actor,
      bookAlways: true,
    });
    expect(outcome.kind).toBe("created");
    if (outcome.kind !== "created") return;
    expect(outcome.proofTier).toBe("assumed");
    expect(outcome.signals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          dedupeKey: `anomaly:large_assumed_charge:${outcome.transactionId}`,
        }),
      ]),
    );
  });
});
