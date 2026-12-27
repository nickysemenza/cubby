import { createHash } from "node:crypto";

import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  recordSourceTransactionRecordsInput,
  type SourceTransactionRecordInput,
  type TransactionImportInput,
} from "@cubby/schemas/source-transaction-record";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { reconcileBankTransaction } from "~/domains/financial-transaction/server/repo/reconcile-bank-transaction";
import { readRecordWorkQueue } from "~/domains/work/server/service/work-queue-read";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  financialTransaction,
  sourceTransactionRecord,
} from "~/server/db/schema";
import { canonicalJson } from "~/server/lib/canonical-json";

import {
  recordSourceTransactionRecords,
  updateSourceTransactionRecords,
} from "./source-transaction-record";
import {
  historicalEvidenceFixture,
  listSourceTransactionRecords,
} from "./source-transaction-record.fixtures";

const EVENT = "synthetic-event";
const ACCOUNT = "synthetic-account";
type RowOverrides = Partial<SourceTransactionRecordInput> & {
  /** Monarch's own `cleansed_description` in the row's payload. */
  cleansed?: string | null;
};

/** An ID-backed Monarch MCP row; the caller's description matches the payload unless a test says otherwise. */
const row = ({
  cleansed = "SYNTHETIC CAFE",
  ...overrides
}: RowOverrides = {}): SourceTransactionRecordInput => {
  const id = overrides.providerTransactionId ?? EVENT;
  return {
    accountDescriptor: "Synthetic card",
    statementDate: "2026-05-04",
    providerAmount: -40,
    merchant: "Synthetic merchant",
    rawDescription: cleansed ?? "",
    sourceCategory: "Restaurants",
    providerStatus: "posted",
    providerNotes: null,
    providerTransactionId: id,
    providerAccountId: ACCOUNT,
    providerData: {
      transaction: { id, account_id: ACCOUNT, cleansed_description: cleansed },
      account: { id: ACCOUNT, displayName: "Synthetic card" },
    },
    ...overrides,
  };
};

const collection = (
  fingerprint: string,
  rows: SourceTransactionRecordInput[],
  overrides: Partial<TransactionImportInput> = {},
  request: { confirmedWithdrawals?: string[]; complete?: boolean } = {},
) =>
  recordSourceTransactionRecordsInput.parse({
    import: {
      source: "monarch",
      label: `Synthetic ${fingerprint}`,
      fingerprint,
      dateKind: "transaction",
      rowCountDeclared: rows.length,
      ...overrides,
    },
    rows,
    ...request,
  });
const at = (day: number) => ({
  observedAt: `2026-06-${String(day).padStart(2, "0")}T00:00:00.000Z`,
});

