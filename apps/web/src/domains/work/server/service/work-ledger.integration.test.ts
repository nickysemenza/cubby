import { eq } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { PURCHASE_REPAIR_PICK } from "~/domains/retailer-capture/server/repo/purchase-repair-priority";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { mutateWorkPriority } from "~/domains/work/server/repo/work-priority";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { withOperationReadBudget } from "~/server/db/interactive-read-budget";
import { decision, project } from "~/server/db/schema";
import { publishQualityFixtures } from "~/server/testing/quality.fixtures";

import { readMemberWorkLedger, readWorkLedgerWith } from "./work-ledger";
import { workQueueComposition } from "./work-queue-composition";

describe("member Work ledger", () => {
  const ctx = withTestDb();

  it("forecasts recent itemization before a boosted historical order", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic ledger member",
      userId: ctx.actor.userId,
    });
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic ledger store",
      itemizationExpectation: "required",
    });
    const account = await insertFieldsFixture(ctx.db, "vendorAccount", {
      vendorId: store.id,
      ledgerPartyId: member.id,
    });
    const historical = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: store.id,
      vendorAccountId: account.id,
      date: "2026-06-14",
      displayLabel: "Synthetic historical purchase",
    });
    const recent = await insertFieldsFixture(ctx.db, "purchase", {
      vendorId: store.id,
      vendorAccountId: account.id,
      date: "2026-12-29",
      displayLabel: "Synthetic recent purchase",
    });
    const check = "purchase_itemization";
    const now = new Date("2026-12-31T19:00:00Z");
    await mutateWorkPriority(ctx.db, ctx.actor, member.id, {
      id: historical.shortcode,
      check,
      intent: "boost",
      reason: "Synthetic priority",
      revision: null,
    });
    const composition = workQueueComposition();
    const orders = async (at = now) =>
      (
        await readWorkLedgerWith(ctx.db, composition, member.id, {}, at)
      ).items.filter((row) => row.check === check);
    const before = await orders();
    expect(before.map((row) => row.id)).toEqual([
      recent.shortcode,
      historical.shortcode,
    ]);
    expect(before[1]?.rankReason).toContain(
      "If eligible, Chrome checks this after recent orders on a spare turn · Moved up among older orders",
    );

    const used = await insertFieldsFixture(ctx.db, "run", {
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic member",
      actorEmail: "",
      ledgerPartyId: member.id,
      actorLedgerPartyShortcode: member.shortcode,
      purpose: "purchase_repair",
      coordinatorModel: "synthetic-model",
      status: "completed",
      trigger: "scheduled",
      createdAt: new Date("2026-12-31T08:00:00Z"),
      endedAt: now,
      input: {
        kind: "purchase_repair",
        mode: "repair",
        purchaseId: historical.id,
        purchaseShortcode: historical.shortcode,
        initialUrl: "https://store.example/orders/synthetic",
        allowedOrigins: ["https://store.example"],
      },
    });
    await insertOperation(getDb(ctx.db), {
      runId: used.id,
      operationId: PURCHASE_REPAIR_PICK,
      kind: PURCHASE_REPAIR_PICK,
      inputFingerprint: "synthetic-fingerprint",
      state: "completed",
      result: { resource: "browser", historical: true },
    });
    expect((await orders())[1]?.rankReason).toContain(
      "Today’s spare Chrome turn was used",
    );
    const nextDay = new Date("2027-01-01T08:01:00Z");
    expect((await orders(nextDay))[1]?.rankReason).toContain(
      "If eligible, Chrome checks this after recent orders on a spare turn",
    );
  });

  it("forecasts Product research using visible acquisition dates and line cost", async () => {
    const owner = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic Product member",
    });
    const other = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic other Product member",
    });
    const store = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic Product store",
    });
    const item = await insertFieldsFixture(ctx.db, "product", {
      name: "Synthetic camping kettle",
      kind: "durable",
    });
    for (const [member, purchased, itemized, cost] of [
      [owner, "2026-12-20", "2026-12-29T10:00:00Z", 1200n],
      [owner, "2026-12-28", "2026-12-24T10:00:00Z", 200n],
      [other, "2026-12-31", "2026-12-30T10:00:00Z", 4200n],
    ] as const) {
      const order = await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: store.id,
        purchaserOverrideId: member.id,
        date: purchased,
      });
      await insertFieldsFixture(ctx.db, "expense", {
        name: item.name,
        date: purchased,
        purchaseId: order.id,
        productId: item.id,
        productQuantity: 1,
        lineBasis: "item_line",
        lineKind: "principal",
        cost,
        costType: "materials",
        trade: "other",
        createdAt: new Date(itemized),
      });
    }
    await publishQualityFixtures(ctx.db, "product");

    const ledger = await readWorkLedgerWith(
      ctx.db,
      workQueueComposition(),
      owner.id,
      { id: item.shortcode },
      new Date("2026-12-31T19:00:00Z"),
    );
    const check = ledger.items.find((row) => row.check === "product_category");
    expect(check?.rankReason).toBe(
      "Product research estimate · Bought 3 days ago · Itemized 2 days ago · Highest visible line $12",
    );
  });

  it("forecasts the exact visible check and reads stale priority state without writing to the database", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic ledger member",
      userId: ctx.actor.userId,
    });
    const second = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic second member",
    });
    const target = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic first project",
    });
    const other = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic second project",
    });
    const outcome = { id: target.shortcode, check: "project_kind" };
    await mutateWorkPriority(ctx.db, ctx.actor, member.id, {
      ...outcome,
      intent: "boost",
      reason: "Synthetic priority",
      revision: null,
    });

    const details = await withTransactionDatabase(
      ctx.db,
      async (db) =>
        readMemberWorkLedger(db, member.id, { id: target.shortcode }),
      { accessMode: "read only" },
    );
    const selected = details.items.find((row) => row.check === outcome.check);
    expect(selected?.key).toBe(`${outcome.id}:${outcome.check}`);
    expect(selected?.priority?.mode).toBe("boost");
    expect(selected?.dataQuality?.score).toBe(0);
    expect(selected?.scoreAfter).toBeGreaterThan(0);
    const secondView = await readMemberWorkLedger(ctx.db, second.id, {
      id: target.shortcode,
    });
    expect(
      secondView.items.find((row) => row.check === outcome.check)?.priority,
    ).toBeNull();

    await getDb(ctx.db)
      .update(project)
      .set({ kind: "household" })
      .where(eq(project.id, target.id));
    const before = await getDb(ctx.db).$count(decision);
    const afterVerification = await withTransactionDatabase(
      ctx.db,
      async (db) =>
        readMemberWorkLedger(db, member.id, { id: other.shortcode }),
      { accessMode: "read only" },
    );
    expect(
      afterVerification.items.some((row) => row.check === outcome.check),
    ).toBe(true);
    // Also exercise the normal pooled connection, where an accidental expiry
    // write could otherwise succeed unnoticed.
    await readMemberWorkLedger(ctx.db, member.id, { id: other.shortcode });
    expect(await getDb(ctx.db).$count(decision)).toBe(before);
  });

  it("skips ranking SQL and reports partial coverage when the parent read budget is expired", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic ledger member",
      userId: ctx.actor.userId,
    });
    const execute = vi.spyOn(getDb(ctx.db), "execute");
    try {
      // The one-second return reserve makes this parent deadline immediate.
      const result = await withOperationReadBudget(true, 1_000, () =>
        readMemberWorkLedger(ctx.db, member.id, {}),
      );
      const dialect = new PgDialect();
      const submittedRanking = execute.mock.calls.some(
        ([statement]) =>
          typeof statement !== "string" &&
          dialect
            .sqlToQuery(statement.getSQL())
            .sql.includes("window_position"),
      );
      expect(submittedRanking).toBe(false);
      expect(result.partial).toContain(
        "Projects past their committed end date did not load in time.",
      );
    } finally {
      execute.mockRestore();
    }
  });

  it("bounds SQL batches for the full composed member ledger", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic ledger member",
      userId: ctx.actor.userId,
    });
    await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic overdue project",
      status: "in_progress",
      endDate: "2020-01-01",
    });
    const execute = vi.spyOn(getDb(ctx.db), "execute");
    try {
      const start = performance.now();
      const result = await readMemberWorkLedger(ctx.db, member.id, {});
      const elapsedMs = performance.now() - start;
      const dialect = new PgDialect();
      const rankings = execute.mock.calls.flatMap(([statement]) => {
        if (typeof statement === "string") return [];
        const query = dialect.sqlToQuery(statement.getSQL());
        return query.sql.includes("window_position") ? [query] : [];
      });
      expect(
        result.items.some((row) => row.check === "project-missed-end"),
      ).toBe(true);
      expect(result.partial).not.toContainEqual(
        expect.stringContaining("did not load in time."),
      );
      expect(rankings.length).toBeGreaterThan(1);
      expect(
        Math.max(...rankings.map(({ params }) => params.length)),
      ).toBeLessThan(3_000);
      const productRankings = rankings.filter(({ sql: query }) =>
        query.includes("product_rank AS MATERIALIZED"),
      );
      expect(productRankings).toHaveLength(1);
      expect(
        productRankings[0]?.sql.match(
          /"work_catalog_purchases" AS MATERIALIZED/gu,
        ),
      ).toHaveLength(1);
      // Leave ample room for cold, concurrent PostgreSQL test runners.
      expect(elapsedMs).toBeLessThan(10_000);
    } finally {
      execute.mockRestore();
    }
  });
});
