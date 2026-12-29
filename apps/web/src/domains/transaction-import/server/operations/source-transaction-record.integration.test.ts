import { financialTransactionKind } from "@cubby/schemas/financial-transaction-fields";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { runPurpose } from "@cubby/schemas/run-fields";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { setMemberLoginParty } from "~/domains/ledger-party/server/repo/member-login-write";
import {
  completeMemberSessionAssignment,
  startMemberSession,
} from "~/domains/run/server/repo/member-session";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-intake";
import { prepareRows } from "~/domains/transaction-import/server/repo/source-intake-stages";
import { historicalEvidenceFixture } from "~/domains/transaction-import/server/repo/source-transaction-record.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import * as changes from "~/server/generic/changes/repo/change";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { systemPrincipal } from "~/server/http/authenticate";

import { sourceTransactionRecordHandlers } from "./source-transaction-record.server";

const syntheticIntake = () =>
  recordSourceTransactionRecordsInput.parse({
    import: {
      source: "monarch",
      label: "synthetic-contention.csv",
      fingerprint: "synthetic-contention-intake",
      dateKind: "posted",
      rowCountDeclared: 1,
      notes: null,
    },
    rows: [
      {
        rowPosition: 1,
        accountDescriptor: "Synthetic card 4242",
        statementDate: "2026-05-04",
        providerAmount: -42.5,
        merchant: "Synthetic Orchard",
        rawDescription: "SYNTHETIC ORCHARD",
        sourceCategory: "Groceries",
      },
    ],
  });