describe("statement revisions", () => {
  const ctx = withTestDb();

  /** Every write is previewed first: both receipts must report the same conflicts. */
  const record = async (
    input: ReturnType<typeof collection>,
  ): ReturnType<typeof recordSourceTransactionRecords> => {
    const preview = await recordSourceTransactionRecords(
      ctx.db,
      { ...input, dryRun: true },
      ctx.actor,
    );
    const receipt = await recordSourceTransactionRecords(
      ctx.db,
      input,
      ctx.actor,
    );
    expect(preview.conflicts).toHaveLength(receipt.conflicts.length);
    preview.conflicts.forEach((conflict, index) => {
      const committed = receipt.conflicts[index]!;
      expect(committed.eventId).toEqual(expect.any(String));
      expect(committed).toEqual({
        ...conflict,
        eventId: conflict.eventId ?? committed.eventId,
        observationId: conflict.observationId ?? committed.observationId,
      });
    });
    return receipt;
  };
  const owner = async (id = EVENT) => {
    const [found] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        and(
          isNotNull(sourceTransactionRecord.identityKind),
          eq(sourceTransactionRecord.providerIdentity, id),
        ),
      );
    if (!found) throw new Error("Synthetic event missing");
    return found;
  };
  const observations = async (id = EVENT) =>
    (await listSourceTransactionRecords(ctx.db, {})).data.filter(
      (entry) => entry.providerTransactionId === id,
    );
  const head = async (id = EVENT) =>
    (await observations(id)).find((entry) => entry.current);
  const choose = async (
    replaced: { source: string; externalId: string },
    successor: { externalId: string },
  ) =>
    updateSourceTransactionRecords(
      ctx.db,
      {
        selector: {
          source: replaced.source,
          externalIds: [replaced.externalId],
        },
        data: { supersededByExternalId: successor.externalId },
      },
      ctx.actor,
    );
  const seedAccount = async (
    identity:
      | { kind: "credit_card"; network: "visa" }
      | { kind: "bank_account"; accountType: "checking" }
      | { kind: "loan" } = { kind: "credit_card", network: "visa" },
    key = ACCOUNT,
  ) => {
    const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
      name: `Synthetic holder ${key}`,
      kind: "member",
    });
    const account = await insertFieldsFixture(ctx.db, "financialAccount", {
      name: `Synthetic tender ${key}`,
      identity,
      ledgerPartyId: party.id,
      sourceAliases: [
        { source: "monarch", alias: `Label ${key}`, externalAccountId: key },
      ],
    });
    return { party, account };
  };

  it("reopens review for a new amount after a member chose the current version", async () => {
    const { party, account } = await seedAccount();
    await record(collection("first", [row()], at(1)));
    const disputed = await record(
      collection("second", [row({ providerAmount: -44 })], at(2)),
    );
    const root = await owner();
    const versions = await observations();
    const first = versions.find((entry) => entry.amount === 40)!;
    const second = versions.find((entry) => entry.amount === 44)!;
    expect(disputed.conflicts).toEqual([
      {
        eventId: root.shortcode,
        observationId: second.id,
        providerTransactionId: EVENT,
        reason: "revision_order_unknown",
        status: "new",
      },
    ]);

    await choose(first, second);
    const charge =
      (await owner()).acceptedTransactionId ??
      (
        await seedBankTransaction(ctx.db, {
          accountId: account.id,
          kind: "purchase",
          status: "posted",
          amount: moneyToMinor(44),
          postedDate: "2026-05-04",
          transactionDate: "2026-05-04",
        })
      ).id;
    await getDb(ctx.db)
      .update(sourceTransactionRecord)
      .set({ acceptedTransactionId: charge, accountId: account.id })
      .where(eq(sourceTransactionRecord.id, root.id));
    const money = async () =>
      (
        await getDb(ctx.db)
          .select()
          .from(financialTransaction)
          .where(eq(financialTransaction.id, charge))
      )[0];
    const work = async () =>
      (
        await readRecordWorkQueue(ctx.db, {
          id: root.shortcode,
          memberOnly: true,
          memberPartyId: party.id,
        })
      ).items.filter((item) => item.key.startsWith("statement-revision:"));
    const accepted = await money();
    expect(accepted).toMatchObject({ amount: moneyToMinor(44) });
    expect(await head()).toMatchObject({ id: second.id, reviewState: "ready" });
    expect(await work()).toEqual([]);

    // The replaced version arriving again, even later and elsewhere, is settled.
    const settled = await owner();
    expect(
      await record(collection("first-again", [row()], at(3))),
    ).toMatchObject({ unchanged: 1, conflicts: [] });
    expect(await owner()).toEqual(settled);

    const third = await record(
      collection("third", [row({ providerAmount: -50 })], at(4)),
    );
    expect(third.conflicts).toEqual([
      expect.objectContaining({ eventId: root.shortcode, status: "new" }),
    ]);
    const reopened = await observations();
    expect(reopened).toHaveLength(3);
    for (const entry of reopened)
      expect(entry).toMatchObject({
        current: false,
        reviewState: "revision_order_unknown",
      });
    expect(await work()).toHaveLength(1);
    for (const id of await getDb(ctx.db)
      .select({ id: sourceTransactionRecord.id })
      .from(sourceTransactionRecord))
      expect(
        await reconcileBankTransaction(ctx.db, id.id, { actor: ctx.actor }),
      ).toEqual({ kind: "skipped", reason: "not_current" });
    expect(await money()).toEqual(accepted);
    expect((await owner()).acceptedTransactionId).toBe(charge);

    // Both an exact replay and a known version still report the open review.
    for (const [fingerprint, day] of [
      ["third", 4],
      ["third-again", 5],
    ] as const)
      expect(
        await record(
          collection(fingerprint, [row({ providerAmount: -50 })], at(day)),
        ),
      ).toMatchObject({
        unchanged: 1,
        conflicts: [
          {
            eventId: root.shortcode,
            observationId: third.conflicts[0]!.observationId,
            reason: "revision_order_unknown",
            status: "existing",
          },
        ],
      });
  });

  it("moves the head past a member's choice and keeps the replaced version replaced", async () => {
    await record(collection("first", [row()], at(1)));
    await record(collection("second", [row({ providerAmount: -44 })], at(2)));
    const versions = await observations();
    const first = versions.find((entry) => entry.amount === 40)!;
    await choose(
      first,
      versions.find((entry) => entry.amount === 44)!,
    );
    expect(
      (
        await record(
          collection(
            "reworded",
            [row({ providerAmount: -44, cleansed: "SYNTHETIC CAFE 12" })],
            at(3),
          ),
        )
      ).conflicts,
    ).toEqual([]);
    const current = await head();
    expect(current).toMatchObject({
      rawDescription: "SYNTHETIC CAFE 12",
      reviewState: "ready",
    });
    expect(
      (await observations()).find((entry) => entry.id === first.id),
    ).toMatchObject({
      current: false,
      matchState: "superseded",
      supersededByRowId: current!.id,
    });
    // An earlier wording never returns to the head, and orders nothing.
    const settled = await owner();
    expect(
      (
        await record(
          collection("stale-wording", [row({ providerAmount: -44 })], at(4)),
        )
      ).conflicts,
    ).toEqual([]);
    expect(await owner()).toEqual(settled);
  });

  it("takes an ID-backed Monarch description from its own payload only", async () => {
    await record(
      collection(
        "pending",
        [row({ providerStatus: "pending", cleansed: "PENDING CAFE" })],
        at(1),
      ),
    );
    await record(collection("posted", [row({ cleansed: "CAFE 1234" })], at(2)));
    const settled = await owner();
    // A caller that copies the pending description onto the posted payload.
    expect(
      await record(
        collection(
          "stale-caller",
          [row({ cleansed: "CAFE 1234", rawDescription: "PENDING CAFE" })],
          at(3),
        ),
      ),
    ).toMatchObject({ inserted: 0, unchanged: 1, conflicts: [] });
    expect(await owner()).toMatchObject({
      currentObservationId: settled.currentObservationId,
      version: settled.version,
    });
    expect(await head()).toMatchObject({
      rawDescription: "CAFE 1234",
      providerStatus: "posted",
    });

    const kept = "CALLER DESCRIPTION";
    const payload = (transaction: Record<string, string | null>) => ({
      transaction: { account_id: ACCOUNT, ...transaction },
      account: { id: ACCOUNT },
    });
    const untouched: Record<string, RowOverrides> = {
      "other-transaction": {
        providerData: payload({ id: "unrelated", cleansed_description: "X" }),
      },
      "other-account": {
        providerData: payload({
          id: "other-account",
          account_id: "unrelated",
          cleansed_description: "X",
        }),
      },
      "blank-payload": {
        providerData: payload({
          id: "blank-payload",
          cleansed_description: " ",
        }),
      },
    };
    for (const [id, overrides] of Object.entries(untouched)) {
      await record(
        collection(id, [
          row({
            ...overrides,
            providerTransactionId: id,
            rawDescription: kept,
          }),
        ]),
      );
      expect((await observations(id))[0]?.rawDescription).toBe(kept);
    }
    // A CSV row has no provider ID, so its own description stands.
    await record(
      collection("csv", [
        row({
          providerTransactionId: undefined,
          providerAccountId: undefined,
          rowPosition: 1,
          rawDescription: kept,
          providerData: { cleansed_description: "X" },
        }),
      ]),
    );
    expect(
      (await listSourceTransactionRecords(ctx.db, {})).data.find(
        (entry) => entry.rowPosition === 1,
      )?.rawDescription,
    ).toBe(kept);

    // A merchant standing in for a missing description cannot replace a real one.
    expect(
      (
        await record(
          collection("merchant-only", [row({ cleansed: null })], at(5)),
        )
      ).conflicts,
    ).toMatchObject([{ reason: "revision_order_unknown", status: "new" }]);
  });

  it("replays collections retained under the caller's own description", async () => {
    const digest = (value: string) =>
      createHash("sha256").update(value).digest("hex");
    /** Restore the row intake stored before it read the payload, under one caller description. */
    const retainAsSubmitted = async (id: string, description: string) => {
      const input = collection(
        id,
        [row({ providerTransactionId: id, rawDescription: description })],
        at(1),
      );
      const [sent] = input.rows;
      await recordSourceTransactionRecords(ctx.db, input, ctx.actor);
      const fact = digest(
        JSON.stringify([
          "monarch",
          id,
          ACCOUNT,
          sent!.accountDescriptor,
          sent!.statementDate,
          "-4000",
          "4000",
          sent!.merchant,
          description,
          sent!.sourceCategory,
          sent!.providerStatus,
          null,
        ]),
      );
      const request = digest(
        canonicalJson({
          factFingerprint: fact,
          providerData: sent!.providerData ?? null,
        }),
      );
      const { id: rootId } = await owner(id);
      await historicalEvidenceFixture(ctx.db, async (historical) => {
        await historical.execute(
          sql`UPDATE "SourceTransactionRecord" SET "rawDescription"=${description}, "factFingerprint"=${fact} WHERE id=${rootId}`,
        );
        await historical.execute(
          sql`UPDATE "TransactionImportRecord" SET "requestFingerprint"=${request} WHERE "statementRowId"=${rootId}`,
        );
      });
      const stored = await owner(id);
      expect(stored).toMatchObject({
        rawDescription: description,
        factFingerprint: fact,
      });
      return { input, sent: sent!, stored };
    };
    for (const [id, description] of [
      ["legacy-blank", ""],
      ["legacy-copied", "COPIED BY THE CALLER"],
    ] as const) {
      const { input, sent, stored } = await retainAsSubmitted(id, description);
      expect(await record(input)).toMatchObject({
        inserted: 0,
        unchanged: 1,
        alreadyInThisBatch: 1,
        conflicts: [],
      });
      expect(await owner(id)).toEqual(stored);
      // Changed facts still cannot enter the retained collection.
      await expect(
        recordSourceTransactionRecords(
          ctx.db,
          { ...input, rows: [{ ...sent, providerAmount: -41 }] },
          ctx.actor,
        ),
      ).rejects.toThrow("retained collection");
      // Overlapping collections that prove no order find nothing to dispute.
      for (const fingerprint of [`${id}-overlap`, `${id}-overlap-again`]) {
        expect(
          (
            await record(
              collection(fingerprint, input.rows, {
                observedAt: "2026-05-30T00:00:00Z",
              }),
            )
          ).conflicts,
        ).toEqual([]);
        expect(await owner(id)).toEqual(stored);
      }
      // Once a member replaces the retained row, its re-import stays settled.
      const revised = { ...sent, providerAmount: -41 };
      await record(collection(`${id}-revised`, [revised], at(2)));
      const versions = await observations(id);
      await choose(
        versions.find((entry) => entry.rawDescription === description)!,
        versions.find((entry) => entry.amount === 41)!,
      );
      const chosen = await owner(id);
      expect(chosen.reviewState).toBe("ready");
      expect(
        (await record(collection(`${id}-later`, input.rows, at(3)))).conflicts,
      ).toEqual([]);
      expect(await owner(id)).toEqual(chosen);
    }
    // A later collection reads the payload and settles the wording.
    const settles = await retainAsSubmitted("legacy-settles", "");
    await record(collection("legacy-settled", settles.input.rows, at(2)));
    expect(await head("legacy-settles")).toMatchObject({
      rawDescription: "SYNTHETIC CAFE",
      reviewState: "ready",
    });
  });

  it("orders only harmless rewordings from a demonstrably later collection", async () => {
    await seedAccount();
    await seedAccount({ kind: "loan" }, "synthetic-loan");
    const label = { accountDescriptor: "Unmapped label" };
    const unmapped = (id: string, cleansed: string) => ({
      ...label,
      providerAccountId: "unmapped",
      providerData: {
        transaction: {
          id,
          account_id: "unmapped",
          cleansed_description: cleansed,
        },
      },
    });
    const loan = (id: string, cleansed: string) => ({
      accountDescriptor: "Synthetic loan",
      providerAccountId: "synthetic-loan",
      providerData: {
        transaction: {
          id,
          account_id: "synthetic-loan",
          cleansed_description: cleansed,
        },
      },
    });
    const hold = "UBER *PENDING";
    const cases: {
      id: string;
      from?: RowOverrides;
      to?: RowOverrides;
      later?: Partial<TransactionImportInput>;
      moves: boolean;
    }[] = [
      { id: "same-status", moves: true },
      { id: "unknown-to-posted", from: { providerStatus: null }, moves: true },
      { id: "posted-to-unknown", to: { providerStatus: null }, moves: false },
      {
        id: "unknown-to-pending",
        from: { providerStatus: null },
        to: { providerStatus: "pending" },
        moves: false,
      },
      { id: "no-observed-at", later: {}, moves: false },
      { id: "same-time", later: at(1), moves: false },
      {
        id: "earlier",
        later: { observedAt: "2026-05-30T00:00:00Z" },
        moves: false,
      },
      { id: "amount", to: { providerAmount: -41 }, moves: false },
      { id: "date", to: { statementDate: "2026-05-05" }, moves: false },
      { id: "label", to: { accountDescriptor: "Other card" }, moves: false },
      { id: "merchant", to: { merchant: "Other merchant" }, moves: false },
      { id: "category", to: { sourceCategory: "Groceries" }, moves: false },
      { id: "hold", to: { cleansed: hold }, moves: false },
      {
        id: "kind",
        from: { providerAmount: 40 },
        to: { providerAmount: 40, cleansed: "PAYMENT THANK YOU" },
        moves: false,
      },
      // On the resolved card this wording is still a purchase...
      { id: "card", to: { cleansed: "TRANSFER TO CHECKING" }, moves: true },
      // ...but an unresolved account might be the bank side of a transfer.
      {
        id: "unresolved-kind",
        from: unmapped("unresolved-kind", "FIRST WORDING"),
        to: unmapped("unresolved-kind", "TRANSFER TO CHECKING"),
        moves: false,
      },
      {
        id: "unresolved-safe",
        from: unmapped("unresolved-safe", "FIRST WORDING"),
        to: unmapped("unresolved-safe", "SECOND WORDING"),
        moves: true,
      },
      {
        id: "loan",
        from: loan("loan", "FIRST WORDING"),
        to: loan("loan", "SECOND WORDING"),
        moves: false,
      },
    ];
    const version = (
      id: string,
      cleansed: string,
      overrides: RowOverrides = {},
    ) => row({ providerTransactionId: id, cleansed, ...overrides });
    await record(
      collection(
        "first",
        cases.map(({ id, from }) => version(id, "FIRST WORDING", from)),
        at(1),
      ),
    );
    for (const { id, to, later = at(2), moves } of cases) {
      const before = await owner(id);
      const receipt = await record(
        collection(`later-${id}`, [version(id, "SECOND WORDING", to)], later),
      );
      const after = await owner(id);
      expect({
        id,
        moved:
          after.currentObservationId !== null &&
          after.currentObservationId !== before.currentObservationId,
        reviewState: after.reviewState,
        conflicts: receipt.conflicts.length,
      }).toEqual({
        id,
        moved: moves,
        reviewState: moves ? "ready" : "revision_order_unknown",
        conflicts: moves ? 0 : 1,
      });
    }
  });

  it("keeps a posted head when a later version loses its status", async () => {
    await record(collection("unknown", [row({ providerStatus: null })], at(1)));
    await record(collection("posted", [row()], at(2)));
    const posted = await head();
    expect(posted?.providerStatus).toBe("posted");
    expect(
      await record(
        collection("unknown-again", [row({ providerStatus: null })], at(3)),
      ),
    ).toMatchObject({ unchanged: 1, conflicts: [] });
    expect(await head()).toMatchObject({ id: posted!.id });
  });

  it("reports stronger holds and withdrawals without weakening them", async () => {
    // A payload that contradicts its own row is held on arrival: a preview cannot name it yet.
    const contradictory = collection("contradictory", [
      row({
        providerData: { transaction: { id: "unrelated" } },
        rawDescription: "CONTRADICTORY",
      }),
    ]);
    expect(
      (
        await recordSourceTransactionRecords(
          ctx.db,
          { ...contradictory, dryRun: true },
          ctx.actor,
        )
      ).conflicts,
    ).toEqual([
      {
        eventId: null,
        observationId: null,
        providerTransactionId: EVENT,
        reason: "identity_conflict",
        status: "new",
      },
    ]);
    const { conflicts } = await record(contradictory);
    expect(conflicts[0]?.eventId).toBe((await owner()).shortcode);
    expect(conflicts[0]?.observationId).toBe((await owner()).shortcode);
    expect(
      (
        await record(
          collection("material", [row({ providerAmount: -60 })], at(28)),
        )
      ).conflicts,
    ).toMatchObject([{ reason: "identity_conflict", status: "existing" }]);

    const gone = "synthetic-withdrawn";
    const present = row({ providerTransactionId: gone });
    await record(collection("present", [present], at(1)));
    await record(
      collection(
        "absent",
        [],
        {
          ...at(2),
          rowCountDeclared: 0,
          coverage: {
            account: ACCOUNT,
            from: "2026-05-01",
            to: "2026-05-31",
            visibility: "all",
          },
        },
        { complete: true, confirmedWithdrawals: [gone] },
      ),
    );
    const withdrawn = await owner(gone);
    expect(withdrawn.withdrawnAt).not.toBeNull();
    expect(
      (
        await record(
          collection(
            "returned",
            [row({ providerTransactionId: gone, cleansed: "NEW WORDING" })],
            at(3),
          ),
        )
      ).conflicts,
    ).toMatchObject([{ reason: "reappeared", status: "new" }]);
    expect(await owner(gone)).toMatchObject({
      reviewState: "reappeared",
      withdrawnAt: withdrawn.withdrawnAt,
      currentObservationId: withdrawn.currentObservationId,
    });
  });

  it("names stored observations by the shortcode a read accepts", async () => {
    await record(collection("first", [row()], at(1)));
    const { conflicts } = await record(
      collection("second", [row({ providerAmount: -44 })], at(2)),
    );
    const [stored] = await getDb(ctx.db)
      .select()
      .from(sourceTransactionRecord)
      .where(
        eq(sourceTransactionRecord.shortcode, conflicts[0]!.observationId!),
      );
    expect(stored).toMatchObject({
      eventId: parseEntityId("sourceTransactionRecord", (await owner()).id),
      amount: moneyToMinor(44),
    });
  });
});
