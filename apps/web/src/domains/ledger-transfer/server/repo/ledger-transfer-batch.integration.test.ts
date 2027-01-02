import type { LedgerTransferUpdateData } from "@cubby/schemas/entity-contracts/ledgerTransfer";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { buildKernelContext } from "tooling/scenarios/context";
import { expectStatementBudget } from "tooling/test/statement-budget";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createLedgerParty } from "~/domains/ledger-party/server/repo/ledger-party";
import { upsertNeedsYouQuestion } from "~/domains/needs-you/server/repo/needs-you";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { withTransactionDatabase, unwrapDb } from "~/server/db/helpers/core";
import {
  auditLog,
  financialTransaction,
  ledgerSourceClaim,
  ledgerTransfer,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { needsYouQuestion } from "~/server/db/tables/needs-you";
import {
  executeEntity,
  executeEntityUpdates,
} from "~/server/entity-kernel/execute";

import {
  createLedgerTransfer,
  ledgerTransferRepository,
  updateLedgerTransfer,
} from "./ledger-transfer";

describe("LedgerTransfer batch saves", () => {
  const ctx = withTestDb("mcp");

  async function seed(size: number) {
    const from = await createLedgerParty(
      ctx.db,
      { name: "Synthetic sender", kind: "member", notes: null },
      ctx.actor,
    );
    const to = await createLedgerParty(
      ctx.db,
      { name: "Synthetic recipient", kind: "member", notes: null },
      ctx.actor,
    );
    const transfers = [];
    for (let i = 0; i < size; i++) {
      transfers.push(
        await createLedgerTransfer(
          ctx.db,
          {
            fromPartyId: from.output.id,
            toPartyId: to.output.id,
            amount: 12,
            date: "2026-08-20",
            notes: null,
            evidenceTransactionIds: [],
            sourceClaims: [],
          },
          ctx.actor,
        ),
      );
    }
    return { from, to, transfers };
  }

  it.each([3, 16])(
    "bounds statements for %i distinct patches",
    async (size) => {
      const { transfers } = await seed(size);
      const results = await expectStatementBudget(
        () =>
          executeEntityUpdates(
            buildKernelContext(ctx.db, ctx.actor.userId),
            transfers.map((row, index) => ({
              action: "update" as const,
              entity: "ledgerTransfer" as const,
              id: row.output.id,
              data: { notes: "Synthetic note " + index },
            })),
            "reference",
          ),
        { statements: 16, parameters: 4 },
      );
      expect(results?.map((result) => result.ok)).toEqual(
        transfers.map(() => true),
      );
    },
  );

  async function seedEvidence(size: number) {
    const seeded = await seed(size);
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Synthetic account",
      identity: { kind: "cash" },
      ledgerPartyId: seeded.from.entityId,
    });
    const legs = [];
    for (let index = 0; index < size; index++) {
      const row = await insertWithShortcode(ctx.db, "financialTransaction", {
        accountId: account.id,
        kind: "purchase",
        status: "posted",
        proofTier: "assumed",
        amount: 1200n,
        transactionDate: "2026-08-20",
        postedDate: "2026-08-20",
      });
      const shortcode = parseShortcodeFor(
        "financialTransaction",
        row.shortcode,
      );
      legs.push(shortcode);
      for (const key of [
        `duplicate:transfer:${row.id}`,
        `anomaly:large_assumed_charge:${row.id}`,
      ]) {
        await upsertNeedsYouQuestion(ctx.db, {
          dedupeKey: key,
          kind: key.startsWith("duplicate:")
            ? "duplicate_or_conflict"
            : "world_anomaly",
          clusterKey: key,
          prompt: "Synthetic evidence alert",
          primaryEntity: "financialTransaction",
          primaryEntityId: row.id,
          primaryShortcode: shortcode,
          actions: [],
        });
      }
    }
    return { ...seeded, legs };
  }

  const claim = (index: number) => ({
    source: "synthetic-transfer",
    providerId: "synthetic-transfer-" + index,
    normalizedEvidence: {
      amount: 12,
      occurredOn: "2026-08-20",
      description: "Synthetic transfer claim",
      context: null,
      disambiguator: null,
    },
    reconciliation: { decision: "amounts_match" as const },
  });

  const kernel = (db = ctx.db) => buildKernelContext(db, ctx.actor.userId);

  async function snapshot(db = ctx.db) {
    const q = unwrapDb(db);
    return {
      transfers: await q
        .select()
        .from(ledgerTransfer)
        .orderBy(ledgerTransfer.id),
      bank: await q
        .select()
        .from(financialTransaction)
        .orderBy(financialTransaction.id),
      claims: await q
        .select()
        .from(ledgerSourceClaim)
        .orderBy(ledgerSourceClaim.sourceKey),
      decisions: await q
        .select()
        .from(decision)
        .orderBy(decision.subject, decision.slot),
      audits: await q
        .select()
        .from(auditLog)
        .orderBy(auditLog.entityId, auditLog.createdAt, auditLog.id),
      alerts: await q
        .select()
        .from(needsYouQuestion)
        .orderBy(needsYouQuestion.dedupeKey),
    };
  }

  function comparable(state: Awaited<ReturnType<typeof snapshot>>) {
    return {
      transfers: state.transfers.map(({ updatedAt: _updated, ...row }) => row),
      bank: state.bank.map(({ updatedAt: _updated, ...row }) => row),
      claims: state.claims.map(
        ({ id: _id, createdAt: _created, updatedAt: _updated, ...row }) => row,
      ),
      decisions: state.decisions.map(({ id: _id, at: _at, ...row }) => row),
      audits: state.audits
        .map(({ entityId, entityKind, action, changes, channel, userId }) =>
          JSON.stringify(
            { entityId, entityKind, action, changes, channel, userId },
            (key, value) =>
              ["createdAt", "updatedAt"].includes(key) ? undefined : value,
          ),
        )
        .sort(),
      alerts: state.alerts.map(({ updatedAt: _updated, ...row }) => row),
    };
  }

  it("matches individual saves for scalars, evidence, claims, Decisions and audits", async () => {
    const { transfers, legs, from } = await seedEvidence(4);
    await updateLedgerTransfer(
      ctx.db,
      transfers[0]!.output.id,
      {
        evidenceTransactionIds: [legs[3]!],
      },
      ctx.actor,
    );
    const patches = [
      {
        notes: "Synthetic updated note",
        fromPartyId: from.output.id,
        evidenceTransactionIds: [legs[0]!],
        sourceClaims: [claim(0)],
      },
      {
        notes: null,
        evidenceTransactionIds: [legs[1]!],
        sourceClaims: [claim(1)],
      },
      { notes: null, evidenceTransactionIds: [], sourceClaims: null },
    ] satisfies LedgerTransferUpdateData[];
    const commands = transfers.slice(0, 3).map(({ output }, index) => ({
      action: "update" as const,
      entity: "ledgerTransfer" as const,
      id: output.id,
      data: patches[index]!,
    }));
    const before = await snapshot();
    let singles: ReturnType<typeof comparable> | undefined;
    const rollback = new Error("Roll back reference saves");
    await expect(
      withTransactionDatabase(ctx.db, async (tx) => {
        for (const command of commands)
          await executeEntity(kernel(tx), command);
        singles = comparable(await snapshot(tx));
        throw rollback;
      }),
    ).rejects.toBe(rollback);

    const results = await executeEntityUpdates(kernel(), commands, "reference");
    expect(results?.map((result) => result.ok)).toEqual([true, true, true]);
    const saved = await snapshot();
    expect(comparable(saved)).toEqual(singles);
    expect(
      saved.transfers.find(({ id }) => id === transfers[2]!.entityId),
    ).toEqual(before.transfers.find(({ id }) => id === transfers[2]!.entityId));
    expect(
      saved.bank.filter(({ proofTier }) => proofTier === "member_pinned"),
    ).toHaveLength(3);
    expect(
      saved.bank.find(({ shortcode }) => shortcode === legs[3])
        ?.ledgerTransferId,
    ).toBeNull();
    expect(
      saved.alerts.filter(({ status }) => status === "dismissed"),
    ).toHaveLength(6);
    expect(saved.decisions.filter(({ slot }) => slot === "kind")).toHaveLength(
      3,
    );
  });

  it("rolls back earlier evidence, claim, Decisions, audits and alerts on a middle refusal", async () => {
    const { transfers, legs } = await seedEvidence(3);
    const updates = transfers.map(({ output }, index) => ({
      id: output.id,
      data: {
        notes: "Synthetic change",
        evidenceTransactionIds: [legs[index]!],
        sourceClaims: [claim(index === 1 ? 0 : index)],
      },
    }));
    const before = await snapshot();

    await expect(
      ledgerTransferRepository.repository.updateMany!(kernel(), updates),
    ).rejects.toMatchObject({
      reason: "LEDGER_SOURCE_CLAIM_CONFLICT",
      message: expect.stringContaining(updates[1]!.id),
      blockers: [
        expect.objectContaining({ code: "source-claim-already-owned" }),
      ],
    });
    expect(await snapshot()).toEqual(before);
  });

  it("replays a leg handoff and repeated transfer edits in request order", async () => {
    const {
      transfers: [first, second],
      legs: [leg],
    } = await seedEvidence(2);
    const writer = ledgerTransferRepository.repository.updateMany!;
    await writer(kernel(), [
      { id: first!.output.id, data: { evidenceTransactionIds: [leg!] } },
    ]);

    const attach = {
      id: second!.output.id,
      data: { evidenceTransactionIds: [leg!] },
    };
    const detach = {
      id: first!.output.id,
      data: { evidenceTransactionIds: [] },
    };
    const before = await snapshot();
    await expect(writer(kernel(), [attach, detach])).rejects.toMatchObject({
      reason: "CONSTRAINT_VIOLATION",
      message: expect.stringContaining(attach.id),
    });
    expect(await snapshot()).toEqual(before);
    const receipts = await writer(kernel(), [detach, attach]);
    expect(receipts.map(({ shortcode }) => shortcode)).toEqual([
      detach.id,
      attach.id,
    ]);
    const repeated = await writer(kernel(), [
      { id: detach.id, data: { notes: "Synthetic temporary note" } },
      { id: detach.id, data: { notes: "Synthetic handoff" } },
    ]);
    expect(repeated.map(({ shortcode }) => shortcode)).toEqual([
      detach.id,
      detach.id,
    ]);
    expect(
      (await snapshot()).transfers.find(
        ({ shortcode }) => shortcode === detach.id,
      )?.notes,
    ).toBe("Synthetic handoff");
    expect(
      (await snapshot()).bank.find(({ shortcode }) => shortcode === leg)
        ?.ledgerTransferId,
    ).toBe(second!.entityId);
  });

  it("keeps statement counts flat from 3 to 16 saves with evidence and claims", async () => {
    const { transfers, legs, to } = await seedEvidence(19);
    const save = (start: number, count: number) =>
      withDatabaseOperationMetrics(async (metrics) => {
        const results = await expectStatementBudget(
          () =>
            executeEntityUpdates(
              kernel(),
              transfers
                .slice(start, start + count)
                .map(({ output }, index) => ({
                  action: "update" as const,
                  entity: "ledgerTransfer" as const,
                  id: output.id,
                  data: {
                    notes: "Synthetic note " + index,
                    toPartyId: to.output.id,
                    evidenceTransactionIds: [legs[start + index]!],
                    sourceClaims: [claim(start + index)],
                  },
                })),
              "reference",
            ),
          { statements: 38, parameters: 4 },
        );
        expect(results?.map((result) => result.ok)).toEqual(
          Array.from({ length: count }, () => true),
        );
        return {
          statements: metrics.queryCount,
          parameters: metrics.queryMaxParameterCount,
        };
      });
    const small = await save(0, 3);
    expect(small.statements).toBeGreaterThan(0);

    expect(await save(3, 16)).toEqual(small);
  });
});
