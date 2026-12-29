import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";

import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { sourceTransactionRecord } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";

import { backfillOpenSourceRecordAccountIds } from "./financial-account";

const ctx = withTestDb();

it("backfills an open account without overriding an assignment on the current observation", async () => {
  const providerAccountId = "synthetic-account";
  const party = await insertFieldsFixture(ctx.db, "ledgerParty", {
    name: "Synthetic member",
    kind: "member",
  });
  const account = await insertFieldsFixture(ctx.db, "financialAccount", {
    name: "Synthetic automatic account",
    identity: { kind: "credit_card", network: "visa" },
    ledgerPartyId: party.id,
    sourceAliases: [
      {
        source: "monarch",
        alias: "Synthetic card",
        externalAccountId: providerAccountId,
      },
    ],
  });
  const writeImport = (version: number, description: string) =>
    recordSourceTransactionRecords(
      ctx.db,
      recordSourceTransactionRecordsInput.parse({
        import: {
          source: "monarch",
          label: "Synthetic statement",
          fingerprint: `synthetic-revision-${version}`,
          dateKind: "transaction",
          rowCountDeclared: 2,
          observedAt: `2026-06-0${version}T00:00:00.000Z`,
        },
        rows: ["protected", "unassigned"].map((id) => ({
          providerTransactionId: id,
          providerAccountId,
          accountDescriptor: "Synthetic card",
          statementDate: "2026-05-04",
          providerAmount: id === "protected" ? -40 : -60,
          merchant: `Synthetic ${id}`,
          rawDescription: description,
          sourceCategory: "Restaurants",
          providerStatus: "posted",
          providerNotes: null,
          providerData: {
            transaction: {
              id,
              account_id: providerAccountId,
              cleansed_description: description,
            },
            account: { id: providerAccountId, displayName: "Synthetic card" },
          },
        })),
      }),
      ctx.actor,
    );

  await writeImport(1, "INITIAL WORDING");
  await writeImport(2, "REVISED WORDING");
  const db = getDb(ctx.db);
  const head = async (identity: string) => {
    const [row] = await db
      .select()
      .from(sourceTransactionRecord)
      .where(
        and(
          eq(sourceTransactionRecord.providerIdentity, identity),
          isNotNull(sourceTransactionRecord.identityKind),
        ),
      );
    if (!row) throw new Error("Missing statement event fixture");
    return row;
  };
  const protectedHead = await head("protected");
  expect(protectedHead.currentObservationId).toEqual(expect.any(String));
  expect(protectedHead.currentObservationId).not.toBe(protectedHead.id);
  const unassignedHead = await head("unassigned");
  expect(unassignedHead.currentObservationId).toEqual(expect.any(String));
  await db
    .update(sourceTransactionRecord)
    .set({ accountId: null })
    .where(
      inArray(sourceTransactionRecord.id, [
        protectedHead.id,
        unassignedHead.id,
      ]),
    );

  const assigned = await insertFieldsFixture(ctx.db, "financialAccount", {
    name: "Synthetic chosen account",
    identity: { kind: "credit_card", network: "visa" },
    ledgerPartyId: party.id,
  });
  await db.insert(decision).values({
    channel: "assignment",
    kind: "set",
    subject: `sourceTransactionRecord:${protectedHead.currentObservationId}`,
    slot: "accountId",
    field: "accountId",
    value: assigned.shortcode,
    other: null,
    actorKind: "member",
  });

  expect(await backfillOpenSourceRecordAccountIds(ctx.db)).toEqual({
    updated: 1,
  });
  expect((await head("protected")).accountId).toBeNull();
  expect((await head("unassigned")).accountId).toBe(account.id);
  expect(await backfillOpenSourceRecordAccountIds(ctx.db)).toEqual({
    updated: 0,
  });
});
