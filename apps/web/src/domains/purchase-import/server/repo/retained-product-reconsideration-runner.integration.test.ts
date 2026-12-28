import { dataCheck } from "@cubby/schemas/data-quality";
import { dataExceptionReason } from "@cubby/schemas/data-quality-shape";
import { costTypeSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { eq, sql, type SQL } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { productLinkHeld } from "~/domains/expense/server/repo/product-link-hold";
import { eligibleUnboundLinesPageQuerySql } from "~/domains/purchase-import/server/repo/retained-product-reconsideration-runner";
import { acceptedOrderLinesForObservationsSql } from "~/domains/purchase-money/server/repo/accepted-order-read";
import { orderScopeSubjectsOfObservationSql } from "~/domains/purchase-money/server/repo/order-observation-keys";
import { expenseProductExpectedSql } from "~/domains/purchase/server/repo/purchase-evidence-policy";
import { insertFieldsFixture as insert } from "~/server/ai/fields/fields.fixtures";
import { entityIdentity } from "~/server/db/entity-identity-schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  decision,
  externalSource,
  sourceOrderObservation,
} from "~/server/db/schema";

const lineExpr = sql`line.extraction->'candidate'->'lines'->line."lineIndex"`;

/**
 * Exact pre-change SQL for `loadEligibleUnboundLines` (scanning the append-only
 * `"Decision"` log in `unresolved_subjects`) kept as a reference oracle for
 * row-for-row parity and buffer budget assertions.
 */
function legacyEligibleUnboundLinesPageQuerySql(limit: number): SQL {
  const acceptedLines = acceptedOrderLinesForObservationsSql(
    sql`observation.id IN (SELECT id FROM candidate_observations)`,
  );
  return sql`
    WITH unresolved_subjects AS MATERIALIZED (
      SELECT DISTINCT d.subject
      FROM "Decision" d
      WHERE d.channel = ${"assignment"}
        AND d."actorKind" IN (${"system"}, ${"agent"})
        AND d.kind = ${"set"}
        AND d.field LIKE 'line:%'
        AND d.value->>'kind' = ${"unresolved"}
    ),
    unresolved_purchases AS MATERIALIZED (
      SELECT substr(s.subject, 10)::uuid AS id
      FROM unresolved_subjects s
      WHERE s.subject ~ '^purchase:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    ),
    candidate_observations AS MATERIALIZED (
      SELECT o.id
      FROM "SourceOrderObservation" o
      WHERE o."factKeys" && ARRAY(
        SELECT substr(s.subject, 15)
        FROM unresolved_subjects s
        WHERE starts_with(s.subject, 'purchaseEvent:')
      )
      UNION
      SELECT o.id
      FROM "SourceOrderObservation" o
      WHERE o."purchaseId" IN (SELECT id FROM unresolved_purchases)
      UNION
      SELECT o.id
      FROM "SourceOrderObservation" o
      JOIN "Entity" owner ON owner.id = o."purchaseId"
      WHERE owner."mergedIntoId" IN (SELECT id FROM unresolved_purchases)
      UNION
      SELECT (reimport.value->>'observationId')::uuid
      FROM "Decision" reimport
      LEFT JOIN "Entity" owner ON owner.id = (reimport.value->>'purchaseId')::uuid
      WHERE reimport.channel = ${"assignment"}
        AND reimport.field = 'reimport-purchase'
        AND reimport.kind = ${"set"}
        AND reimport.value->>'observationId' IS NOT NULL
        AND (
          (reimport.value->>'purchaseId')::uuid IN (SELECT id FROM unresolved_purchases)
          OR owner."mergedIntoId" IN (SELECT id FROM unresolved_purchases)
        )
    )
    SELECT DISTINCT
      line."sourceOrderId",
      line."lineIndex",
      observation."vendorId",
      issuer.slug AS "issuerSource",
      expense.shortcode AS "expenseCode",
      ${lineExpr} AS "retainedLine"
    FROM ${acceptedLines} line
    JOIN "SourceOrderObservation" observation ON observation.id=line."sourceOrderId"
      AND observation."ledgerPartyId" IN (SELECT id FROM "LedgerParty" party
        WHERE party.kind IN (${"member"}, ${"household"}) AND ${notDeleted("party")})
    JOIN "Purchase" target ON target.id=line."purchaseId"
      AND target."vendorId"=observation."vendorId"
      AND ${notDeleted("target")}
    JOIN "Expense" expense ON expense.id=line."expenseId"
      AND expense."purchaseId"=line."purchaseId"
      AND expense."productId" IS NULL
      AND ${notDeleted("expense")}
      AND ${expenseProductExpectedSql("expense")}
    LEFT JOIN LATERAL (
      SELECT s.slug FROM "ExternalSource" s
      WHERE s."vendorId"=observation."vendorId" AND s.issuer = true
      ORDER BY s.slug LIMIT 1
    ) issuer ON true
    JOIN LATERAL (
      SELECT d."actorKind", d.kind, d.value FROM "Decision" d
      WHERE d.channel=${"assignment"}
        AND (d.subject='purchase:'||line."purchaseId"::text OR d.subject IN ${orderScopeSubjectsOfObservationSql(sql`observation.id`)})
        AND d.field='line:'||line."lineKey"
      ORDER BY d.at DESC, d.id DESC LIMIT 1
    ) choice ON choice."actorKind" IN (${"system"}, ${"agent"})
      AND choice.kind=${"set"}
      AND choice.value->>'kind'=${"unresolved"}
    WHERE line."productId" IS NULL
      AND ${lineExpr}->>'lineKind'=${expenseLineKindSchema.enum.principal}
      AND ${lineExpr}->>'costType' IN (${costTypeSchema.enum.tools},${costTypeSchema.enum.materials})
      AND coalesce((${lineExpr}->>'amount')::numeric,0) >= 0
      AND NOT EXISTS (
        SELECT 1 FROM "DataException" waiver WHERE waiver."entityId"=expense.id
          AND waiver."check"=${dataCheck.enum.expense_product_resolution}
      )
      AND NOT ${productLinkHeld(sql`expense.id`)}
    ORDER BY line."sourceOrderId", line."lineIndex"
    LIMIT ${limit}
  `;
}

