import { createHash } from "node:crypto";

import { parseEntityId } from "@cubby/schemas/identifiers";
import {
  sourceOccurrenceIdentityKind,
  sourceOccurrenceReviewState,
} from "@cubby/schemas/source-occurrence-fields";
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
import { decision } from "~/server/db/tables/field-provenance";
import { canonicalJson } from "~/server/lib/canonical-json";

import { prepareRows } from "./source-intake-stages";
import {
  recordSourceTransactionRecords,
  updateSourceTransactionRecords,
} from "./source-transaction-record";
import {
  historicalEvidenceFixture,
  listSourceTransactionRecords,
} from "./source-transaction-record.fixtures";
import { acceptStatementHistory } from "./statement-history";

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
      | { kind: "stored_value" }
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

  const digest = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  /** Restore the row intake stored before it read the payload, under one caller description. */
  const retainAsSubmitted = async (
    id: string,
    description: string,
    overrides: RowOverrides = {},
  ) => {
    const input = collection(
      id,
      [
        row({
          ...overrides,
          providerTransactionId: id,
          rawDescription: description,
        }),
      ],
      at(1),
    );
    const [sent] = input.rows;
    await recordSourceTransactionRecords(ctx.db, input, ctx.actor);
    const fact = digest(
      JSON.stringify([
        "monarch",
        id,
        sent!.providerAccountId,
        sent!.accountDescriptor,
        sent!.statementDate,
        String(moneyToMinor(sent!.providerAmount)),
        String(moneyToMinor(-sent!.providerAmount)),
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
    await seedAccount();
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
        providerData: payload({
          id: "unrelated",
          cleansed_description: "X",
          original_description: "UNRELATED ORIGINAL",
        }),
      },
      "other-account": {
        providerData: payload({
          id: "other-account",
          account_id: "unrelated",
          cleansed_description: "X",
          originalStatement: "UNRELATED ORIGINAL",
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
    await record(
      collection("blank-mismatched-original", [
        row({
          providerTransactionId: "blank-mismatched-original",
          rawDescription: "",
          providerData: payload({
            id: "unrelated",
            original_description: "UNRELATED ORIGINAL",
          }),
        }),
      ]),
    );
    expect(await head("blank-mismatched-original")).toMatchObject({
      rawDescription: "",
    });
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

  it("keeps a verified original authorization hold out of the ledger, including retained cleansed text", async () => {
    const { party, account } = await seedAccount();
    const hold = "UBER * PENDING";
    const providerData = (id: string, original: Record<string, string>) => ({
      transaction: {
        id,
        account_id: ACCOUNT,
        cleansed_description: "Uber",
        ...original,
      },
    });
    const postedWork = async (id: string) => {
      const event = await owner(id);
      return (
        await readRecordWorkQueue(ctx.db, {
          id: event.shortcode,
          memberOnly: true,
          memberPartyId: party.id,
        })
      ).items.filter((item) => item.key.startsWith("statement-posted:"));
    };
    const assertNotBooked = async (id: string) => {
      const event = await owner(id);
      expect(event.acceptedTransactionId).toBeNull();
      expect(event.accountId).toBe(account.id);
      await expect(
        reconcileBankTransaction(ctx.db, event.currentObservationId!, {
          actor: ctx.actor,
        }),
      ).resolves.toEqual({ kind: "skipped", reason: "authorization_hold" });
      expect(await owner(id)).toEqual(event);
      expect(await postedWork(id)).toEqual([]);
    };
    for (const [id, rawDescription, originalField] of [
      ["blank-hold", "", "original_description"],
      ["populated-hold", "Uber", "originalStatement"],
      ["caller-hold", hold, null],
      ["caller-tab-hold", "\tUBER * PENDING", null],
      ["caller-nbsp-hold", "\u00a0UBER * PENDING", null],
    ] as const) {
      await record(
        collection(
          id,
          [
            row({
              providerTransactionId: id,
              rawDescription,
              providerData: providerData(
                id,
                originalField ? { [originalField]: hold } : {},
              ),
            }),
          ],
          at(1),
        ),
      );
      expect(await head(id)).toMatchObject({
        rawDescription: originalField ? hold : rawDescription,
      });
      await assertNotBooked(id);
    }

    const blankOriginalId = "blank-original-tab-hold";
    await record(
      collection(
        blankOriginalId,
        [
          row({
            providerTransactionId: blankOriginalId,
            rawDescription: "\tUBER * PENDING",
            providerData: providerData(blankOriginalId, {
              original_description: "\ufeff",
            }),
          }),
        ],
        at(1),
      ),
    );
    await assertNotBooked(blankOriginalId);
    const preview = await acceptStatementHistory(ctx.db, ctx.actor, {
      accounts: "all",
      preview: true,
    });
    expect(
      Object.values(preview.preview!.accounts).every(
        (entry) => entry.wouldAccept === 0,
      ),
    ).toBe(true);

    const retainedId = "retained-cleansed-hold";
    const retained = await retainAsSubmitted(retainedId, "Uber", {
      providerData: providerData(retainedId, { original_description: hold }),
    });
    expect(await record(retained.input)).toMatchObject({
      inserted: 0,
      unchanged: 1,
      alreadyInThisBatch: 1,
      conflicts: [],
    });
    expect(await owner(retainedId)).toEqual(retained.stored);
    await assertNotBooked(retainedId);

    const postedId = "posted-with-unrelated-original";
    await record(
      collection(postedId, [
        row({
          providerTransactionId: postedId,
          rawDescription: "Uber",
          providerData: providerData(postedId, {}),
        }),
      ]),
    );
    const posted = await owner(postedId);
    await historicalEvidenceFixture(ctx.db, (historical) =>
      historical.execute(sql`UPDATE "SourceTransactionRecord"
        SET "providerData"=${JSON.stringify(providerData("unrelated", { original_description: hold }))}::jsonb
        WHERE id=${posted.currentObservationId}`),
    );
    expect(await postedWork(postedId)).toHaveLength(1);

    const unprovenCharge = await record(
      collection("caller-hold-undated-charge", [
        row({
          providerTransactionId: "caller-hold",
          rawDescription: "Uber",
          providerData: providerData("caller-hold", {}),
        }),
      ]),
    );
    expect(unprovenCharge).toMatchObject({
      inserted: 1,
      conflicts: [{ reason: "revision_order_unknown" }],
    });
  });

  it("does not promote an accepted pending charge from a later authorization hold", async () => {
    const { account } = await seedAccount();
    const id = "accepted-before-hold";
    await record(
      collection(
        "accepted-pending",
        [
          row({
            providerTransactionId: id,
            cleansed: "Uber",
            providerStatus: "pending",
          }),
        ],
        at(1),
      ),
    );
    const first = await owner(id);
    const charge = await seedBankTransaction(ctx.db, {
      accountId: account.id,
      kind: "purchase",
      status: "pending",
      amount: moneyToMinor(40),
      postedDate: null,
      transactionDate: "2026-05-04",
    });
    await getDb(ctx.db)
      .update(sourceTransactionRecord)
      .set({ acceptedTransactionId: charge.id, accountId: account.id })
      .where(eq(sourceTransactionRecord.id, first.id));
    await record(
      collection(
        "posted-hold",
        [
          row({
            providerTransactionId: id,
            cleansed: "Uber",
            providerStatus: "posted",
            providerData: {
              transaction: {
                id,
                account_id: ACCOUNT,
                cleansed_description: "Uber",
                original_description: "UBER * PENDING",
              },
            },
          }),
        ],
        at(2),
      ),
    );
    const event = await owner(id);
    await expect(
      reconcileBankTransaction(ctx.db, event.currentObservationId!, {
        actor: ctx.actor,
      }),
    ).resolves.toEqual({ kind: "skipped", reason: "authorization_hold" });
    const preview = await acceptStatementHistory(ctx.db, ctx.actor, {
      accounts: "all",
      preview: true,
    });
    expect(
      Object.values(preview.preview!.accounts).every(
        (entry) => entry.wouldAccept === 0,
      ),
    ).toBe(true);
    await acceptStatementHistory(ctx.db, ctx.actor, { accounts: "all" });
    const [saved] = await getDb(ctx.db)
      .select()
      .from(financialTransaction)
      .where(eq(financialTransaction.id, charge.id));
    expect(saved?.status).toBe("pending");
  });

  it("replays collections retained under the caller's own description", async () => {
    await seedAccount();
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
        versions.find(
          (entry) =>
            entry.amount === 40 && entry.rawDescription === description,
        )!,
        versions.find((entry) => entry.amount === 41)!,
      );
      const chosen = await owner(id);
      expect(chosen.reviewState).toBe("ready");
      expect(
        (await record(collection(`${id}-later`, input.rows, at(3)))).conflicts,
      ).toEqual([]);
      expect(await owner(id)).toEqual(chosen);
    }
    // A display description leaves the original blank until the payload supplies it.
    const settles = await retainAsSubmitted("legacy-settles", "");
    await record(collection("legacy-display-only", settles.input.rows, at(2)));
    expect(await head("legacy-settles")).toMatchObject({
      rawDescription: "",
      reviewState: "ready",
    });
    await record(
      collection(
        "legacy-settled",
        [
          {
            ...settles.sent,
            providerData: {
              transaction: {
                id: "legacy-settles",
                account_id: ACCOUNT,
                cleansed_description: "Cafe",
                original_description: "SYNTHETIC CAFE",
              },
            },
          },
        ],
        at(3),
      ),
    );
    expect(await head("legacy-settles")).toMatchObject({
      rawDescription: "SYNTHETIC CAFE",
      reviewState: "ready",
    });
  });

  it("retains a later settlement when the old hold has the same stored description and facts", async () => {
    await seedAccount();
    const id = "legacy-hold-settlement";
    const payload = (original: string) => ({
      transaction: {
        id,
        account_id: ACCOUNT,
        cleansed_description: "Uber",
        original_description: original,
      },
    });
    const hold = await retainAsSubmitted(id, "Uber", {
      providerData: payload("UBER * PENDING"),
    });
    const settlement = collection(
      "later-settlement",
      [{ ...hold.sent, providerData: payload("Uber") }],
      at(2),
    );
    const [prepared] = await prepareRows(settlement);
    await historicalEvidenceFixture(ctx.db, (historical) =>
      historical.execute(sql`UPDATE "FinancialEvidenceAlias" SET value=${prepared!.externalId}
        WHERE "observationId"=${hold.stored.id} AND kind='externalId'`),
    );
    const first = await record(settlement);
    expect(first).toMatchObject({ inserted: 1, revised: 1, conflicts: [] });
    const settled = await owner(id);
    expect(settled.currentObservationId).not.toBe(
      hold.stored.currentObservationId,
    );
    expect(await head(id)).toMatchObject({
      rawDescription: "Uber",
      reviewState: "ready",
    });
    expect(
      new Set((await observations(id)).map((entry) => entry.externalId)).size,
    ).toBe(2);
    expect(await record(settlement)).toMatchObject({
      inserted: 0,
      alreadyInThisBatch: 1,
      conflicts: [],
    });
    expect(
      await record(
        collection("overlapping-settlement", settlement.rows, at(3)),
      ),
    ).toMatchObject({
      inserted: 0,
      alreadyInAnotherBatch: 1,
      conflicts: [],
    });
    expect(await observations(id)).toHaveLength(2);
    expect(await owner(id)).toMatchObject({
      currentObservationId: settled.currentObservationId,
    });
    expect(await record(hold.input)).toMatchObject({
      inserted: 0,
      alreadyInThisBatch: 1,
      conflicts: [],
    });
    expect(await owner(id)).toMatchObject({
      currentObservationId: settled.currentObservationId,
    });
    await expect(
      reconcileBankTransaction(ctx.db, settled.currentObservationId!, {
        actor: ctx.actor,
      }),
    ).resolves.toMatchObject({ kind: "created" });
  });

  it("holds an existing charge when a retained collection replays with contrary authorization evidence", async () => {
    await seedAccount();
    const id = "contrary-replayed-hold";
    const input = collection(
      id,
      [row({ providerTransactionId: id, cleansed: "Uber" })],
      at(1),
    );
    const initial = await record(input);
    const original = await owner(id);
    const incoming = {
      ...input,
      rows: [{ ...input.rows[0]!, rawDescription: "UBER * PENDING" }],
    };
    const held = await record(incoming);
    expect(held).toMatchObject({
      batchId: initial.batchId,
      inserted: 0,
      rowCountStored: 1,
      conflicts: [{ reason: "revision_order_unknown", status: "new" }],
    });
    expect(await owner(id)).toMatchObject({
      factFingerprint: original.factFingerprint,
      rawDescription: "Uber",
      acceptedTransactionId: null,
      reviewState: "revision_order_unknown",
    });
    expect(
      await reconcileBankTransaction(ctx.db, original.id, { actor: ctx.actor }),
    ).toEqual({
      kind: "skipped",
      reason: "not_current",
    });
    expect(await record(incoming)).toMatchObject({
      inserted: 0,
      conflicts: [{ reason: "revision_order_unknown", status: "existing" }],
    });
    expect(await record(input)).toMatchObject({
      inserted: 0,
      alreadyInThisBatch: 1,
      conflicts: [{ reason: "revision_order_unknown", status: "existing" }],
    });
  });

  it("orders only harmless rewordings from a demonstrably later collection", async () => {
    await seedAccount();
    await seedAccount({ kind: "loan" }, "synthetic-loan");
    await seedAccount(
      { kind: "bank_account", accountType: "checking" },
      "synthetic-bank",
    );
    await seedAccount({ kind: "stored_value" }, "synthetic-wallet");
    const on =
      (accountDescriptor: string, account: string) =>
      (id: string, cleansed: string) => ({
        accountDescriptor,
        providerAccountId: account,
        providerData: {
          transaction: {
            id,
            account_id: account,
            cleansed_description: cleansed,
          },
        },
        rawDescription: cleansed,
      });
    const unmapped = on("Unmapped label", "unmapped");
    const loan = on("Synthetic loan", "synthetic-loan");
    const bank = on("Synthetic bank", "synthetic-bank");
    const wallet = on("Synthetic wallet", "synthetic-wallet");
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
      // Wording that can name an own account may be one side of a transfer.
      {
        id: "movement",
        to: { cleansed: "TRANSFER TO CHECKING" },
        moves: false,
      },
      // An unresolved account can be anything, a loan or a wallet included.
      {
        id: "unresolved",
        from: unmapped("unresolved", "FIRST WORDING"),
        to: unmapped("unresolved", "SECOND WORDING"),
        moves: false,
      },
      {
        id: "unresolved-escrow",
        from: unmapped("unresolved-escrow", "PAYMENT"),
        to: unmapped("unresolved-escrow", "PROPERTY TAX DISBURSEMENT"),
        moves: false,
      },
      {
        id: "unresolved-wallet",
        from: unmapped("unresolved-wallet", "VENMO"),
        to: unmapped("unresolved-wallet", "CASH OUT"),
        moves: false,
      },
      ...(
        [
          ["bank-safe", "FIRST WORDING", "SECOND WORDING", true],
          ["bank-rail", "FIRST WORDING", "VENMO SECOND WORDING", false],
          ["bank-own-account", "VENMO", "TRANSFER TO VENMO", false],
          // On a rail for people, the wording can name someone else.
          ["bank-off-rail", "VENMO FIRST WORDING", "SECOND WORDING", false],
          ["bank-person", "VENMO ALICE", "VENMO BOB", false],
          ["bank-check", "CHECK 101", "CHECK 102", false],
          ["bank-paypal", "PP*FIRST WORDING", "PP*SECOND WORDING", false],
          ["bank-splitwise", "SPLITWISE ALICE", "SPLITWISE BOB", false],
        ] as const
      ).map(([id, before, after, moves]) => ({
        id,
        from: bank(id, before),
        to: bank(id, after),
        moves,
      })),
      {
        id: "bank-rail-merchant",
        from: { ...bank("bank-rail-merchant", "ONE"), merchant: "PayPal" },
        to: { ...bank("bank-rail-merchant", "TWO"), merchant: "PayPal" },
        moves: false,
      },
      {
        id: "wallet",
        from: wallet("wallet", "FIRST WORDING"),
        to: wallet("wallet", "SECOND WORDING"),
        moves: false,
      },
      {
        id: "bank-transfer-rail",
        from: {
          ...bank("bank-transfer-rail", "ONLINE PAYMENT"),
          sourceCategory: "Transfer",
        },
        to: {
          ...bank("bank-transfer-rail", "VENMO PAYMENT"),
          sourceCategory: "Transfer",
        },
        moves: false,
      },
      // Only this payload's own description may replace a stored one.
      {
        id: "blank-detail",
        to: { cleansed: null, rawDescription: "Synthetic merchant" },
        moves: false,
      },
      {
        id: "blank-detail-merchant",
        to: { cleansed: " ", rawDescription: "" },
        moves: false,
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
    const outcomes: unknown[] = [];
    for (const { id, to, later = at(2) } of cases) {
      const before = await owner(id);
      const receipt = await record(
        collection(`later-${id}`, [version(id, "SECOND WORDING", to)], later),
      );
      const after = await owner(id);
      outcomes.push({
        id,
        moved:
          after.currentObservationId !== null &&
          after.currentObservationId !== before.currentObservationId,
        reviewState: after.reviewState,
        conflicts: receipt.conflicts.length,
      });
    }
    expect(outcomes).toEqual(
      cases.map(({ id, moves }) => ({
        id,
        moved: moves,
        reviewState: moves ? "ready" : "revision_order_unknown",
        conflicts: moves ? 0 : 1,
      })),
    );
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

  it("reads the account a decision or the accepted charge names, not the stored one", async () => {
    const { account: card } = await seedAccount();
    const { account: loan } = await seedAccount(
      { kind: "loan" },
      "synthetic-loan",
    );
    const version = (id: string, cleansed: string) =>
      row({ providerTransactionId: id, cleansed });
    const ids = ["decided-loan", "cleared", "accepted-loan", "decided-card"];
    await record(
      collection(
        "first",
        ids.map((id) => version(id, "FIRST WORDING")),
        at(1),
      ),
    );
    const decide = async (id: string, value: string | null) =>
      getDb(ctx.db)
        .insert(decision)
        .values({
          channel: "assignment",
          kind: value === null ? "none" : "set",
          subject: `bank:${(await owner(id)).id}`,
          slot: "accountId",
          field: "accountId",
          value,
          other: null,
          actorKind: "system",
        });
    await decide("decided-loan", loan.id);
    await decide("cleared", null);
    const charge = await seedBankTransaction(ctx.db, {
      accountId: loan.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(40),
      postedDate: "2026-05-04",
      transactionDate: "2026-05-04",
    });
    await getDb(ctx.db)
      .update(sourceTransactionRecord)
      .set({ acceptedTransactionId: charge.id })
      .where(eq(sourceTransactionRecord.id, (await owner("accepted-loan")).id));
    await getDb(ctx.db)
      .update(sourceTransactionRecord)
      .set({ accountId: loan.id })
      .where(eq(sourceTransactionRecord.id, (await owner("decided-card")).id));
    await decide("decided-card", card.id);
    await record(
      collection(
        "second",
        ids.map((id) => version(id, "SECOND WORDING")),
        at(2),
      ),
    );
    expect(
      Object.fromEntries(
        await Promise.all(
          ids.map(async (id) => [id, (await owner(id)).reviewState] as const),
        ),
      ),
    ).toEqual({
      "decided-loan": "revision_order_unknown",
      cleared: "revision_order_unknown",
      "accepted-loan": "revision_order_unknown",
      "decided-card": "ready",
    });
  });

  it("keeps one version of a retained row until a later collection corrects its wording", async () => {
    await seedAccount();
    await seedAccount({ kind: "loan" }, "synthetic-loan");
    const id = "legacy";
    const { input, stored } = await retainAsSubmitted(id, "COPIED", {
      cleansed: "CAFE",
    });
    const undated = collection("undated", input.rows);
    const older = collection("older", input.rows, {
      observedAt: "2026-05-30T00:00:00Z",
    });
    for (const request of [undated, older]) {
      expect(await record(request)).toMatchObject({
        inserted: 0,
        alreadyInAnotherBatch: 1,
        conflicts: [],
      });
      // The membership holds the request as submitted, so it alone replays.
      expect(await record(request)).toMatchObject({
        inserted: 0,
        alreadyInThisBatch: 1,
        rowCountStored: 1,
      });
      await expect(
        recordSourceTransactionRecords(
          ctx.db,
          {
            ...request,
            rows: [
              row({
                providerTransactionId: id,
                rawDescription: "COPIED",
                cleansed: "CAFE 12",
              }),
            ],
          },
          ctx.actor,
        ),
      ).rejects.toThrow("retained collection");
    }
    expect(await owner(id)).toEqual(stored);
    expect(await observations(id)).toHaveLength(1);

    const corrected = collection("corrected", input.rows, at(2));
    expect(await record(corrected)).toMatchObject({
      inserted: 1,
      conflicts: [],
    });
    const settled = await owner(id);
    expect(await head(id)).toMatchObject({
      rawDescription: "CAFE",
      reviewState: "ready",
    });
    // Every earlier collection still replays its own version.
    for (const request of [input, undated, older, corrected])
      expect(await record(request)).toMatchObject({
        inserted: 0,
        alreadyInThisBatch: 1,
        conflicts: [],
      });
    expect(await owner(id)).toEqual(settled);

    // A blank description already books under its payload, so filling it in
    // changes nothing even where another wording would need review.
    const blank = await retainAsSubmitted("legacy-blank", "", {
      accountDescriptor: "Unmapped label",
      providerAccountId: "unmapped",
      providerData: {
        transaction: {
          id: "legacy-blank",
          account_id: "unmapped",
          cleansed_description: "Checking transfer",
          original_description: "TRANSFER TO CHECKING",
        },
      },
    });
    expect(
      (await record(collection("filled", blank.input.rows, at(2)))).conflicts,
    ).toEqual([]);
    expect(await head("legacy-blank")).toMatchObject({
      rawDescription: "TRANSFER TO CHECKING",
    });

    // A reading that books differently is a question, whenever it arrives.
    for (const [held, description, overrides] of [
      [
        "legacy-kind",
        "COPIED",
        { providerAmount: 40, cleansed: "PAYMENT THANK YOU" },
      ],
      [
        "legacy-loan",
        "PAYMENT",
        {
          accountDescriptor: "Synthetic loan",
          providerAccountId: "synthetic-loan",
          providerData: {
            transaction: {
              id: "legacy-loan",
              account_id: "synthetic-loan",
              cleansed_description: "PROPERTY TAX DISBURSEMENT",
            },
          },
        },
      ],
    ] as const) {
      const legacy = await retainAsSubmitted(held, description, overrides);
      expect(
        await record(
          collection(
            `${held}-again`,
            legacy.input.rows,
            held === "legacy-loan" ? at(2) : {},
          ),
        ),
      ).toMatchObject({
        inserted: 1,
        conflicts: [{ reason: "revision_order_unknown", status: "new" }],
      });
    }
  });

  it("joins a re-import of a replaced retained row to that row", async () => {
    await seedAccount();
    const id = "legacy";
    const { input, stored } = await retainAsSubmitted(id, "COPIED", {
      cleansed: "CAFE",
    });
    await record(
      collection(
        "revised",
        [{ ...input.rows[0]!, providerAmount: -41 }],
        at(2),
      ),
    );
    const versions = await observations(id);
    await choose(
      versions.find((entry) => entry.amount === 40)!,
      versions.find((entry) => entry.amount === 41)!,
    );
    const chosen = await owner(id);
    const again = collection("again", input.rows, at(3));
    for (let replay = 0; replay < 2; replay += 1)
      expect(await record(again)).toMatchObject({ inserted: 0, conflicts: [] });
    expect(await owner(id)).toEqual(chosen);
    const after = await observations(id);
    expect(after).toHaveLength(2);
    expect(after.find((entry) => entry.id === stored.shortcode)).toMatchObject({
      matchState: "superseded",
    });
  });

  it("orders nothing by a collection that gives no observation time", async () => {
    await seedAccount();
    const pending = row({ providerStatus: "pending" });
    const cases: Record<
      string,
      { from?: RowOverrides; to?: RowOverrides; reviewState: string }
    > = {
      same: { reviewState: "ready" },
      annotated: { to: { providerNotes: "note" }, reviewState: "ready" },
      settles: {
        from: { providerStatus: "pending" },
        to: { providerAmount: -44 },
        reviewState: "revision_order_unknown",
      },
    };
    for (const [id, { from, to, reviewState }] of Object.entries(cases)) {
      const named = { providerTransactionId: id };
      await record(collection(`${id}-1`, [row({ ...named, ...from })], at(1)));
      const before = await owner(id);
      const undated = collection(`${id}-undated`, [row({ ...named, ...to })]);
      const receipt = await record(undated);
      expect(receipt.refreshed).toBe(0);
      const after = await owner(id);
      expect({
        id,
        reviewState: after.reviewState,
        lastObservedAt: after.lastObservedAt,
      }).toEqual({ id, reviewState, lastObservedAt: before.lastObservedAt });
      // Resuming with or without a time replays; only the exact time may be named.
      await record(undated);
      expect(await owner(id)).toEqual(after);
    }
    // The same evidence at a stated time still orders.
    await record(
      collection(
        "annotated-later",
        [row({ providerTransactionId: "annotated", providerNotes: "note" })],
        at(2),
      ),
    );
    expect(await head("annotated")).toMatchObject({ providerNotes: "note" });

    await record(collection("present", [pending], at(1)));
    const coverage = {
      account: ACCOUNT,
      from: "2026-05-01",
      to: "2026-05-31",
      visibility: "all" as const,
    };
    const absent = (
      fingerprint: string,
      overrides: Partial<TransactionImportInput>,
    ) =>
      collection(
        fingerprint,
        [],
        { rowCountDeclared: 0, coverage, ...overrides },
        { complete: true, confirmedWithdrawals: [EVENT] },
      );
    await expect(
      recordSourceTransactionRecords(
        ctx.db,
        absent("absent-undated", {}),
        ctx.actor,
      ),
    ).rejects.toThrow("observedAt");
    const stated = absent("absent", at(2));
    await record(stated);
    const withdrawn = await owner();
    expect(withdrawn.withdrawnAt).not.toBeNull();
    const { observedAt: _stated, ...unstated } = stated.import;
    expect(await record({ ...stated, import: unstated })).toMatchObject({
      withdrawn: 0,
      completed: true,
    });
    await record(collection("returned-undated", [pending]));
    expect(await owner()).toEqual(withdrawn);
    expect(
      (await record(collection("returned", [pending], at(3)))).conflicts,
    ).toMatchObject([{ reason: "reappeared" }]);
  });

  it("lets a tip post after a pending charge arrives without a status", async () => {
    await record(
      collection("pending", [row({ providerStatus: "pending" })], at(1)),
    );
    const pending = await owner();
    await record(collection("unknown", [row({ providerStatus: null })], at(5)));
    expect(await owner()).toEqual(pending);
    expect(
      (
        await record(
          collection("tipped", [row({ providerAmount: -48 })], at(4)),
        )
      ).conflicts,
    ).toEqual([]);
    expect(await head()).toMatchObject({
      amount: 48,
      providerStatus: "posted",
      reviewState: "ready",
    });
  });

  it("forgets an old replacement once a member picks or releases that version", async () => {
    const amounts = { A: -40, B: -44, C: -50, D: -60 };
    type Name = keyof typeof amounts;
    const arrive = (name: Name, day: number) =>
      record(
        collection(
          `${name}-${day}`,
          [row({ providerAmount: amounts[name] })],
          at(day),
        ),
      );
    const version = async (name: Name) =>
      (await observations()).find((entry) => entry.amount === -amounts[name])!;
    const replace = async (from: Name, to: Name) =>
      choose(await version(from), await version(to));
    await arrive("A", 1);
    await arrive("B", 2);
    await replace("A", "B");
    // B now stands for A, so A cannot in turn stand for B.
    await expect(replace("B", "A")).rejects.toThrow("cycle");
    await arrive("C", 3);
    await replace("C", "A");
    await arrive("D", 4);
    await replace("B", "D");
    // Nobody replaced A since choosing it, so it reads as open evidence.
    expect(await version("A")).toMatchObject({ supersededByRowId: null });
    expect(await version("C")).toMatchObject({ matchState: "superseded" });
    expect((await arrive("A", 5)).conflicts).toMatchObject([
      { reason: "revision_order_unknown", status: "new" },
    ]);
    await replace("A", "D");
    expect((await arrive("A", 6)).conflicts).toEqual([]);

    // Releasing a version undoes its replacement and lets it be chosen again.
    const released = await version("A");
    await updateSourceTransactionRecords(
      ctx.db,
      {
        selector: {
          source: released.source,
          externalIds: [released.externalId],
        },
        data: { supersededByExternalId: null },
      },
      ctx.actor,
    );
    expect(await version("A")).toMatchObject({ supersededByRowId: null });
    await replace("D", "A");
    expect(await head()).toMatchObject({ amount: 40, reviewState: "ready" });
  });

  it("reports only this source's provider events for a confirmed withdrawal", async () => {
    await record(collection("present", [row()], at(1)));
    const charge = await seedBankTransaction(ctx.db, {
      accountId: (await seedAccount()).account.id,
      kind: "purchase",
      status: "posted",
      amount: moneyToMinor(40),
      postedDate: "2026-05-04",
      transactionDate: "2026-05-04",
    });
    // Another source's held copy of the same charge, under the same provider id.
    await record(
      collection("copy", [row({ rowPosition: 1 })], {
        ...at(1),
        source: "copilot",
      }),
    );
    const root = await owner();
    await getDb(ctx.db)
      .update(sourceTransactionRecord)
      .set({ acceptedTransactionId: charge.id })
      .where(eq(sourceTransactionRecord.id, root.id));
    await historicalEvidenceFixture(ctx.db, (historical) =>
      historical.execute(
        sql`UPDATE "SourceTransactionRecord" SET "acceptedTransactionId"=${charge.id}, "identityKind"=${sourceOccurrenceIdentityKind.enum.provider}, "identityScope"='provider:copilot',
          "providerIdentity"=${EVENT}, "physicalImportId"=NULL, "physicalPosition"=NULL, "reviewState"=${sourceOccurrenceReviewState.enum.revision_order_unknown}
          WHERE source='copilot' AND "identityKind" IS NOT NULL`,
      ),
    );
    expect(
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
          { complete: true, confirmedWithdrawals: [EVENT] },
        ),
      ),
    ).toMatchObject({ withdrawn: 1, conflicts: [] });
  });

  it("reads every account choice booking reads, and keeps one the new version would lose", async () => {
    const { account: card } = await seedAccount();
    const { account: loan } = await seedAccount(
      { kind: "loan" },
      "synthetic-loan",
    );
    const { account: other } = await seedAccount(
      { kind: "credit_card", network: "visa" },
      "synthetic-other",
    );
    type Subject = "bank" | "event" | "record" | "charge";
    const cases: {
      id: string;
      choices: [Subject, { shortcode: string }][];
      to?: RowOverrides;
      moves: boolean;
    }[] = [
      { id: "none", choices: [], moves: true },
      { id: "event-loan", choices: [["event", loan]], moves: false },
      { id: "record-loan", choices: [["record", loan]], moves: false },
      { id: "charge-loan", choices: [["charge", loan]], moves: false },
      // The newest choice wins, whichever subject holds it.
      {
        id: "newest-loan",
        choices: [
          ["bank", card],
          ["event", loan],
        ],
        moves: false,
      },
      {
        id: "newest-card",
        choices: [
          ["event", loan],
          ["bank", card],
        ],
        moves: true,
      },
      // A choice made on one version is not read for the next.
      { id: "record-same", choices: [["record", card]], moves: true },
      { id: "record-other", choices: [["record", other]], moves: false },
      {
        id: "record-annotated",
        choices: [["record", other]],
        to: { cleansed: "PAYMENT", providerNotes: "note" },
        moves: false,
      },
      {
        id: "event-annotated",
        choices: [["event", other]],
        to: { cleansed: "PAYMENT", providerNotes: "note" },
        moves: true,
      },
    ];
    const versions = (
      fingerprint: string,
      day: number,
      overrides: (entry: (typeof cases)[number]) => RowOverrides,
    ) =>
      record(
        collection(
          fingerprint,
          cases.map((entry) =>
            row({ providerTransactionId: entry.id, ...overrides(entry) }),
          ),
          at(day),
        ),
      );
    await versions("first", 1, () => ({ cleansed: "OPENING WORDING" }));
    // The current version is then no longer the event's own first row.
    await versions("second", 2, () => ({ cleansed: "PAYMENT" }));
    for (const { id, choices } of cases) {
      const event = await owner(id);
      expect(event.currentObservationId).not.toBe(event.id);
      const charge = choices.some(([subject]) => subject === "charge")
        ? await seedBankTransaction(ctx.db, {
            accountId: card.id,
            kind: "purchase",
            status: "posted",
            amount: moneyToMinor(40),
            postedDate: "2026-05-04",
            transactionDate: "2026-05-04",
          })
        : null;
      if (charge)
        await getDb(ctx.db)
          .update(sourceTransactionRecord)
          .set({ acceptedTransactionId: charge.id })
          .where(eq(sourceTransactionRecord.id, event.id));
      const subjects: Record<Subject, string> = {
        bank: `bank:${event.id}`,
        event: `sourceTransactionRecord:${event.id}`,
        record: `sourceTransactionRecord:${event.currentObservationId}`,
        charge: `financialTransaction:${charge?.id}`,
      };
      for (const [subject, account] of choices)
        await getDb(ctx.db).insert(decision).values({
          channel: "assignment",
          kind: "set",
          subject: subjects[subject],
          slot: "accountId",
          field: "accountId",
          value: account.shortcode,
          other: null,
          actorKind: "member",
        });
    }
    const before = new Map(
      await Promise.all(
        cases.map(
          async ({ id }) =>
            [id, (await owner(id)).currentObservationId] as const,
        ),
      ),
    );
    await versions(
      "third",
      3,
      ({ to }) => to ?? { cleansed: "PROPERTY TAX DISBURSEMENT" },
    );
    expect(
      await Promise.all(
        cases.map(async ({ id }) => {
          const event = await owner(id);
          return {
            id,
            moved:
              event.currentObservationId !== null &&
              event.currentObservationId !== before.get(id),
            reviewState: event.reviewState,
          };
        }),
      ),
    ).toEqual(
      cases.map(({ id, moves }) => ({
        id,
        moved: moves,
        reviewState: moves ? "ready" : "revision_order_unknown",
      })),
    );
  });

  it("keeps a re-exported version that holds its own account choice", async () => {
    await seedAccount();
    const { account: loan } = await seedAccount(
      { kind: "loan" },
      "synthetic-loan",
    );
    const exported = (fingerprint: string, day: number) =>
      record(
        collection(
          fingerprint,
          [row({ rowPosition: 1, providerTransactionId: null })],
          { ...at(day), source: "copilot" },
        ),
      );
    const event = async () => {
      const [found] = await getDb(ctx.db)
        .select()
        .from(sourceTransactionRecord)
        .where(isNotNull(sourceTransactionRecord.identityKind));
      return found!;
    };
    await exported("first", 1);
    await exported("second", 2);
    const moved = await event();
    expect(moved.currentObservationId).not.toBe(moved.id);
    await getDb(ctx.db)
      .insert(decision)
      .values({
        channel: "assignment",
        kind: "set",
        subject: `sourceTransactionRecord:${moved.currentObservationId}`,
        slot: "accountId",
        field: "accountId",
        value: loan.shortcode,
        other: null,
        actorKind: "member",
      });
    expect((await exported("third", 3)).conflicts).toEqual([]);
    expect(await event()).toMatchObject({
      currentObservationId: moved.currentObservationId,
      reviewState: "ready",
    });
  });

  it("keeps a hold that loses its status, and still settles it", async () => {
    const HOLD = "UBER *PENDING";
    const TRIP = "UBER TRIP";
    type Step = [
      day: number,
      cleansed: string,
      status: "pending" | "posted" | null,
      amount: number,
    ];
    type Outcome = { step: Step; reviewState: string } | "held";
    const cases: { id: string; steps: Step[]; ends: Outcome }[] = [];
    const add = (id: string, steps: Step[], end: number | "held") =>
      cases.push({
        id,
        steps,
        ends:
          end === "held" ? end : { step: steps[end]!, reviewState: "ready" },
      });
    add(
      "pending-lost-then-earlier-trip",
      [
        [1, HOLD, "pending", -40],
        [5, HOLD, null, -40],
        [4, TRIP, "posted", -48],
      ],
      2,
    );
    add(
      "posted-lost-then-earlier-trip",
      [
        [1, HOLD, "posted", -40],
        [5, HOLD, null, -40],
        [4, TRIP, "posted", -48],
      ],
      2,
    );
    add(
      "posted-to-pending",
      [
        [1, HOLD, "posted", -40],
        [5, HOLD, "pending", -40],
      ],
      0,
    );
    add(
      "settles-without-status",
      [
        [1, HOLD, "pending", -40],
        [2, TRIP, null, -48],
      ],
      1,
    );
    add(
      "posted-hold-settles-without-status",
      [
        [1, HOLD, "posted", -40],
        [2, TRIP, null, -48],
      ],
      1,
    );
    add(
      "new-hold",
      [
        [1, HOLD, "pending", -40],
        [2, HOLD, "pending", -44],
        [3, TRIP, "posted", -48],
      ],
      2,
    );
    add(
      "gains-status",
      [
        [1, HOLD, null, -40],
        [2, HOLD, "pending", -44],
      ],
      1,
    );
    // Neither the amount nor the lost status says which hold stands.
    add(
      "new-hold-without-status",
      [
        [1, HOLD, "pending", -40],
        [2, HOLD, null, -44],
      ],
      "held",
    );
    const outcomes: unknown[] = [];
    for (const { id, steps } of cases) {
      for (const [
        index,
        [day, cleansed, providerStatus, amount],
      ] of steps.entries())
        await record(
          collection(
            `${id}-${index}`,
            [
              row({
                providerTransactionId: id,
                cleansed,
                providerStatus,
                providerAmount: amount,
              }),
            ],
            at(day),
          ),
        );
      const event = await owner(id);
      const current = await head(id);
      outcomes.push({
        id,
        reviewState: event.reviewState,
        head: current
          ? [current.rawDescription, current.providerStatus, -current.amount]
          : null,
        day: event.lastObservedAt.getUTCDate(),
      });
    }
    expect(outcomes).toEqual(
      cases.map(({ id, steps, ends }) =>
        ends === "held"
          ? {
              id,
              reviewState: "revision_order_unknown",
              head: null,
              day: steps.at(-1)![0],
            }
          : {
              id,
              reviewState: ends.reviewState,
              head: ends.step.slice(1),
              day: ends.step[0],
            },
      ),
    );
  });
});
