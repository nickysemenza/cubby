import {
  recordSourceTransactionRecordsInput,
  type SourceTransactionRecordInput,
  type TransactionImportInput,
} from "@cubby/schemas/source-transaction-record";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { findIncompleteTransactionImports } from "~/server/generic/problems/repo/detectors-financial";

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
  });
});
