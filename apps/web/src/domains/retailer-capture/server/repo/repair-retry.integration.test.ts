import {
  browserCommandKind,
  browserCommandStatus,
  type BrowserRepairProposalPayload,
} from "@cubby/schemas/browser-repair";
import { entitySchema } from "@cubby/schemas/entity";
import type { PurchaseId } from "@cubby/schemas/identifiers";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import { eq, sql, type SQL } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { seedBankTransaction } from "~/domains/financial-transaction/server/repo/bank.fixtures";
import { workQueueComposition } from "~/domains/work/server/service/work-queue-composition";
import { householdDateTime, householdLocalDate } from "~/lib/household-date";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import {
  browserAgentCommand,
  browserCompanionGrant,
} from "~/server/db/browser-companion-schema";
import { getDb } from "~/server/db/helpers/core";
import { financialTransactionAllocation, run } from "~/server/db/schema";
import { readRecordWorkQueueWith } from "~/server/generic/work-queue/repo/work-queue";

import { reviewedProposal } from "./browser-repair-state";
import { explainSharedBuffers } from "./explain-buffers.fixtures";
import { setRepairWritesSwitch } from "./itemization-switch";
import {
  BROWSER_AWAY,
  KEY_PREFIX,
  waitingForChrome,
  waitingForChromeFor,
} from "./repair-retry";

const ctx = withTestDb();

const ORIGINAL: BrowserRepairProposalPayload = {
  summary: "Original proposal summary",
  findings: [],
  actions: [],
};
const SOON = /^Waiting for Chrome\. .* tries again by itself the next/u;
const TOMORROW = /^Waiting for Chrome\. .* tries again by itself tomorrow/u;
const NEVER = /^Chrome was away\. .* will not try again by itself/u;

