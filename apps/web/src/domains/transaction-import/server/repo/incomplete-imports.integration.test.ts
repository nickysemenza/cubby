import {
  recordSourceTransactionRecordsInput,
  type SourceTransactionRecordInput,
  type TransactionImportInput,
} from "@cubby/schemas/source-transaction-record";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import {
  readMemberWorkCauses,
  readRecordWorkQueue,
} from "~/domains/work/server/service/work-queue-read";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  transactionImport,
  sourceTransactionRecord,
  qualitySnapshot,
  financialEvidenceAlias,
} from "~/server/db/schema";
import { transactionImportChecks } from "~/server/generic/data-quality/repo/checks/transaction-import";
import { findIncompleteTransactionImports } from "~/server/generic/problems/repo/detectors-financial";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";

import { buildIncompleteTransactionImportsSql } from "./incomplete-imports";
import {
  recordSourceTransactionRecords,
  updateSourceTransactionRecords,
} from "./source-transaction-record";
import { listSourceTransactionRecords } from "./source-transaction-record.fixtures";
import {
  deleteTransactionImportRecords,
  upsertTransactionImportRecords,
} from "./transaction-import-record-writer";

const row = (
  id: string,
  statementDate = "2026-05-04",
): SourceTransactionRecordInput => ({
  accountDescriptor: "Synthetic card",
  statementDate,
  providerAmount: -12.5,
  merchant: "Synthetic merchant",
  rawDescription: "SYNTHETIC PURCHASE",
  sourceCategory: "Home",
  providerStatus: "posted",
  providerNotes: null,
  providerTransactionId: id,
  providerAccountId: "synthetic-account",
  providerData: { id, account_id: "synthetic-account" },
});

const coverage = (from: string, to: string) => ({
  account: "synthetic-account",
  from,
  to,
  visibility: "all" as const,
});

const batch = (
  fingerprint: string,
  rows: SourceTransactionRecordInput[],
  overrides: Partial<TransactionImportInput> & { complete?: boolean } = {},
) => {
  const { complete, ...importOverrides } = overrides;
  return recordSourceTransactionRecordsInput.parse({
    import: {
      source: "monarch",
      label: `Synthetic ${fingerprint}`,
      fingerprint,
      dateKind: "transaction",
      rowCountDeclared: rows.length,
      notes: null,
      ...importOverrides,
    },
    rows: rows.map((entry, index) => ({ rowPosition: index + 1, ...entry })),
    ...(complete ? { complete } : {}),
  });
};