describe("finance.record evidence admission", () => {
  const ctx = withTestDb();
  it("retains an exact charge receipt for the assigned session and preserves its replay", async () => {
    const holder = await createRepoIdentity(ctx, "ledgerParty", {
      name: "Synthetic statement member",
      kind: "member",
    });
    await setMemberLoginParty(
      ctx.db,
      ctx.actor.userId,
      parseShortcodeFor("ledgerParty", holder.output.id),
      ctx.actor,
    );
    const account = await createRepoIdentity(ctx, "financialAccount", {
      name: "Synthetic statement card",
      ledgerPartyId: holder.output.id,
      identity: { kind: "credit_card", network: "visa" },
    });
    const charge = await createRepoIdentity(ctx, "financialTransaction", {
      accountId: account.output.id,
      amount: 42.5,
      kind: "purchase",
      status: "pending",
      transactionDate: "2026-05-04",
      merchant: "Synthetic Orchard",
    });
    const chargeId = await resolveOrThrow(
      ctx.db,
      "financialTransaction",
      charge.output.id,
    );
    const accountId = await resolveOrThrow(
      ctx.db,
      "financialAccount",
      account.output.id,
    );
    const raw = syntheticIntake();
    const row = {
      ...raw.rows[0]!,
      providerTransactionId: "synthetic-transaction",
      providerAccountId: "synthetic-account",
    };
    await recordSourceTransactionRecords(
      ctx.db,
      {
        ...raw,
        import: { ...raw.import, observedAt: "2026-05-05T00:00:00Z" },
        rows: [{ ...row, providerStatus: "pending" }],
      },
      ctx.actor,
    );
    await getDb(ctx.db).execute(
      sql`UPDATE "SourceTransactionRecord" SET "acceptedTransactionId"=${chargeId}::uuid,"accountId"=${accountId}::uuid WHERE "providerIdentity"='synthetic-transaction'`,
      "objects",
    );
    const session = await startMemberSession(ctx.db, ctx.actor, [
      charge.output.id,
    ]);
    const input = recordSourceTransactionRecordsInput.parse({
      ...raw,
      import: {
        ...raw.import,
        fingerprint: "synthetic-posted",
        observedAt: "2026-05-06T00:00:00Z",
      },
      rows: [{ ...row, providerStatus: "posted" }],
      memberSession: { run: session.run, target: charge.output.id },
    });
    await expect(
      recordSourceTransactionRecords(
        ctx.db,
        {
          ...input,
          rows: [{ ...input.rows[0]!, providerTransactionId: "unrelated" }],
        },
        ctx.actor,
      ),
    ).rejects.toThrow("does not verify");
    await expect(
      recordSourceTransactionRecords(
        ctx.db,
        {
          ...input,
          rows: [{ ...input.rows[0]!, statementDate: "2026-05-05" }],
        },
        ctx.actor,
      ),
    ).rejects.toThrow("does not verify");
    await expect(
      recordSourceTransactionRecords(
        ctx.db,
        {
          ...input,
          rows: [{ ...input.rows[0]!, providerTransactionId: null }],
        },
        ctx.actor,
      ),
    ).rejects.toThrow("existing provider row");
    const other = await createRepoIdentity(ctx, "ledgerParty", {
      name: "Synthetic other holder",
      kind: "member",
    });
    const otherId = await resolveOrThrow(
      ctx.db,
      "ledgerParty",
      other.output.id,
    );
    const holderId = await resolveOrThrow(
      ctx.db,
      "ledgerParty",
      holder.output.id,
    );
    const setHolder = (id: string) =>
      getDb(ctx.db).execute(
        sql`UPDATE "FinancialAccount" SET "ledgerPartyId"=${id}::uuid WHERE id=${accountId}::uuid`,
        "objects",
      );
    await setHolder(otherId);
    await expect(
      recordSourceTransactionRecords(ctx.db, input, ctx.actor),
    ).rejects.toThrow("does not verify");
    await setHolder(holderId);
    const setKind = (kind: "purchase" | "refund") =>
      withKernelApply(null, async () =>
        getDb(ctx.db).execute(
          sql`UPDATE "FinancialTransaction" SET kind=${financialTransactionKind.enum[kind]} WHERE id=${chargeId}::uuid`,
          "objects",
        ),
      );
    await setKind("refund");
    await expect(
      recordSourceTransactionRecords(ctx.db, input, ctx.actor),
    ).rejects.toThrow("does not verify");
    await setKind("purchase");
    expect(
      await recordSourceTransactionRecords(ctx.db, input, ctx.actor),
    ).toMatchObject({ revised: 1 });
    expect(
      await recordSourceTransactionRecords(ctx.db, input, ctx.actor),
    ).toMatchObject({ unchanged: 1, inserted: 0 });
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        session.run,
        charge.output.id,
        async () => true,
      ),
    ).rejects.toThrow("no remaining Agent work");
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        session.run,
        charge.output.id,
        async () => false,
      ),
    ).resolves.toEqual({ completed: true, runCompleted: true });
    const reopened = await startMemberSession(ctx.db, ctx.actor, [
      charge.output.id,
    ]);
    expect(
      await recordSourceTransactionRecords(
        ctx.db,
        {
          ...input,
          memberSession: {
            run: reopened.run,
            target: input.memberSession!.target,
          },
        },
        ctx.actor,
      ),
    ).toMatchObject({ unchanged: 1 });
    // The session proves Monarch's own description, not the caller's copy of it.
    const described = (
      fingerprint: string,
      rawDescription: string,
      cleansed: string,
    ) =>
      recordSourceTransactionRecordsInput.parse({
        ...input,
        import: { ...input.import, fingerprint },
        rows: [
          {
            ...row,
            providerStatus: "posted",
            rawDescription,
            providerData: {
              transaction: {
                id: "synthetic-transaction",
                account_id: "synthetic-account",
                cleansed_description: cleansed,
              },
            },
          },
        ],
        memberSession: {
          run: reopened.run,
          target: input.memberSession!.target,
        },
      });
    await expect(
      recordSourceTransactionRecords(
        ctx.db,
        described("synthetic-bypass", row.rawDescription, "OTHER WORDING"),
        ctx.actor,
      ),
    ).rejects.toThrow("does not verify");
    const copied = described(
      "synthetic-copied",
      "COPIED WORDING",
      row.rawDescription,
    );
    expect(
      await recordSourceTransactionRecords(ctx.db, copied, ctx.actor),
    ).toMatchObject({ inserted: 0, unchanged: 1, conflicts: [] });
    await expect(
      recordSourceTransactionRecords(
        ctx.db,
        described("synthetic-copied", "UBER * PENDING", row.rawDescription),
        ctx.actor,
      ),
    ).rejects.toThrow(
      "An authorization hold does not verify the assigned charge",
    );
    await expect(
      recordSourceTransactionRecords(
        ctx.db,
        described("synthetic-tab-hold", "\tUBER * PENDING", row.rawDescription),
        ctx.actor,
      ),
    ).rejects.toThrow(
      "An authorization hold does not verify the assigned charge",
    );
    // A collection retained under the caller's copy still replays in a session,
    // and only that collection does.
    const [prepared] = await prepareRows(copied);
    const [submitted] = prepared!.submitted;
    await historicalEvidenceFixture(ctx.db, async (historical) => {
      await historical.execute(
        sql`UPDATE "SourceTransactionRecord" r SET "rawDescription"='COPIED WORDING',"factFingerprint"=${submitted!.factFingerprint}
          FROM "SourceTransactionRecord" o WHERE o."providerIdentity"='synthetic-transaction' AND r.id=o."currentObservationId"`,
      );
      await historical.execute(
        sql`UPDATE "TransactionImportRecord" member SET "requestFingerprint"=${submitted!.requestFingerprint}
          FROM "TransactionImport" batch WHERE batch.id=member."importId" AND batch.fingerprint='synthetic-copied'`,
      );
    });
    expect(
      await recordSourceTransactionRecords(ctx.db, copied, ctx.actor),
    ).toMatchObject({ inserted: 0, unchanged: 1, alreadyInThisBatch: 1 });
    await expect(
      recordSourceTransactionRecords(
        ctx.db,
        {
          ...copied,
          import: { ...copied.import, fingerprint: "synthetic-new" },
        },
        ctx.actor,
      ),
    ).rejects.toThrow("does not verify");
    await expect(
      completeMemberSessionAssignment(
        ctx.db,
        ctx.actor,
        reopened.run,
        charge.output.id,
        async () => false,
      ),
    ).resolves.toEqual({ completed: true, runCompleted: true });
  });
  it("rolls back captured intent with rejected operation admission", async () => {
    const invalidate = changes.recordChange;
    const capture = vi
      .spyOn(changes, "recordChange")
      .mockImplementation(async (db, changeEvent) => {
        await invalidate(db, changeEvent);
        if (
          changeEvent.kind === "source" &&
          changeEvent.categories.length === 0
        )
          throw new Error("Synthetic capture rejection");
      });
    try {
      const result = await sourceTransactionRecordHandlers.operations.record({
        data: syntheticIntake(),
        request: {
          principal: systemPrincipal(
            buildKernelContext(ctx.db, ctx.actor.userId),
          ),
          headers: new Headers({ "cf-ray": "0123456789abcdef-SJC" }),
          signal: new AbortController().signal,
        },
      });
      expect(result).toMatchObject({
        ok: false,
        error: { message: "Synthetic capture rejection" },
      });
      expect(
        (
          await getDb(ctx.db).execute(
            sql`SELECT
        (SELECT count(*)::int FROM "TransactionImport") AS imports,
        (SELECT count(*)::int FROM "TransactionImportRecord") AS memberships,
        (SELECT count(*)::int FROM "SourceTransactionRecord") AS records,
        (SELECT count(*)::int FROM "Run" WHERE purpose = ${runPurpose.enum.sweep}) AS sweeps,
        (SELECT count(*)::int FROM "Expense") AS expenses`,
            "objects",
          )
        )[0],
      ).toEqual({
        imports: 0,
        memberships: 0,
        records: 0,
        sweeps: 0,
        expenses: 0,
      });
    } finally {
      capture.mockRestore();
    }
  });

  it("atomically discovers a bank event and preserves evidence on exact replay", async () => {
    const invoke = () =>
      sourceTransactionRecordHandlers.operations.record({
        data: syntheticIntake(),
        request: {
          principal: systemPrincipal(
            buildKernelContext(ctx.db, ctx.actor.userId),
          ),
          headers: new Headers(),
          signal: new AbortController().signal,
        },
      });
    expect(await invoke()).toMatchObject({ ok: true, data: { inserted: 1 } });
    const read = () =>
      getDb(ctx.db).execute(
        sql`SELECT
      (SELECT count(*)::int FROM "TransactionImport") AS imports,
      (SELECT count(*)::int FROM "TransactionImportRecord") AS memberships,
      (SELECT count(*)::int FROM "SourceTransactionRecord") AS observations,
      (SELECT count(*)::int FROM "SourceTransactionRecord" WHERE id = "eventId" AND "retiredAt" IS NULL) AS occurrences,
      (SELECT count(*)::int FROM "Expense") AS expenses`,
        "objects",
      );
    const before = await read();
    expect(before).toEqual([
      {
        imports: 1,
        memberships: 1,
        observations: 1,
        occurrences: 1,
        expenses: 0,
      },
    ]);
    // An unchanged replay reports no change.
    expect(await invoke()).toMatchObject({
      ok: true,
      data: { inserted: 0, unchanged: 1 },
    });
    expect(await read()).toEqual(before);
  });
});