type PlanNode = {
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
};

describe("retained-product-reconsideration-runner DecisionCurrentState scoping", () => {
  const ctx = withTestDb();

  it("matches the legacy SQL row-for-row across purchase/purchaseEvent subjects, overrides, merges, reimports, soft deletes, waivers, and holds", async () => {
    const q = getDb(ctx.db);
    const memberA = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Reconsider Member A",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const memberB = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Reconsider Member B",
      kind: "member",
    });
    const deletedParty = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Deleted Party",
      kind: "member",
      deletedAt: new Date("2026-05-01T00:00:00Z"),
    });

    const vendorWithIssuer = await insert(ctx.db, "vendor", {
      name: "Synthetic Issuer Vendor",
    });
    const vendorNoIssuer = await insert(ctx.db, "vendor", {
      name: "Synthetic Plain Vendor",
    });
    await q
      .insert(externalSource)
      .values({
        slug: "synth-issuer",
        label: "Synthetic Issuer",
        vendorId: vendorWithIssuer.id,
        issuer: true,
      })
      .onConflictDoNothing();

    let hexSeq = 1;
    const nextHex64 = () => (hexSeq++).toString(16).padStart(64, "0");

    const makeCase = async (opts: {
      partyId: typeof memberA.id;
      vendorId: typeof vendorWithIssuer.id;
      key: string;
      factKeys?: string[];
      purchaseDeletedAt?: Date | null;
      expenseDeletedAt?: Date | null;
      mergedIntoPurchaseId?: typeof pSurvivor.id;
      reimportPurchaseId?: typeof pReimported.id;
    }) => {
      const p = await insert(ctx.db, "purchase", {
        vendorId: opts.vendorId,
        orderId: `SYN-REC-${opts.key}`,
        deletedAt: opts.purchaseDeletedAt ?? null,
      });
      if (opts.mergedIntoPurchaseId) {
        await q
          .update(entityIdentity)
          .set({ mergedIntoId: opts.mergedIntoPurchaseId })
          .where(eq(entityIdentity.id, p.id));
      }
      const boundPurchaseId =
        opts.reimportPurchaseId ?? opts.mergedIntoPurchaseId ?? p.id;
      const exp = await insert(ctx.db, "expense", {
        name: `Item ${opts.key}`,
        purchaseId: boundPurchaseId,
        costType: "materials",
        lineKind: "principal",
        cost: 1999n,
        date: "2026-10-01",
        deletedAt: opts.expenseDeletedAt ?? null,
      });
      const [obs] = await q
        .insert(sourceOrderObservation)
        .values({
          ledgerPartyId: opts.partyId,
          purchaseId: p.id,
          vendorId: opts.vendorId,
          orderKey: `ok-${opts.key}`,
          sourceKind: "vendor_export",
          sourceExternalKey: `ext-${opts.key}`,
          checksum: nextHex64(),
          contentFingerprint: nextHex64(),
          factKeys: opts.factKeys ?? [],
          productBindings: [
            {
              lineIndex: 0,
              stableLineId: `line-key-${opts.key}`,
              productId: null,
              legacyExpenseId: exp.id,
            },
          ],
          extraction: {
            status: "ready",
            candidate: {
              orderId: `SYN-REC-${opts.key}`,
              orderedAt: "2026-10-01",
              merchant: "Synthetic Store",
              currency: "USD",
              printedGrandTotal: 19.99,
              lines: [
                {
                  title: `Item ${opts.key}`,
                  amount: 19.99,
                  lineKind: "principal",
                  costType: "materials",
                },
              ],
              payments: [],
            },
          },
        })
        .returning();
      if (opts.reimportPurchaseId) {
        await q.insert(decision).values({
          channel: "assignment",
          subject: `purchase:${opts.reimportPurchaseId}`,
          slot: `reimport-purchase:${obs!.id}`,
          field: "reimport-purchase",
          kind: "set",
          actorKind: "member",
          value: {
            observationId: obs!.id,
            purchaseId: opts.reimportPurchaseId,
          },
        });
      }
      return { p, exp, obs: obs!, lineKey: `line-key-${opts.key}` };
    };

    const pSurvivor = await insert(ctx.db, "purchase", {
      vendorId: vendorNoIssuer.id,
      orderId: "SYN-REC-SURVIVOR",
    });
    const pReimported = await insert(ctx.db, "purchase", {
      vendorId: vendorWithIssuer.id,
      orderId: "SYN-REC-REIMPORTED",
    });

    // 1. Eligible: system unresolved on purchase:<uuid> (with issuerSource)
    const cSystemPurchase = await makeCase({
      partyId: memberA.id,
      vendorId: vendorWithIssuer.id,
      key: "sys-pur",
    });
    // 2. Eligible: agent unresolved on purchaseEvent:<factKey> (NULL issuerSource, member B)
    const cAgentEvent = await makeCase({
      partyId: memberB.id,
      vendorId: vendorNoIssuer.id,
      key: "agt-evt",
      factKeys: ["order:vendor:syn-event-1"],
    });
    // 3. Eligible: merged purchase (decision on survivor purchase:<id>)
    const cMerged = await makeCase({
      partyId: memberA.id,
      vendorId: vendorNoIssuer.id,
      key: "merged",
      purchaseDeletedAt: new Date("2026-05-02T00:00:00Z"),
      mergedIntoPurchaseId: pSurvivor.id,
    });
    // 4. Eligible: reimported purchase
    const cReimported = await makeCase({
      partyId: memberA.id,
      vendorId: vendorWithIssuer.id,
      key: "reimp",
      purchaseDeletedAt: new Date("2026-05-03T00:00:00Z"),
      reimportPurchaseId: pReimported.id,
    });
    // 5. Excluded: older system unresolved superseded by newer member unresolved
    const cMemberOverride = await makeCase({
      partyId: memberA.id,
      vendorId: vendorWithIssuer.id,
      key: "mem-ovr",
    });
    // 6. Excluded: older system unresolved superseded by newer system attached decision
    const cResolved = await makeCase({
      partyId: memberA.id,
      vendorId: vendorWithIssuer.id,
      key: "resolved",
    });
    // 7. Excluded: DataException waiver
    const cWaived = await makeCase({
      partyId: memberA.id,
      vendorId: vendorWithIssuer.id,
      key: "waived",
    });
    // 8. Excluded: member productLinkHeld
    const cHeld = await makeCase({
      partyId: memberA.id,
      vendorId: vendorWithIssuer.id,
      key: "held",
    });
    // 9. Excluded: soft-deleted expense & soft-deleted party
    const cDeletedExpense = await makeCase({
      partyId: memberA.id,
      vendorId: vendorWithIssuer.id,
      key: "del-exp",
      expenseDeletedAt: new Date("2026-05-04T00:00:00Z"),
    });
    const cDeletedParty = await makeCase({
      partyId: deletedParty.id,
      vendorId: vendorWithIssuer.id,
      key: "del-pty",
    });

    await q.insert(decision).values([
      {
        channel: "assignment",
        subject: `purchase:${cSystemPurchase.p.id}`,
        slot: `line:${cSystemPurchase.lineKey}`,
        field: `line:${cSystemPurchase.lineKey}`,
        kind: "set",
        actorKind: "system",
        at: new Date("2026-06-01T00:00:00Z"),
        value: { kind: "unresolved" },
      },
      {
        channel: "assignment",
        subject: "purchaseEvent:order:vendor:syn-event-1",
        slot: `line:${cAgentEvent.lineKey}`,
        field: `line:${cAgentEvent.lineKey}`,
        kind: "set",
        actorKind: "agent",
        at: new Date("2026-06-01T01:00:00Z"),
        value: { kind: "unresolved" },
      },
      {
        channel: "assignment",
        subject: `purchase:${pSurvivor.id}`,
        slot: `line:${cMerged.lineKey}`,
        field: `line:${cMerged.lineKey}`,
        kind: "set",
        actorKind: "system",
        at: new Date("2026-06-01T02:00:00Z"),
        value: { kind: "unresolved" },
      },
      {
        channel: "assignment",
        subject: `purchase:${pReimported.id}`,
        slot: `line:${cReimported.lineKey}`,
        field: `line:${cReimported.lineKey}`,
        kind: "set",
        actorKind: "agent",
        at: new Date("2026-06-01T03:00:00Z"),
        value: { kind: "unresolved" },
      },
      // Older system unresolved -> newer member unresolved
      {
        channel: "assignment",
        subject: `purchase:${cMemberOverride.p.id}`,
        slot: `line:${cMemberOverride.lineKey}`,
        field: `line:${cMemberOverride.lineKey}`,
        kind: "set",
        actorKind: "system",
        at: new Date("2026-06-01T00:00:00Z"),
        value: { kind: "unresolved" },
      },
      {
        channel: "assignment",
        subject: `purchase:${cMemberOverride.p.id}`,
        slot: `line:${cMemberOverride.lineKey}`,
        field: `line:${cMemberOverride.lineKey}`,
        kind: "set",
        actorKind: "member",
        at: new Date("2026-06-02T00:00:00Z"),
        value: { kind: "unresolved" },
      },
      // Older system unresolved -> newer system attach
      {
        channel: "assignment",
        subject: `purchase:${cResolved.p.id}`,
        slot: `line:${cResolved.lineKey}`,
        field: `line:${cResolved.lineKey}`,
        kind: "set",
        actorKind: "system",
        at: new Date("2026-06-01T00:00:00Z"),
        value: { kind: "unresolved" },
      },
      {
        channel: "assignment",
        subject: `purchase:${cResolved.p.id}`,
        slot: `line:${cResolved.lineKey}`,
        field: `line:${cResolved.lineKey}`,
        kind: "set",
        actorKind: "system",
        at: new Date("2026-06-02T00:00:00Z"),
        value: { kind: "attach" },
      },
      // Waived, held, deleted expense, deleted party all have system unresolved
      {
        channel: "assignment",
        subject: `purchase:${cWaived.p.id}`,
        slot: `line:${cWaived.lineKey}`,
        field: `line:${cWaived.lineKey}`,
        kind: "set",
        actorKind: "system",
        at: new Date("2026-06-01T00:00:00Z"),
        value: { kind: "unresolved" },
      },
      {
        channel: "assignment",
        subject: `purchase:${cHeld.p.id}`,
        slot: `line:${cHeld.lineKey}`,
        field: `line:${cHeld.lineKey}`,
        kind: "set",
        actorKind: "system",
        at: new Date("2026-06-01T00:00:00Z"),
        value: { kind: "unresolved" },
      },
      {
        channel: "assignment",
        subject: `expense:${cHeld.exp.id}`,
        slot: "productId",
        field: "productId",
        kind: "none",
        actorKind: "member",
        at: new Date("2026-06-02T00:00:00Z"),
        value: null,
      },
      {
        channel: "assignment",
        subject: `purchase:${cDeletedExpense.p.id}`,
        slot: `line:${cDeletedExpense.lineKey}`,
        field: `line:${cDeletedExpense.lineKey}`,
        kind: "set",
        actorKind: "system",
        at: new Date("2026-06-01T00:00:00Z"),
        value: { kind: "unresolved" },
      },
      {
        channel: "assignment",
        subject: `purchase:${cDeletedParty.p.id}`,
        slot: `line:${cDeletedParty.lineKey}`,
        field: `line:${cDeletedParty.lineKey}`,
        kind: "set",
        actorKind: "system",
        at: new Date("2026-06-01T00:00:00Z"),
        value: { kind: "unresolved" },
      },
    ]);
    await q.execute(sql`
      INSERT INTO "DataException" ("entityKind", "entityId", "check", reason, note)
      VALUES (${"expense"}, ${cWaived.exp.id}::uuid, ${dataCheck.enum.expense_product_resolution}, ${dataExceptionReason.enum.not_applicable}, ${"Synthetic note"})
    `);

    const [legacyRes, currentRes] = await Promise.all([
      q.execute<Record<string, unknown>>(
        legacyEligibleUnboundLinesPageQuerySql(100),
      ),
      q.execute<Record<string, unknown>>(
        eligibleUnboundLinesPageQuerySql({ after: null, limit: 100 }),
      ),
    ]);

    expect(currentRes.rows).toEqual(legacyRes.rows);
    expect(
      (currentRes.rows as Array<{ expenseCode: string }>)
        .map((r) => r.expenseCode)
        .sort(),
    ).toEqual(
      [
        cSystemPurchase.exp.shortcode,
        cAgentEvent.exp.shortcode,
        cMerged.exp.shortcode,
        cReimported.exp.shortcode,
      ].sort(),
    );
  });

  it("stays within buffer budget on a populated Decision log", async () => {
    const q = getDb(ctx.db);
    const member = await insert(ctx.db, "ledgerParty", {
      name: "Synthetic Perf Reconsider Member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const shop = await insert(ctx.db, "vendor", {
      name: "Synthetic Perf Reconsider Shop",
    });
    const pur = await insert(ctx.db, "purchase", {
      vendorId: shop.id,
      orderId: "SYN-PERF-REC-1",
    });
    const exp = await insert(ctx.db, "expense", {
      name: "Perf Unbound Item",
      purchaseId: pur.id,
      costType: "materials",
      lineKind: "principal",
      cost: 1500n,
      date: "2026-10-01",
    });
    await q.insert(sourceOrderObservation).values({
      ledgerPartyId: member.id,
      purchaseId: pur.id,
      vendorId: shop.id,
      orderKey: "ok-perf-rec",
      sourceKind: "vendor_export",
      sourceExternalKey: "ext-perf-rec",
      checksum: "e".repeat(64),
      contentFingerprint: "f".repeat(64),
      factKeys: [],
      productBindings: [
        {
          lineIndex: 0,
          stableLineId: "perf-line-0",
          productId: null,
          legacyExpenseId: exp.id,
        },
      ],
      extraction: {
        status: "ready",
        candidate: {
          orderId: "SYN-PERF-REC-1",
          orderedAt: "2026-10-01",
          merchant: "Synthetic Perf Reconsider Shop",
          currency: "USD",
          printedGrandTotal: 15,
          lines: [
            {
              title: "Perf Unbound Item",
              amount: 15,
              lineKind: "principal",
              costType: "materials",
            },
          ],
          payments: [],
        },
      },
    });
    await q.insert(decision).values({
      channel: "assignment",
      subject: `purchase:${pur.id}`,
      slot: "line:perf-line-0",
      field: "line:perf-line-0",
      kind: "set",
      actorKind: "system",
      value: { kind: "unresolved" },
    });

    // Seed 10,000 non-line historical Decision rows across email/expense/product subjects.
    await q.execute(sql`
      INSERT INTO "Decision" (id, channel, subject, slot, field, kind, value, "actorKind", at)
      SELECT
        gen_random_uuid(),
        ${"assignment"},
        CASE WHEN g % 2 = 0 THEN 'email:' || gen_random_uuid()::text
             ELSE 'expense:' || gen_random_uuid()::text END,
        'spendingCategoryId',
        'spendingCategoryId',
        ${"set"},
        jsonb_build_object('note', repeat('x', 120), 'seq', g),
        ${"system"},
        now() - (g || ' seconds')::interval
      FROM generate_series(1, 10000) g
    `);

    await q.execute(
      sql`ANALYZE "Decision", "DecisionCurrentState", "SourceOrderObservation", "Purchase", "Expense", "Entity"`,
    );

    const explainBuffers = async (query: SQL) => {
      const { rows } = await q.execute<{
        "QUERY PLAN": [{ Plan: PlanNode }];
      }>(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`);
      const plan = rows[0]!["QUERY PLAN"][0].Plan;
      return (
        (plan["Shared Hit Blocks"] ?? 0) + (plan["Shared Read Blocks"] ?? 0)
      );
    };

    const legacyQuery = legacyEligibleUnboundLinesPageQuerySql(100);
    const currentQuery = eligibleUnboundLinesPageQuerySql({
      after: null,
      limit: 100,
    });

    const [legacyRes, currentRes] = await Promise.all([
      q.execute<Record<string, unknown>>(legacyQuery),
      q.execute<Record<string, unknown>>(currentQuery),
    ]);
    expect(currentRes.rows).toEqual(legacyRes.rows);
    expect(currentRes.rows).toHaveLength(1);

    const legacyBuffers = await explainBuffers(legacyQuery);
    const currentBuffers = await explainBuffers(currentQuery);
    expect(currentBuffers).toBeLessThan(legacyBuffers);
    expect(legacyBuffers / currentBuffers).toBeGreaterThanOrEqual(5);
  });
});