describe("incomplete transaction imports", () => {
  const ctx = withTestDb();
  const reported = async () =>
    (await findIncompleteTransactionImports(ctx.db))
      .map((item) => item.fingerprint)
      .toSorted();

  const record = async (id: string) =>
    (
      await readRecordWorkQueue(ctx.db, {
        id,
        memberOnly: false,
        memberPartyId: null,
      })
    ).items;
  const published = async (id: string) =>
    (
      await getDb(ctx.db)
        .select()
        .from(qualitySnapshot)
        .where(eq(qualitySnapshot.entityId, id))
    )[0]?.checks;

  const statementParties = async () => {
    const owner = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: "Synthetic other",
      kind: "member",
    });
    const account = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Synthetic tender",
      identity: { kind: "bank_account", accountType: "checking" },
      ledgerPartyId: owner.id,
    });
    const postedCharge = (accountId: typeof account.id) =>
      seedBankTransaction(ctx.db, {
        accountId,
        kind: "purchase",
        status: "posted",
        amount: moneyToMinor(12.5),
        postedDate: "2026-05-04",
        transactionDate: "2026-05-04",
        merchant: "Synthetic merchant",
      });
    return { owner, other, account, postedCharge };
  };

  it("routes a posted observation to its account owner and holds conflicting history", async () => {
    const { owner, other, account, postedCharge } = await statementParties();
    await recordSourceTransactionRecords(
      ctx.db,
      batch("posted-work", [row("posted-work")]),
      ctx.actor,
    );
    const db = getDb(ctx.db);
    const [original] = await db.select().from(sourceTransactionRecord);
    if (!original) throw new Error("Expected retained observation");
    const work = async (member: typeof owner) =>
      (
        await readRecordWorkQueue(ctx.db, {
          id: original.shortcode,
          memberOnly: true,
          memberPartyId: member.id,
        })
      ).items.filter((item) => item.key.startsWith("statement-posted:"));
    expect(await work(owner)).toEqual([]);
    await db
      .update(sourceTransactionRecord)
      .set({ accountId: account.id })
      .where(eq(sourceTransactionRecord.id, original.id));
    expect(await work(owner)).toMatchObject([
      { executor: "agent", reasonKeys: ["statement-posted"] },
    ]);
    expect(await work(other)).toEqual([]);
    const causes = async () =>
      (
        await readMemberWorkCauses(ctx.db, owner.id, {
          reason: ["statement-posted", "statement-history-conflict"],
        })
      ).causes.filter((cause) => cause.source === "statement-posted");
    expect(await causes()).toMatchObject([{ count: 1 }]);
    await recordSourceTransactionRecords(
      ctx.db,
      batch("pending-work", [
        { ...row("pending-work"), providerStatus: "pending" },
      ]),
      ctx.actor,
    );
    await db
      .update(sourceTransactionRecord)
      .set({ accountId: account.id })
      .where(eq(sourceTransactionRecord.providerTransactionId, "pending-work"));
    expect(await causes()).toMatchObject([{ count: 1 }]);
    const charge = await postedCharge(account.id);
    const [alias] = await db
      .select()
      .from(financialEvidenceAlias)
      .where(eq(financialEvidenceAlias.eventId, original.id));
    if (!alias) throw new Error("Expected retained identity");
    await db.insert(financialEvidenceAlias).values({
      source: alias.source,
      kind: "transaction_ref",
      value: alias.value,
      historicalTransactionId: charge.id,
      provenanceKey: "synthetic-posted-history",
      provenance: { kind: "retained_legacy_binding" },
      scopeEvidence: {},
    });
    expect(await work(owner)).toMatchObject([
      { executor: "human", reasonKeys: ["statement-history-conflict"] },
    ]);
    expect(await work(other)).toEqual([]);
    const otherAccount = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Other tender",
      identity: { kind: "bank_account", accountType: "checking" },
      ledgerPartyId: other.id,
    });
    await db
      .update(sourceTransactionRecord)
      .set({ accountId: otherAccount.id })
      .where(eq(sourceTransactionRecord.id, original.id));
    expect(await work(owner)).toEqual([]);
    expect(await work(other)).toEqual([]);
    await db
      .update(sourceTransactionRecord)
      .set({ accountId: account.id })
      .where(eq(sourceTransactionRecord.id, original.id));
    expect(await work(owner)).toHaveLength(1);
    await db
      .update(sourceTransactionRecord)
      .set({ acceptedTransactionId: charge.id })
      .where(eq(sourceTransactionRecord.id, original.id));
    expect(await causes()).toEqual([]);
    expect(await work(owner)).toEqual([]);
  });

  it("routes a disputed statement revision once to its account owner until resolved", async () => {
    const { owner, other, account, postedCharge } = await statementParties();
    const otherAccount = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: "Other tender",
      identity: { kind: "bank_account", accountType: "checking" },
      ledgerPartyId: other.id,
    });
    await recordSourceTransactionRecords(
      ctx.db,
      batch("revision-a", [row("revision-work")]),
      ctx.actor,
    );
    await recordSourceTransactionRecords(
      ctx.db,
      batch("revision-b", [
        { ...row("revision-work"), rawDescription: "SYNTHETIC REVISED" },
      ]),
      ctx.actor,
    );
    const db = getDb(ctx.db);
    const observations = await db.select().from(sourceTransactionRecord);
    const root = observations.find((entry) => entry.id === entry.eventId);
    const revised = observations.find((entry) => entry.id !== entry.eventId);
    if (!root || !revised) throw new Error("Expected conflicting observations");
    expect(root.reviewState).toBe("revision_order_unknown");
    expect(root.currentObservationId).toBeNull();
    const work = async (member: typeof owner, id = root.shortcode) =>
      (
        await readRecordWorkQueue(ctx.db, {
          id,
          memberOnly: true,
          memberPartyId: member.id,
        })
      ).items.filter((item) => item.key.startsWith("statement-revision:"));
    const causes = async (member: typeof owner) =>
      (
        await readMemberWorkCauses(ctx.db, member.id, {
          reason: ["statement-revision"],
        })
      ).causes.filter((cause) => cause.source === "statement-revision");
    const expected = [
      {
        id: root.shortcode,
        key: `statement-revision:${root.shortcode}`,
        executor: "human",
        reasonKeys: ["statement-revision"],
      },
    ];
    expect(await work(owner)).toEqual([]);
    expect(await causes(owner)).toEqual([]);
    await db
      .update(sourceTransactionRecord)
      .set({ accountId: account.id })
      .where(eq(sourceTransactionRecord.id, root.id));
    expect(await work(owner)).toMatchObject(expected);
    expect(await work(owner, revised.shortcode)).toEqual([]);
    expect(await work(other)).toEqual([]);
    expect(await causes(owner)).toMatchObject([{ count: 1 }]);
    expect(await causes(other)).toEqual([]);
    const charge = await postedCharge(account.id);
    await db
      .update(sourceTransactionRecord)
      .set({ acceptedTransactionId: charge.id })
      .where(eq(sourceTransactionRecord.id, root.id));
    expect(await work(owner)).toMatchObject(expected);
    expect(await work(other)).toEqual([]);
    expect(await causes(owner)).toMatchObject([{ count: 1 }]);
    const otherCharge = await postedCharge(otherAccount.id);
    await db
      .update(sourceTransactionRecord)
      .set({ acceptedTransactionId: otherCharge.id })
      .where(eq(sourceTransactionRecord.id, root.id));
    expect(await work(owner)).toEqual([]);
    expect(await work(other)).toEqual([]);
    expect(await causes(owner)).toEqual([]);
    expect(await causes(other)).toEqual([]);
    await db
      .update(sourceTransactionRecord)
      .set({ acceptedTransactionId: charge.id })
      .where(eq(sourceTransactionRecord.id, root.id));
    expect(await work(owner)).toMatchObject(expected);
    const { data } = await listSourceTransactionRecords(ctx.db, {});
    const original = data.find((r) => r.id === root.shortcode);
    const successor = data.find((r) => r.id === revised.shortcode);
    if (!original || !successor) throw new Error("Expected retained versions");
    await updateSourceTransactionRecords(
      ctx.db,
      {
        selector: {
          source: original.source,
          externalIds: [original.externalId],
        },
        data: { supersededByExternalId: successor.externalId },
      },
      ctx.actor,
    );
    expect(await work(owner)).toEqual([]);
    expect(await causes(owner)).toEqual([]);
  });

  it("detects a lost original membership without deleting the evidence or assigning an owner", async () => {
    await recordSourceTransactionRecords(
      ctx.db,
      batch("original", [row("original-record")]),
      ctx.actor,
    );
    const db = getDb(ctx.db);
    const [original] = await db.select().from(sourceTransactionRecord);
    if (!original) throw new Error("Expected a retained statement record");
    await drainFixtureDerivedWrites(ctx.db);
    await publishQualityFixtures(ctx.db, "sourceTransactionRecord");
    expect(await published(original.id)).toMatchObject({
      source_record_event: "pass",
      source_record_import: "pass",
    });
    await deleteTransactionImportRecords(ctx.db, {
      statementRowId: original.id,
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect(await published(original.id)).toMatchObject({
      source_record_event: "pass",
      source_record_import: "gap",
    });
    expect(await record(original.shortcode)).toMatchObject([
      { reasonKeys: ["source_record_import"], owners: [] },
    ]);
    expect(await reported()).toEqual(["original"]);
  });

  it("settles an unfinished coverage window once a later import completes it", async () => {
    const may = coverage("2026-05-01", "2026-05-31");
    const june = coverage("2026-06-01", "2026-06-30");
    await recordSourceTransactionRecords(
      ctx.db,
      batch("may-attempt", [row("synthetic-a")], { coverage: may }),
      ctx.actor,
    );
    await recordSourceTransactionRecords(
      ctx.db,
      batch("june-attempt", [row("synthetic-b", "2026-06-04")], {
        coverage: june,
        observedAt: "2026-07-01T00:00:00Z",
      }),
      ctx.actor,
    );
    await recordSourceTransactionRecords(
      ctx.db,
      batch("short-chunk", [row("synthetic-c")], { rowCountDeclared: 2 }),
      ctx.actor,
    );
    expect(await reported()).toEqual([
      "june-attempt",
      "may-attempt",
      "short-chunk",
    ]);

    const [prior] = await getDb(ctx.db)
      .select()
      .from(transactionImport)
      .where(eq(transactionImport.fingerprint, "may-attempt"));
    if (!prior) throw new Error("Expected original import");
    const evaluatePrior = () =>
      transactionImportChecks.evaluate(ctx.db, [prior.id]);
    expect(await evaluatePrior()).toMatchObject([
      { id: prior.id, checks: { transaction_import_coverage: "gap" } },
    ]);
    await publishQualityFixtures(ctx.db, "transactionImport");
    expect(await published(prior.id)).toMatchObject({
      transaction_import_coverage: "gap",
    });
    expect(await record(prior.shortcode)).toMatchObject([
      {
        id: prior.shortcode,
        link: { kind: "record" },
        gaps: [{ check: "transaction_import_coverage" }],
      },
    ]);
    await recordSourceTransactionRecords(
      ctx.db,
      batch("may-retry", [row("synthetic-a")], {
        coverage: may,
        complete: true,
      }),
      ctx.actor,
    );
    // The retry supersedes only its exact window; the other window and the
    // short chunk without coverage stay reported.
    expect(await reported()).toEqual(["june-attempt", "short-chunk"]);
    expect(await evaluatePrior()).toMatchObject([
      { id: prior.id, checks: { transaction_import_coverage: "pass" } },
    ]);
    await drainFixtureDerivedWrites(ctx.db);
    expect(await published(prior.id)).toMatchObject({
      transaction_import_coverage: "pass",
    });
    expect(await record(prior.shortcode)).toEqual([]);
    // Losing a row in the retry also invalidates the original window's proof.
    const db = getDb(ctx.db);
    const [retry] = await db
      .select()
      .from(transactionImport)
      .where(eq(transactionImport.fingerprint, "may-retry"));
    if (!retry) throw new Error("Expected retry");
    const removed = await deleteTransactionImportRecords(ctx.db, {
      importId: retry.id,
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect(await reported()).toContain("may-attempt");
    expect(await evaluatePrior()).toMatchObject([
      { id: prior.id, checks: { transaction_import_coverage: "gap" } },
    ]);
    expect(await published(prior.id)).toMatchObject({
      transaction_import_coverage: "gap",
    });
    await upsertTransactionImportRecords(ctx.db, removed);
    await drainFixtureDerivedWrites(ctx.db);
    expect(await published(prior.id)).toMatchObject({
      transaction_import_coverage: "pass",
    });
    expect(await reported()).toEqual(["june-attempt", "short-chunk"]);
  });

  it("handles zero-row imports, zero-row retries, and empty scoped id lists", async () => {
    const emptyWindow = coverage("2026-08-01", "2026-08-31");
    await recordSourceTransactionRecords(
      ctx.db,
      batch("empty-attempt", [], {
        coverage: emptyWindow,
        rowCountDeclared: 1,
      }),
      ctx.actor,
    );
    const [prior] = await getDb(ctx.db)
      .select()
      .from(transactionImport)
      .where(eq(transactionImport.fingerprint, "empty-attempt"));
    if (!prior) throw new Error("Expected empty attempt import");

    const unscopedBefore = await getDb(ctx.db).execute<{
      id: string;
      rowCountStored: number;
    }>(buildIncompleteTransactionImportsSql());
    expect(
      unscopedBefore.rows.find((entry) => entry.id === prior.id),
    ).toMatchObject({ id: prior.id, rowCountStored: 0 });

    const scopedBefore = await getDb(ctx.db).execute<{
      id: string;
      rowCountStored: number;
    }>(buildIncompleteTransactionImportsSql([prior.id]));
    expect(scopedBefore.rows).toMatchObject([
      { id: prior.id, rowCountStored: 0 },
    ]);

    const emptyScoped = await getDb(ctx.db).execute<{ id: string }>(
      buildIncompleteTransactionImportsSql([]),
    );
    expect(emptyScoped.rows).toEqual([]);

    // A completed retry declaring 0 rows has no entry in `stored_counts`, so
    // the LEFT JOIN + coalesce must still treat it as satisfying the window.
    await recordSourceTransactionRecords(
      ctx.db,
      batch("empty-retry", [], {
        coverage: emptyWindow,
        rowCountDeclared: 0,
        complete: true,
      }),
      ctx.actor,
    );
    expect(await reported()).toEqual([]);
    const scopedAfter = await getDb(ctx.db).execute<{ id: string }>(
      buildIncompleteTransactionImportsSql([prior.id]),
    );
    expect(scopedAfter.rows).toEqual([]);
    expect(
      await transactionImportChecks.evaluate(ctx.db, [prior.id]),
    ).toMatchObject([
      { id: prior.id, checks: { transaction_import_coverage: "pass" } },
    ]);
  });
});