describe("repair-retry scoped waitingForChrome and reviewedProposal", () => {
  async function setupWorld() {
    const q = getDb(ctx.db);
    // Read Postgres's own clock so Node/DB skew never splits a household day.
    const { rows: clockRows } = await q.execute<{ now_ms: string }>(
      sql`SELECT (extract(epoch from now()) * 1000)::bigint::text AS now_ms`,
    );
    const dbNow = new Date(Number(clockRows[0]!.now_ms));
    // Work defers purchases dated after the household day, even when UTC has rolled over.
    const today = householdLocalDate(dbNow);
    // Pin Runs near `dbNow`, clamped to the start of the current household day,
    // so they stay recent at every hour (including 23:55 PT) without crossing into yesterday.
    const baseMs = Math.max(
      householdDateTime(today).getTime(),
      dbNow.getTime() - 60_000,
    );
    const party = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    await setRepairWritesSwitch(
      ctx.db,
      { enabled: true, unattended: true },
      party.id,
    );
    const store = await insert(ctx.db, "vendor", {
      name: "Synthetic retailer",
      website: "https://shop.example",
      itemizationExpectation: "required",
    });
    const account = await insert(ctx.db, "vendorAccount", {
      vendorId: store.id,
      ledgerPartyId: party.id,
    });
    const card = await insert(ctx.db, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: party.id,
    });
    const [grant] = await q
      .insert(browserCompanionGrant)
      .values({
        userId: ctx.actor.userId,
        ledgerPartyId: party.id,
        deviceLabel: "Synthetic Chrome",
      })
      .returning();

    const makeOrder = async (orderId: string) => {
      const target = await insert(ctx.db, "purchase", {
        vendorId: store.id,
        vendorAccountId: account.id,
        date: today,
        orderId,
        itemizationExpectation: "required",
        purchaserOverrideId: party.id,
        statedTotal: 2500n,
      });
      const txn = await seedBankTransaction(ctx.db, {
        accountId: card.id,
        kind: "purchase",
        status: "posted",
        amount: 2500n,
        transactionDate: today,
        postedDate: today,
        merchant: store.name,
      });
      await q.insert(financialTransactionAllocation).values({
        transactionId: txn.id,
        purchaseId: target.id,
        amountMinor: 2500n,
      });
      return target;
    };

    let sequence = 0;
    const makeRepairRun = async (opts: {
      purchaseId?: PurchaseId;
      mode?: "repair" | "investigate" | (string & {});
      trigger?: "manual" | "scheduled";
      lost?: boolean;
      clientKey?: string | null;
    }) => {
      sequence += 1;
      const createdAt = new Date(baseMs + sequence * 10);
      const endedAt = new Date(createdAt.getTime() + 5);
      const row = await insert(ctx.db, "run", {
        actorUserId: ctx.actor.userId,
        actorName: "Synthetic member",
        actorEmail: "",
        ledgerPartyId: party.id,
        actorLedgerPartyShortcode: party.shortcode,
        actorLedgerPartyKind: "person",
        vendorId: store.id,
        purpose: runPurpose.enum.purchase_repair,
        coordinatorModel: "synthetic-model",
        trigger: opts.trigger ?? runTrigger.enum.scheduled,
        status: runStatus.enum.completed,
        endedAt,
        clientKey: opts.clientKey ?? null,
        input: {
          mode: opts.mode ?? "repair",
          ...(opts.purchaseId && { purchaseId: opts.purchaseId }),
          targetGrantId: grant!.id,
        } as unknown as (typeof run.$inferInsert)["input"],
      });
      await q.update(run).set({ createdAt, endedAt }).where(eq(run.id, row.id));
      await q.insert(browserAgentCommand).values({
        runId: row.id,
        ledgerPartyId: party.id,
        userId: ctx.actor.userId,
        generation: "gen-1",
        piTaskId: `task-${opts.lost ? "lost" : "ok"}-${sequence}`,
        kind: opts.lost ? "reread" : "read",
        url: "https://shop.example/orders/1",
        expectedHost: "shop.example",
        targetGrantId: grant!.id,
        status: opts.lost ? "failed" : "completed",
        ...(opts.lost && { errorCode: BROWSER_AWAY }),
        expiresAt: new Date(createdAt.getTime() + 60_000),
        completedAt: endedAt,
      });
      return row;
    };

    const workReason = async (target: { shortcode: string }) =>
      (
        await readRecordWorkQueueWith(ctx.db, workQueueComposition(), {
          memberPartyId: party.id,
          memberOnly: true,
          id: target.shortcode,
        })
      ).items.find(({ key }) => key.startsWith("purchase-missing-items:"))
        ?.reason;

    return {
      q,
      party,
      store,
      grant: grant!,
      makeOrder,
      makeRepairRun,
      workReason,
    };
  }

  it("aggregates all repairs of a purchase, isolates other purchases, keeps household sample counts, and leaves the work list unchanged", async () => {
    const w = await setupWorld();

    // Purchase 1: two lost repairs today -> lastRun waits with due=false ("tomorrow")
    const orderTwoLost = await w.makeOrder("SYNTH-TWO-LOST");
    const firstLost = await w.makeRepairRun({
      purchaseId: orderTwoLost.id,
      lost: true,
    });
    const secondLost = await w.makeRepairRun({
      purchaseId: orderTwoLost.id,
      lost: true,
    });

    // Purchase 2: earlier lost repair followed by a completed non-lost repair -> waits=false
    const orderRecovered = await w.makeOrder("SYNTH-RECOVERED");
    const recoveredOldLost = await w.makeRepairRun({
      purchaseId: orderRecovered.id,
      lost: true,
    });
    const recoveredLastOk = await w.makeRepairRun({
      purchaseId: orderRecovered.id,
      lost: false,
    });

    // Purchase 3: earlier manual non-lost investigate followed by a lost repair -> over=true ("will not try again")
    const orderManualThenLost = await w.makeOrder("SYNTH-MANUAL-THEN-LOST");
    await w.makeRepairRun({
      purchaseId: orderManualThenLost.id,
      mode: "investigate",
      trigger: "manual",
      lost: false,
    });
    const manualThenLostLast = await w.makeRepairRun({
      purchaseId: orderManualThenLost.id,
      lost: true,
    });

    // Purchase 4: single lost repair (due=true -> "the next time")
    const orderSingleLost = await w.makeOrder("SYNTH-SINGLE-LOST");
    const singleLostRun = await w.makeRepairRun({
      purchaseId: orderSingleLost.id,
      lost: true,
    });

    // Purchase 5: no lost repair at all, only a normal repair
    const orderHealthy = await w.makeOrder("SYNTH-HEALTHY");
    const healthyRun = await w.makeRepairRun({
      purchaseId: orderHealthy.id,
      lost: false,
    });

    // Search run without a purchaseId
    const searchRun = await w.makeRepairRun({ lost: true });

    // 1. Purchase with several repairs where the last IS lost (aggregates both -> "tomorrow")
    expect(
      (await reviewedProposal(ctx.db, secondLost.id, "gen-1", ORIGINAL))
        .summary,
    ).toMatch(TOMORROW);
    // Earlier lost run of the same purchase is not lastRun -> unchanged
    expect(
      await reviewedProposal(ctx.db, firstLost.id, "gen-1", ORIGINAL),
    ).toEqual(ORIGINAL);

    // 2. Purchase with several repairs where the last is NOT lost -> neither run waits
    expect(
      await reviewedProposal(ctx.db, recoveredOldLost.id, "gen-1", ORIGINAL),
    ).toEqual(ORIGINAL);
    expect(
      await reviewedProposal(ctx.db, recoveredLastOk.id, "gen-1", ORIGINAL),
    ).toEqual(ORIGINAL);

    // 3. Earlier non-lost manual run on same purchase flips `over` to true
    expect(
      (await reviewedProposal(ctx.db, manualThenLostLast.id, "gen-1", ORIGINAL))
        .summary,
    ).toMatch(NEVER);

    // 4. Single lost repair waits for next Chrome open
    expect(
      (await reviewedProposal(ctx.db, singleLostRun.id, "gen-1", ORIGINAL))
        .summary,
    ).toMatch(SOON);

    // 5. Healthy purchase & non-purchase run are unaffected by other purchases' lost repairs
    expect(
      await reviewedProposal(ctx.db, healthyRun.id, "gen-1", ORIGINAL),
    ).toEqual(ORIGINAL);
    expect(
      await reviewedProposal(ctx.db, searchRun.id, "gen-1", ORIGINAL),
    ).toEqual(ORIGINAL);

    // 6. Parity: unscoped waitingForChrome equals union of scoped waitingForChromeFor(id)
    const unscoped = await w.q.execute<{
      id: string;
      lastRun: string;
      reason: string;
    }>(
      sql`SELECT id, "lastRun", reason FROM ${waitingForChrome} w ORDER BY id`,
    );

    const allOrders = [
      orderTwoLost,
      orderRecovered,
      orderManualThenLost,
      orderSingleLost,
      orderHealthy,
    ];
    const scopedUnion: { id: string; lastRun: string; reason: string }[] = [];
    for (const target of allOrders) {
      const { rows } = await w.q.execute<{
        id: string;
        lastRun: string;
        reason: string;
      }>(
        sql`SELECT id, "lastRun", reason FROM ${waitingForChromeFor(target.id)} w`,
      );
      scopedUnion.push(...rows);
    }
    scopedUnion.sort((a, b) => a.id.localeCompare(b.id));
    expect(scopedUnion).toEqual(unscoped.rows);

    // 7. Work list (whole-set caller in work-sources.ts) stays unchanged
    expect(await w.workReason(orderSingleLost)).toMatch(SOON);
    expect(await w.workReason(orderTwoLost)).toMatch(TOMORROW);
    expect(await w.workReason(orderManualThenLost)).toMatch(NEVER);
    expect(await w.workReason(orderRecovered)).not.toMatch(/Chrome/u);
    expect(await w.workReason(orderHealthy)).not.toMatch(/Chrome/u);

    // 8. Any number that finished holds nothing back, two that stopped do
    const otherOrder = await w.makeOrder("SYNTH-OTHER");
    const start = (key: string) =>
      w.makeRepairRun({
        purchaseId: otherOrder.id,
        trigger: "scheduled",
        lost: false,
        clientKey: `${KEY_PREFIX}${key}`,
      });
    const summary = async () =>
      (await reviewedProposal(ctx.db, singleLostRun.id, "gen-1", ORIGINAL))
        .summary;
    for (let i = 0; i < 45; i += 1) await start(`finished-${i}`);
    expect(await summary()).toMatch(SOON);
    for (const key of ["stopped-1", "stopped-2"]) {
      const { id } = await start(key);
      await w.q.update(run).set({ status: "failed" }).where(eq(run.id, id));
    }
    expect(await summary()).toMatch(TOMORROW);
  });

  it("reads far fewer buffers when scoped to a single purchase on a populated Run table", async () => {
    const w = await setupWorld();
    const targetOrder = await w.makeOrder("SYNTH-PERF-TARGET");
    const targetRun = await w.makeRepairRun({
      purchaseId: targetOrder.id,
      lost: true,
    });

    // Seed many purchase_repair Runs + BrowserAgentCommands for OTHER purchases.
    await w.q.execute(sql`
      WITH series AS (
        SELECT g, gen_random_uuid() AS run_id,
          gen_random_uuid() AS purchase_id,
          'RUN-SYN' || lpad(g::text, 5, '0') AS shortcode
        FROM generate_series(1, 600) g
      ),
      ins_entity AS (
        INSERT INTO "Entity" (id, kind, shortcode)
        SELECT run_id, ${entitySchema.enum.run}, shortcode FROM series
      ),
      ins_run AS (
        INSERT INTO "Run" (
          id, shortcode, "actorUserId", "actorName", "actorEmail",
          "ledgerPartyId", "actorLedgerPartyShortcode",
          purpose, status, trigger, "coordinatorModel", input, "endedAt"
        )
        SELECT
          run_id,
          shortcode,
          ${ctx.actor.userId},
          'Synthetic member',
          '',
          ${w.party.id}::uuid,
          ${w.party.shortcode},
          ${runPurpose.enum.purchase_repair},
          ${runStatus.enum.completed},
          ${runTrigger.enum.scheduled},
          'synthetic-model',
          jsonb_build_object(
            'mode', ${"repair"}::text,
            'purchaseId', purchase_id::text,
            'targetGrantId', ${w.grant.id}::text
          ),
          now() - (g || ' minutes')::interval
        FROM series
        RETURNING id
      )
      INSERT INTO "BrowserAgentCommand" (
        "runId", "ledgerPartyId", "userId", generation, "piTaskId",
        kind, url, "expectedHost", "targetGrantId", status, "errorCode", "expiresAt", "completedAt"
      )
      SELECT
        id,
        ${w.party.id}::uuid,
        ${ctx.actor.userId},
        'gen-1',
        'task-noise',
        ${browserCommandKind.enum.reread},
        'https://shop.example/orders/noise',
        'shop.example',
        ${w.grant.id}::uuid,
        ${browserCommandStatus.enum.failed},
        ${BROWSER_AWAY},
        now() + interval '10 minutes',
        now()
      FROM ins_run
    `);
    await w.q.execute(
      sql`ANALYZE "Run", "BrowserAgentCommand", "RunOperation", "Purchase"`,
    );

    type PlanNode = {
      "Relation Name"?: string;
      "Actual Rows"?: number;
      "Actual Loops"?: number;
      Plans?: PlanNode[];
    };
    const sumRelationProbes = (node: PlanNode, relation: string): number =>
      (node["Relation Name"] === relation
        ? Math.max(node["Actual Loops"] ?? 1, node["Actual Rows"] ?? 0)
        : 0) +
      (node.Plans ?? []).reduce(
        (total, child) => total + sumRelationProbes(child, relation),
        0,
      );
    const explainCommandProbes = async (query: SQL) => {
      const { rows } = await w.q.execute<{
        "QUERY PLAN": [{ Plan: PlanNode }];
      }>(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${query}`);
      const plan = rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
      if (!plan) throw new Error("Missing EXPLAIN plan");
      return sumRelationProbes(plan, "BrowserAgentCommand");
    };

    const unscopedQuery = sql`SELECT waiting.reason FROM ${waitingForChrome} waiting WHERE waiting."lastRun" = ${targetRun.id}`;
    const scopedQuery = sql`SELECT waiting.reason FROM ${waitingForChromeFor(targetOrder.id)} waiting WHERE waiting."lastRun" = ${targetRun.id}`;

    const explainBuffers = (query: SQL) => explainSharedBuffers(w.q, query);
    const unscopedBuffers = await explainBuffers(unscopedQuery);
    const scopedBuffers = await explainBuffers(scopedQuery);
    const unscopedCommandProbes = await explainCommandProbes(unscopedQuery);
    const scopedCommandProbes = await explainCommandProbes(scopedQuery);

    expect(unscopedBuffers).toBeGreaterThan(0);
    // Scoped lookup filters by purchaseId before evaluating correlated
    // BrowserAgentCommand subqueries, avoiding ~600 noise probes and cutting
    // shared buffers without depending on a brittle 5x buffer ratio.
    expect(unscopedCommandProbes).toBeGreaterThanOrEqual(600);
    expect(scopedCommandProbes).toBeLessThan(20);
    expect(unscopedBuffers).toBeGreaterThanOrEqual(scopedBuffers * 2);

    // Scoped lookup for a non-lost run still takes the fast path and keeps ORIGINAL.
    const okOrder = await w.makeOrder("SYNTH-PERF-OK");
    const okRun = await w.makeRepairRun({
      purchaseId: okOrder.id,
      lost: false,
    });
    const okScopedBuffers = await explainBuffers(
      sql`SELECT waiting.reason FROM ${waitingForChromeFor(okOrder.id)} waiting WHERE waiting."lastRun" = ${okRun.id}`,
    );
    expect(okScopedBuffers).toBeLessThan(unscopedBuffers);
    expect(await reviewedProposal(ctx.db, okRun.id, "gen-1", ORIGINAL)).toEqual(
      ORIGINAL,
    );
  });
});
