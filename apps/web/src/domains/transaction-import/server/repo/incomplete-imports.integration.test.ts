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
  transactionImportRecord,
  qualitySnapshot,
  financialEvidenceAlias,
} from "~/server/db/schema";
import { transactionImportChecks } from "~/server/generic/data-quality/repo/checks/transaction-import";
import { findIncompleteTransactionImports } from "~/server/generic/problems/repo/detectors-financial";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";

import { recordSourceTransactionRecords } from "./source-intake";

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

  it("routes a posted observation to its account owner and holds conflicting history", async () => {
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
    const charge = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(12.5),
      postedDate: "2026-05-04",
      transactionDate: "2026-05-04",
      merchant: "Synthetic merchant",
    });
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
    await db
      .delete(transactionImportRecord)
      .where(eq(transactionImportRecord.statementRowId, original.id));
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
    const removed = await db
      .delete(transactionImportRecord)
      .where(eq(transactionImportRecord.importId, retry.id))
      .returning();
    await drainFixtureDerivedWrites(ctx.db);
    expect(await reported()).toContain("may-attempt");
    expect(await evaluatePrior()).toMatchObject([
      { id: prior.id, checks: { transaction_import_coverage: "gap" } },
    ]);
    expect(await published(prior.id)).toMatchObject({
      transaction_import_coverage: "gap",
    });
    await db.insert(transactionImportRecord).values(removed);
    await drainFixtureDerivedWrites(ctx.db);
    expect(await published(prior.id)).toMatchObject({
      transaction_import_coverage: "pass",
    });
    expect(await reported()).toEqual(["june-attempt", "short-chunk"]);
  });
});
