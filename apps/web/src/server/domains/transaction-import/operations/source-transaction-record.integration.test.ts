import { financialTransactionKind } from "@cubby/schemas/financial-transaction-fields";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { runPurpose } from "@cubby/schemas/run-fields";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { sql } from "drizzle-orm";
import { createRepoIdentity } from "tooling/factories/repo";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vitest";

import { getDb } from "~/server/db/helpers/core";
import { withKernelApply } from "~/server/db/kernel-apply-context";
import { setMemberLoginParty } from "~/server/domains/ledger-party/repo/member-login";
import {
  completeMemberSessionAssignment,
  startMemberSession,
} from "~/server/domains/run/repo/member-session";
import { recordSourceTransactionRecords } from "~/server/domains/transaction-import/repo/source-intake";
import * as changes from "~/server/generic/changes/repo/change";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { systemPrincipal } from "~/server/http/authenticate";
import { observeDirtyKeys } from "~/server/kernel/dirty";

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
      { ...raw, rows: [{ ...row, providerStatus: "pending" }] },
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
      import: { ...raw.import, fingerprint: "synthetic-posted" },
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
  it("rolls back captured intent with rejected operation admission without an external writer", async () => {
    const { fromPartial } = await import("@total-typescript/shoehorn");
    const { setCfEnv } = await import("~/server/cf-env");
    const { HouseholdMachineryFake } =
      await import("~/server/testing/household-machinery");
    const machinery = new HouseholdMachineryFake();
    setCfEnv(fromPartial<Env>({ HOUSEHOLD_MACHINERY: machinery.namespace }));
    const before = await machinery.listScheduledPasses();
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
      expect(await machinery.listScheduledPasses()).toEqual(before);
      // The rolled-back capture left no wake behind.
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
      setCfEnv(undefined);
      capture.mockRestore();
    }
  });

  it("atomically discovers a bank event and preserves evidence and dirty intent on exact replay", async () => {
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
      (SELECT count(*)::int FROM "ScopeDirty" WHERE "scopeKind"='bankEvent') AS bank_scopes,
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
        bank_scopes: 1,
        expenses: 0,
      },
    ]);
    // An unchanged replay reports no change, so it wakes no reader.
    const raised: string[] = [];
    const stop = observeDirtyKeys((keys) => raised.push(...keys));
    try {
      expect(await invoke()).toMatchObject({
        ok: true,
        data: { inserted: 0, unchanged: 1 },
      });
    } finally {
      stop();
    }
    expect(await read()).toEqual(before);
    expect(raised).toEqual([]);
  });
});
