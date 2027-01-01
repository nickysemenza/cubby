import { testUserId } from "@cubby/schemas/testing";
import { CURRENT_MEMBER_FILTER } from "@cubby/schemas/values/filter";
import {
  priorityScore,
  type PriorityScoreInput,
  workPriorityInput,
  workPriorityMode,
} from "@cubby/schemas/work-priority";
import {
  workQueueInput,
  type WorkQueueInput,
  type WorkFamily,
  type WorkExecutor,
} from "@cubby/schemas/work-queue";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { writeProductConversionCoverageProjection } from "~/domains/product/server/repo/conversion-coverage";
import { loadWorkDiagnosticFacts } from "~/domains/work/server/repo/work-diagnostic-facts";
import { diagnosticWorkSources } from "~/domains/work/server/service/work-diagnostics";
import { readWorkLedgerWith } from "~/domains/work/server/service/work-ledger";
import { decodeBase64UrlText } from "~/lib/base64";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  interactiveStatementTimeoutMs,
  withOperationReadBudget,
} from "~/server/db/interactive-read-budget";
import { resolveFilterTokens } from "~/server/entity-kernel/filter-tokens";
import { createAppError } from "~/server/errors/app-error";
import {
  createIngredientFixture,
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { readWorkQueueFixture as readComposedQueue } from "~/server/testing/work-queue.fixtures";
import { readMemberWorkRecordsFixture as readMemberWorkRecordsWith } from "~/server/testing/work-queue.fixtures";
import { readWorkQueueFixtureWith as readWorkQueueWith } from "~/server/testing/work-queue.fixtures";

import { priorityScoreSql } from "./priority-score-sql";
import {
  readLedgerCandidatesWith,
  readRecordWorkQueueWith,
  readWorkCausesWith,
} from "./work-queue";
import { selectWorkCandidates, type WorkSource } from "./work-source";

type Row = {
  key: string;
  recordId?: string;
  reason?: string;
  name?: string;
  reasons: string[];
  owners?: (string | null)[];
  exclusiveOwner?: string | null;
  shared?: boolean;
  executor?: WorkExecutor;
  amount?: number | null;
  date?: string | null;
};

// These synthetic sources exercise the real SQL engine without coupling every
// filter and page assertion to a domain's changing eligibility policy.
const fakeSource = (
  id: string,
  rows: Row[],
  options: {
    family?: WorkFamily;
    executor?: WorkExecutor | "dynamic";
    entity?: WorkSource["entity"];
  } = {},
): WorkSource => {
  const source: WorkSource = {
    id,
    family: options.family ?? "problem",
    executor: options.executor ?? "human",
    entity: options.entity ?? null,
    reasons: ["a", "b", "c"].map((key) => ({ key, label: `Reason ${key}` })),
    link: { kind: "reason" },
    actions: [
      {
        id: `${id}:repair`,
        label: "Repair group",
        scope: "group",
        target: "canonical-query",
      },
    ],
    candidates: vi.fn(async (db) => ({
      query: selectWorkCandidates(db, source, {
        entity: sql`CASE WHEN fixture."recordId" IS NOT NULL THEN ${options.entity ?? null}::text END`,
        id: sql`fixture."recordId"`,
        key: sql`fixture.key`,
        name: sql`fixture.name`,
        reason: sql`coalesce(fixture.reason, ${"Synthetic reason"})`,
        reasonKeys: sql`fixture.reasons`,
        executor:
          source.executor === "dynamic" ? sql`fixture.executor` : undefined,
        owners: sql`fixture.owners`,
        exclusiveOwner: sql`fixture."exclusiveOwner"`,
        shared: sql`fixture.shared`,
        amount: sql`fixture.amount`,
        date: sql`fixture.date`,
      }).from(
        sql`jsonb_to_recordset(${JSON.stringify(rows.map((row) => ({ name: row.key, owners: [], shared: false, amount: null, date: null, ...row })))}::jsonb) AS fixture(key text, name text, "recordId" text, reason text, reasons text[], owners uuid[], "exclusiveOwner" uuid, shared boolean, executor text, amount double precision, date date)`,
      ),
    })),
  };
  return source;
};

describe("composed Work queue engine", () => {
  const ctx = withTestDb();

  it("matches the shared priority calculation in PostgreSQL", async () => {
    const base: PriorityScoreInput = {
      urgent: false,
      boosted: false,
      waitingDays: 0,
      ageDays: null,
      amount: null,
      fixableWeight: 0,
    };
    const entries = [
      base,
      { ...base, waitingDays: 90 },
      { ...base, waitingDays: 180, ageDays: 3_650 },
      { ...base, ageDays: 0, amount: 4.59, fixableWeight: 1 },
      {
        ...base,
        ageDays: 13,
        amount: -125.42,
        fixableWeight: 3,
        waitingDays: 30,
      },
      {
        ...base,
        ageDays: 800,
        amount: 11_000,
        waitingDays: 800,
        boosted: true,
      },
      {
        ...base,
        ageDays: -1,
        waitingDays: -3,
        fixableWeight: -1,
        urgent: true,
      },
      {
        ...base,
        ageDays: 0,
        amount: 1e120,
        waitingDays: 43,
        urgent: true,
        boosted: true,
      },
    ];
    const score = priorityScoreSql({
      urgent: sql`input.urgent`,
      boosted: sql`input.boosted`,
      amount: sql`input.amount`,
      ageDays: sql`input."ageDays"`,
      waitingDays: sql`input."waitingDays"`,
      fixableWeight: sql`input."fixableWeight"`,
    });
    const rows = await getDb(ctx.db).execute(
      sql`
      SELECT ${score} AS score
      FROM jsonb_to_recordset(${JSON.stringify(entries.map((entry, index) => ({ ...entry, index })))}::jsonb)
        AS input(index int, urgent boolean, boosted boolean, amount float8, "ageDays" float8, "waitingDays" float8, "fixableWeight" float8)
      ORDER BY input.index`,
      "objects",
    );
    expect(rows.map((row) => row.score)).toEqual(entries.map(priorityScore));
  });

  it("ranks fair aging and exact boosts before the candidate limit, then seeks every ledger page", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic Work member",
      userId: ctx.actor.userId,
    });
    const older = await insertWithShortcode(ctx.db, "product", {
      name: "Old open outcome",
      createdAt: new Date("2020-01-01T12:00:00Z"),
    });
    const ids = Array.from(
      { length: 77 },
      (_, index) =>
        `PRD-AAA${"ABCDEFGHJK"[Math.floor(index / 10)]}${"ABCDEFGHJK"[index % 10]}`,
    );
    ids.push(older.shortcode);
    const boosted = ids[76]!;
    const source = fakeSource(
      "ledger-fixture",
      ids.map((recordId) => ({
        key: crypto.randomUUID(),
        recordId,
        reasons: [recordId === boosted ? "b" : "a"],
        shared: true,
        date: recordId === older.shortcode ? "2020-01-01" : "2025-01-01",
      })),
      { entity: "product" },
    );
    const optedIn = fakeSource(
      "separate-check",
      [{ key: "boosted", recordId: boosted, reasons: ["a"], shared: true }],
      { entity: "product" },
    );
    const urgent = fakeSource(
      "task-overdue",
      [
        {
          key: "deadline",
          recordId: "TSK-AAAAA",
          date: "2025-01-01",
          reasons: ["a"],
          shared: true,
        },
      ],
      { entity: "task" },
    );
    const query = { sources: [source, optedIn, urgent], deferrals: [] };
    const options = {
      memberPartyId: member.id,
      day: "2026-12-31",
      limit: 32,
      priorities: sql`
        SELECT ${boosted}::text AS shortcode, 'a'::text AS "check", ${workPriorityMode.enum.boost}::text AS mode
        UNION ALL SELECT ${boosted}::text, NULL::text, ${workPriorityMode.enum.boost}::text
        UNION ALL SELECT ${boosted}::text, 'b'::text, ${workPriorityInput.shape.intent.enum.dismiss}::text`,
    };
    const firstBatch = await withTransactionDatabase(
      ctx.db,
      (db) => readLedgerCandidatesWith(db, query, options),
      { accessMode: "read only" },
    );
    expect(
      firstBatch.candidates.filter(({ item }) => item.entity === "product"),
    ).toHaveLength(32);
    expect(
      firstBatch.candidates.find(({ item }) => item.id === older.shortcode)
        ?.waitingDays,
    ).toBeGreaterThan(1_000);
    const exactBoost = firstBatch.candidates.find(
      ({ item, check }) => item.id === boosted && check === "a",
    );
    expect(exactBoost?.score).toBeGreaterThan(250);
    expect(
      firstBatch.candidates.find(
        ({ item, check }) => item.id === boosted && check === "b",
      ),
    ).toBeUndefined();
    const deadline = firstBatch.candidates.find(({ urgent }) => urgent);
    expect(deadline?.score).toBeGreaterThan(exactBoost?.score ?? 0);
    const solelyOtherCheck = await readLedgerCandidatesWith(
      ctx.db,
      { sources: [source], deferrals: [] },
      { ...options, id: boosted },
    );
    expect(solelyOtherCheck.candidates[0]?.score).toBeLessThan(250);

    const composition = { sources: [source], deferrals: [] };
    const ledgerPage = (cursor?: string, query?: string) =>
      readWorkLedgerWith(ctx.db, composition, member.id, { cursor, query });
    const first = await ledgerPage();
    expect(first.items).toHaveLength(24);
    await expect(
      ledgerPage(first.nextCursor!, "different scope"),
    ).rejects.toThrow("This cursor belongs to another Work ledger or filter.");
    const returned = first.items.map((row) => row.id);
    let cursor = first.nextCursor;
    for (let pageIndex = 0; cursor && pageIndex < 8; pageIndex += 1) {
      const page = await ledgerPage(cursor);
      returned.push(...page.items.map((row) => row.id));
      cursor = page.nextCursor;
    }
    expect(cursor).toBeNull();
    expect(returned).toHaveLength(ids.length);
    expect(new Set(returned)).toEqual(new Set(ids));
  });

  it("applies the member fence before ranking canonical ledger checks or counting coverage", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic Work member",
      userId: ctx.actor.userId,
    });
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic second member",
    });
    const id = "PUR-AAAAA";
    const hidden = "PUR-BBBBB";
    const specialist = {
      ...fakeSource(
        "purchase-missing-items",
        [
          {
            key: "assigned",
            recordId: id,
            reasons: ["a"],
            owners: [member.id],
          },
          {
            key: "foreign",
            recordId: hidden,
            reasons: ["a"],
            owners: [other.id],
          },
        ],
        { entity: "purchase" },
      ),
      outcomeCheck: "purchase_itemization" as const,
    };
    const waiting = fakeSource(
      "waiting:purchase",
      [
        {
          key: "wait",
          recordId: id,
          reasons: ["purchase_itemization"],
          owners: [member.id],
        },
      ],
      { entity: "purchase", executor: "external" },
    );
    const incomplete = fakeSource(
      "missing-foreign-input",
      [
        {
          key: "missing",
          recordId: hidden,
          reasons: ["a"],
          owners: [other.id],
        },
      ],
      { entity: "purchase" },
    );
    const sources = [
      specialist,
      waiting,
      {
        ...incomplete,
        candidates: async (
          db: Parameters<WorkSource["candidates"]>[0],
          scope: Parameters<WorkSource["candidates"]>[1],
        ) => {
          const candidates = await incomplete.candidates(db, scope);
          return (
            candidates && { ...candidates, missingInputs: candidates.query }
          );
        },
      },
    ];
    const options = {
      memberPartyId: member.id,
      priorities: sql`SELECT ${hidden}::text AS shortcode, 'purchase_itemization'::text AS "check", ${workPriorityMode.enum.boost}::text AS mode`,
      day: "2026-12-31",
      limit: 24,
    };
    const execute = vi.spyOn(getDb(ctx.db), "execute");
    try {
      const result = await readLedgerCandidatesWith(
        ctx.db,
        { sources, deferrals: [] },
        options,
      );
      const statement = execute.mock.calls[0]?.[0];
      if (!statement || typeof statement === "string")
        throw new Error("Expected the ledger SQL statement");
      const { params } = new PgDialect().sqlToQuery(statement.getSQL());
      expect(params.length).toBeLessThan(128);
      expect(result.partial).toEqual([]);
      expect(
        result.candidates.map(({ item, check }) => [
          item.id,
          check,
          item.executor,
        ]),
      ).toEqual([[id, "purchase_itemization", "human"]]);
      const detail = await readLedgerCandidatesWith(
        ctx.db,
        { sources, deferrals: [] },
        { ...options, id: hidden },
      );
      expect(detail.candidates).toEqual([]);
      expect(detail.partial).toEqual([]);
    } finally {
      execute.mockRestore();
    }
  });

  it("shares priorities across batches while respecting ownership and deferrals", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic primary member",
      userId: ctx.actor.userId,
    });
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic other member",
    });
    const projectRecord = await insertWithShortcode(ctx.db, "project", {
      name: "Synthetic boosted project",
    });
    const productRecord = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic dismissed product",
    });

    const entities = [
      "project",
      "task",
      "recipe",
      "ingredient",
      "cookbook",
      "location",
      "inventory",
      "meal",
      "product",
    ] as const;
    const sources: WorkSource[] = entities.map((entity) => {
      if (entity === "project") {
        return fakeSource(
          "multi-project",
          [
            {
              key: "mine-single",
              recordId: projectRecord.shortcode,
              reasons: ["a"],
              owners: [member.id],
              executor: "human",
            },
            {
              key: "mine-dup",
              recordId: "PRJ-DUPAA",
              reasons: ["a"],
              owners: [member.id, member.id],
              executor: "human",
            },
            {
              key: "mine-null",
              recordId: "PRJ-NUNAA",
              reasons: ["a"],
              owners: [member.id, null],
              executor: "human",
            },
            {
              key: "only-null",
              recordId: "PRJ-NUNBB",
              reasons: ["a"],
              owners: [null],
              executor: "human",
            },
            {
              key: "joint",
              recordId: "PRJ-JNTAA",
              reasons: ["a"],
              owners: [member.id, other.id],
              executor: "human",
            },
            {
              key: "foreign-exclusive",
              recordId: "PRJ-EXCAA",
              reasons: ["a"],
              owners: [member.id],
              exclusiveOwner: other.id,
              executor: "human",
            },
            {
              key: "agent-empty",
              recordId: "PRJ-AGTAA",
              reasons: ["a"],
              owners: [],
              executor: "agent",
            },
            {
              key: "human-empty",
              recordId: "PRJ-HUMAA",
              reasons: ["a"],
              owners: [],
              executor: "human",
            },
            {
              key: "shared-row",
              recordId: "PRJ-SHRAA",
              reasons: ["a"],
              shared: true,
              executor: "human",
            },
            {
              key: "deferred-row",
              recordId: "PRJ-DEFAA",
              reasons: ["a"],
              owners: [member.id],
              executor: "human",
            },
          ],
          { entity, executor: "dynamic" },
        );
      }
      if (entity === "product") {
        return fakeSource(
          "multi-product",
          [
            {
              key: "dismissed-child",
              recordId: productRecord.shortcode,
              reasons: ["a", "b"],
              shared: true,
            },
          ],
          { entity },
        );
      }
      return fakeSource(`multi-${entity}`, [], { entity });
    });

    const execute = vi.spyOn(getDb(ctx.db), "execute");
    const dialect = new PgDialect();
    try {
      const result = await readLedgerCandidatesWith(
        ctx.db,
        { sources, deferrals: [sql`work.key = ${"deferred-row"}`] },
        {
          memberPartyId: member.id,
          day: "2026-12-31",
          limit: 24,
          priorities: sql`
            SELECT ${projectRecord.shortcode}::text AS shortcode, 'a'::text AS "check", ${workPriorityMode.enum.boost}::text AS mode
            UNION ALL SELECT ${productRecord.shortcode}::text, NULL::text, ${workPriorityMode.enum.boost}::text
            UNION ALL SELECT ${productRecord.shortcode}::text, 'b'::text, ${workPriorityInput.shape.intent.enum.dismiss}::text`,
        },
      );
      const queries = execute.mock.calls.flatMap(([statement]) =>
        typeof statement === "string"
          ? []
          : [dialect.sqlToQuery(statement.getSQL())],
      );
      const rankings = queries.filter(({ sql: query }) =>
        query.includes("window_position"),
      );
      // 9 entities > 8 per batch => 2 batches, with priorities hoisted once.
      expect(rankings).toHaveLength(2);
      expect(queries).toHaveLength(3);
      // Verify exact access control, deferral isolation, owners JSONB, and boosts.
      const projectCandidates = result.candidates.filter(
        ({ item }) => item.entity === "project",
      );
      const byText = (a: string | null, b: string | null) =>
        (a ?? "").localeCompare(b ?? "");
      expect(projectCandidates.map(({ item }) => item.id).sort(byText)).toEqual(
        [projectRecord.shortcode, "PRJ-AGTAA", "PRJ-DUPAA", "PRJ-SHRAA"].sort(
          byText,
        ),
      );
      expect(
        projectCandidates.find(
          ({ item }) => item.id === projectRecord.shortcode,
        )?.item.owners,
      ).toEqual([{ id: member.shortcode, name: member.name }]);
      expect(
        projectCandidates.find(({ item }) => item.id === "PRJ-AGTAA")?.item
          .owners,
      ).toEqual([]);
      expect(
        projectCandidates
          .find(({ item }) => item.id === "PRJ-SHRAA")
          ?.item.owners.map((owner) => owner.id)
          .sort(byText),
      ).toEqual([member.shortcode, other.shortcode].sort(byText));
      expect(
        projectCandidates.find(
          ({ item }) => item.id === projectRecord.shortcode,
        )?.score,
      ).toBeGreaterThan(250);
      const productA = result.candidates.find(
        ({ item, check }) =>
          item.id === productRecord.shortcode && check === "a",
      );
      const productB = result.candidates.find(
        ({ item, check }) =>
          item.id === productRecord.shortcode && check === "b",
      );
      expect(productA?.score).toBeGreaterThan(250);
      expect(productB?.score).toBeLessThan(250);
    } finally {
      execute.mockRestore();
    }
  });

  it("reserves enrichment time from the parent read budget while keeping the 14s candidate cap", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic budget member",
      userId: ctx.actor.userId,
    });
    const observed: (number | undefined)[] = [];
    const base = fakeSource(
      "budget-ledger",
      [{ key: "row", recordId: "PRD-BGTAA", reasons: ["a"], shared: true }],
      { entity: "product" },
    );
    const source: WorkSource = {
      ...base,
      inputLabel: "Synthetic budget ledger source",
      candidates: async (db, scope) => {
        observed.push(interactiveStatementTimeoutMs());
        return base.candidates(db, scope);
      },
    };
    const runWithParent = (transportBudgetMs: number) =>
      withOperationReadBudget(true, transportBudgetMs, async () => {
        const result = await readLedgerCandidatesWith(
          ctx.db,
          { sources: [source], deferrals: [] },
          {
            memberPartyId: member.id,
            day: "2026-12-31",
            limit: 24,
            priorities: sql`SELECT NULL::text AS shortcode, NULL::text AS "check", NULL::text AS mode WHERE false`,
          },
        );
        return { result, remainingMs: interactiveStatementTimeoutMs() };
      });

    // 8s transport budget => ~7s parent statement deadline => ~4s candidate
    // budget after reserving 3s for enrichment.
    const small = await runWithParent(8_000);
    expect(observed.at(-1)).toBeGreaterThan(3_000);
    expect(observed.at(-1)).toBeLessThanOrEqual(4_000);
    expect(small.result.candidates).toHaveLength(1);
    expect(small.result.partial).toEqual([]);
    expect(small.remainingMs).toBeGreaterThan(6_000);

    // 3.5s transport budget => ~2.5s parent deadline <= 3s reserve => skips
    // candidate reads immediately and leaves parent budget for enrichment.
    const countBeforeTight = observed.length;
    const tight = await runWithParent(3_500);
    expect(observed).toHaveLength(countBeforeTight);
    expect(tight.result.candidates).toEqual([]);
    expect(tight.result.partial).toEqual([
      "Synthetic budget ledger source did not load in time.",
    ]);
    expect(tight.remainingMs).toBeGreaterThan(2_000);

    // Large parent budget keeps the existing 14s cap (13s statement timeout).
    await runWithParent(25_000);
    expect(observed.at(-1)).toBeGreaterThan(10_000);
    expect(observed.at(-1)).toBeLessThanOrEqual(13_000);
  });

  it("reads ledger batches holding deadline sources first while keeping stable order", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic deadline order member",
      userId: ctx.actor.userId,
    });
    const observed: string[] = [];
    const trackedSource = (
      id: string,
      entity: NonNullable<WorkSource["entity"]>,
      rows: Row[] = [],
    ): WorkSource => {
      const base = fakeSource(id, rows, { entity });
      return {
        ...base,
        candidates: async (db, scope) => {
          observed.push(id);
          return base.candidates(db, scope);
        },
      };
    };
    const filler = (
      entity: NonNullable<WorkSource["entity"]>,
      count: number,
      extra: WorkSource[] = [],
    ) => [
      ...Array.from({ length: count }, (_, index) =>
        trackedSource(`${entity}:${index}`, entity),
      ),
      ...extra,
    ];
    // 5 batches (>3 concurrent slots): 3 non-deadline batches followed by 2
    // deadline batches (expense, then task+project).
    const sources: WorkSource[] = [
      ...filler("product", 4, [
        trackedSource("product:row", "product", [
          {
            key: "prod-row",
            recordId: "PRD-DRDAA",
            reasons: ["a"],
            shared: true,
          },
        ]),
      ]),
      ...filler("vendor", 5),
      ...filler("purchase", 5),
      ...filler("expense", 4, [
        trackedSource("expense-past-due-plan", "expense", [
          {
            key: "exp-deadline",
            recordId: "EXP-DRDAA",
            date: "2025-01-01",
            reasons: ["a"],
            shared: true,
          },
        ]),
      ]),
      ...filler("task", 3, [
        trackedSource("task-overdue", "task", [
          {
            key: "task-deadline",
            recordId: "TSK-DRDAA",
            date: "2025-01-01",
            reasons: ["a"],
            shared: true,
          },
        ]),
      ]),
      trackedSource("project:1", "project"),
      trackedSource("project-missed-end", "project", [
        {
          key: "project-deadline",
          recordId: "PRJ-DRDAA",
          date: "2025-01-01",
          reasons: ["a"],
          shared: true,
        },
      ]),
    ];

    const result = await readLedgerCandidatesWith(
      ctx.db,
      { sources, deferrals: [] },
      {
        memberPartyId: member.id,
        day: "2026-12-31",
        limit: 24,
        priorities: sql`SELECT NULL::text AS shortcode, NULL::text AS "check", NULL::text AS mode WHERE false`,
      },
    );

    expect(observed.filter((id) => id.endsWith(":0"))).toEqual([
      "expense:0",
      "task:0",
      "product:0",
      "vendor:0",
      "purchase:0",
    ]);
    expect(result.partial).toEqual([]);
    expect(
      result.candidates.map(({ item, urgent }) => [item.id, urgent]),
    ).toEqual(
      expect.arrayContaining([
        ["EXP-DRDAA", true],
        ["TSK-DRDAA", true],
        ["PRJ-DRDAA", true],
        ["PRD-DRDAA", false],
      ]),
    );
  });
  const read = (
    sources: WorkSource[],
    input: WorkQueueInput = {},
    deferrals: ReturnType<typeof sql>[] = [],
  ) =>
    readWorkQueueWith(
      ctx.db,
      { sources, deferrals },
      {
        input: { pageSize: 100, ...input },
        memberPartyId: null,
        memberOnly: false,
      },
    );

  it("prunes impossible sources and pages each admitted cause independently", async () => {
    const admitted = fakeSource(
      "admitted",
      [
        { key: "one", reasons: ["a"] },
        { key: "two", reasons: ["a", "b"] },
      ],
      { family: "research", executor: "agent", entity: "product" },
    );
    const family = fakeSource("family", [], { family: "account" });
    const executor = fakeSource("executor", [], {
      family: "research",
      executor: "external",
    });
    const entity = fakeSource("entity", [], {
      family: "research",
      executor: "agent",
      entity: "vendor",
    });
    const reason = {
      ...fakeSource("reason", [], { family: "research", executor: "agent" }),
      reasons: [{ key: "c", label: "Reason c" }],
    };
    const other = fakeSource("other", [{ key: "three", reasons: ["a"] }], {
      family: "research",
      executor: "agent",
      entity: "product",
    });
    const page = await read(
      [admitted, family, executor, entity, reason, other],
      { family: "research", executor: "agent", entity: "product", reason: "a" },
    );
    expect(page.meta.totalCount).toBe(0); // Declared Type also filters the resulting relation.
    for (const source of [family, executor, entity, reason])
      expect(source.candidates).not.toHaveBeenCalled();
    expect(admitted.candidates).toHaveBeenCalledOnce();
    const readCauses = (
      input: Parameters<typeof readWorkCausesWith>[2]["input"],
    ) =>
      readWorkCausesWith(
        ctx.db,
        { sources: [admitted, other], deferrals: [] },
        {
          input: { reason: "a", ...input },
          memberPartyId: null,
          memberOnly: false,
        },
      );
    const summary = await readCauses({});
    expect(summary.causes.map(({ source, count }) => [source, count])).toEqual([
      ["admitted", 2],
      ["other", 1],
    ]);
    expect(summary.totalCount).toBe(3);
    const cause = summary.causes[0]!.key;
    const first = await readCauses({ cause, order: "oldest", limit: 1 });
    expect(first.items.map((row) => row.key)).toEqual(["one"]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await readCauses({
      cause,
      order: "oldest",
      limit: 1,
      cursor: first.nextCursor ?? "",
    });
    expect(second.items.map((row) => row.key)).toEqual(["two"]);
    expect(second.nextCursor).toBeNull();
    const recordSource = fakeSource("record", [], { entity: "product" });
    const unrelated = fakeSource("unrelated-record", [], { entity: "vendor" });
    await readRecordWorkQueueWith(
      ctx.db,
      { sources: [recordSource, unrelated], deferrals: [] },
      { id: "PRD-AAAAA", memberPartyId: null, memberOnly: false },
    );
    expect(recordSource.candidates).toHaveBeenCalledWith(
      ctx.db,
      expect.objectContaining({
        record: { entity: "product", id: "PRD-AAAAA" },
      }),
    );
    expect(unrelated.candidates).not.toHaveBeenCalled();
    await read([recordSource, unrelated], {
      entity: "product",
      entityPresence: "has",
    });
    expect(unrelated.candidates).toHaveBeenCalledOnce();
    vi.mocked(unrelated.candidates).mockClear();
    await read([recordSource, unrelated], { entityPresence: "none" });
    expect(unrelated.candidates).not.toHaveBeenCalled();
  });

  it("skips reason-only diagnostics before record summaries and keeps mixed record sources", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic member",
      userId: ctx.actor.userId,
    });
    const diagnostic = fakeSource("diagnostic", [
      { key: "diagnostic", reasons: ["a"], shared: true },
    ]);
    const mixed = {
      ...fakeSource(
        "mixed",
        [{ key: "mixed", recordId: "PRD-ABCDE", reasons: ["b"], shared: true }],
        { entity: "product" },
      ),
      entity: null,
      mixedRecordSource: true as const,
    };
    const read = (recordsOnly: boolean) =>
      readWorkCausesWith(
        ctx.db,
        { sources: [diagnostic, mixed], deferrals: [] },
        {
          input: {},
          memberPartyId: member.id,
          memberOnly: true,
          recordsOnly,
          pageSummary: true,
        },
      );
    const result = await read(true);
    expect(result.causes.map((c) => c.source)).toEqual(["mixed"]);
    expect(diagnostic.candidates).not.toHaveBeenCalled();
    expect((await read(false)).causes.map((c) => c.source)).toContain(
      "diagnostic",
    );
    expect(diagnostic.candidates).toHaveBeenCalledOnce();
  });

  it("keeps private row IDs out of member Work items and cursors", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic Work member",
      userId: ctx.actor.userId,
    });
    const privateIds = [crypto.randomUUID(), crypto.randomUUID()];
    const refs = ["PRD-AAAAA", "PRD-BBBBB"];
    const source = fakeSource(
      "private-key",
      privateIds.map((id, index) => ({
        key: `synthetic:${id}`,
        name: "Synthetic record",
        recordId: refs[index],
        reasons: ["a"],
        owners: [member.id],
      })),
      { entity: "product", family: "research" },
    );
    const readCauses = (
      input: Parameters<typeof readWorkCausesWith>[2]["input"],
    ) =>
      readWorkCausesWith(
        ctx.db,
        { sources: [source], deferrals: [] },
        {
          input,
          memberPartyId: member.id,
          memberOnly: true,
          recordsOnly: true,
        },
      );
    const { causes } = await readCauses({});
    const cause = causes[0]?.key;
    if (!cause) throw new Error("Work cause missing");
    const first = await readCauses({ cause, limit: 1 });
    if (!first.nextCursor) throw new Error("Work continuation missing");
    const second = await readCauses({
      cause,
      limit: 1,
      cursor: first.nextCursor,
    });
    expect(second.nextCursor).toBeNull();
    const items = [...first.items, ...second.items];
    expect(new Set(items.map((item) => item.id))).toEqual(new Set(refs));
    expect(new Set(items.map((item) => item.key)).size).toBe(2);
    for (const id of privateIds) {
      expect(JSON.stringify(items)).not.toContain(id);
      expect(decodeBase64UrlText(first.nextCursor)).not.toContain(id);
    }
  });

  it("keeps finished cause counts when one source runs out of time", async () => {
    const ready = fakeSource(
      "ready",
      [
        { key: "Alpha", reasons: ["a", "b"], executor: "agent" },
        { key: "Beta", reasons: ["b"], executor: "human" },
        { key: "Deferred", reasons: ["a"], executor: "agent" },
      ],
      { executor: "dynamic" },
    );
    const slow = {
      ...fakeSource("slow", [], { executor: "agent" }),
      candidates: async () => {
        throw createAppError(
          "DATABASE_CONNECTION_TIMEOUT",
          "Work read timed out",
        );
      },
    };
    const composition = {
      sources: [ready, slow],
      deferrals: [sql`key = ${"Deferred"}`],
    };
    const viewer = { memberPartyId: null, memberOnly: false };
    const summary = await readWorkCausesWith(ctx.db, composition, {
      ...viewer,
      input: { reason: ["a", "b"] },
    });
    expect(summary.totalCount).toBeUndefined();
    expect(summary.causes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: "ready///agent_work",
          count: 1,
          actions: [
            expect.objectContaining({ id: "ready:repair", scope: "group" }),
          ],
        }),
        expect.objectContaining({ key: "ready///member_hold", count: 1 }),
        expect.objectContaining({
          key: "slow///agent_work",
          count: null,
          partialReason: "time_budget",
        }),
      ]),
    );
    const page = await readWorkCausesWith(ctx.db, composition, {
      ...viewer,
      input: {
        cause: "ready///member_hold",
        reason: "b",
        reasonExclude: "a",
        limit: 1,
      },
    });
    expect(page.items.map((row) => row.key)).toEqual(["Beta"]);
  });

  it("routes shared and unresolved owners, resolves @me, and fences member reads", async () => {
    const otherUser = testUserId("synthetic-work-engine-other");
    await getDb(ctx.db).insert(user).values({
      id: otherUser,
      name: "Synthetic second member",
      email: "work-engine-other@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const first = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic first member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const second = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic second member",
      kind: "member",
      userId: otherUser,
    });
    const base = fakeSource(
      "owners",
      [
        {
          key: "mine",
          reasons: ["a"],
          owners: [first.id],
          exclusiveOwner: first.id,
        },
        {
          key: "theirs",
          reasons: ["a"],
          owners: [second.id],
          exclusiveOwner: second.id,
        },
        { key: "both", reasons: ["a"], owners: [first.id, second.id] },
        {
          key: "shared",
          reasons: ["a"],
          shared: true,
          exclusiveOwner: second.id,
        },
        {
          key: "unresolved",
          reasons: ["a"],
          owners: [null],
          exclusiveOwner: second.id,
        },
        { key: "missing", reasons: ["a"] },
      ],
      { executor: "agent" },
    );
    const source: WorkSource = {
      ...base,
      inputLabel: "Synthetic source checks",
      candidates: async (db, scope) => {
        const candidates = await base.candidates(db, scope);
        return candidates && { ...candidates, missingInputs: candidates.query };
      },
    };
    const composition = { sources: [source], deferrals: [] };
    const household = await read([source]);
    expect(household.meta.totalCount).toBeUndefined();
    expect(household.meta.incompleteSources).toEqual([
      {
        source: "owners",
        label: "Synthetic source checks",
        count: 6,
        message: expect.stringContaining("derived-data pass"),
      },
    ]);
    expect(
      household.items
        .find((row) => row.key === "shared")
        ?.owners.map((owner) => owner.id)
        .sort(),
    ).toEqual([first.shortcode, second.shortcode].sort());
    expect(
      household.items.find((row) => row.key === "unresolved")?.owners,
    ).toEqual([]);
    const input = await resolveFilterTokens(
      { db: ctx.db, actorContext: ctx.actor },
      workQueueInput,
      workQueueInput.parse({ owner: CURRENT_MEMBER_FILTER }),
    );
    expect(input.owner).toBe(first.shortcode);
    const own = await readWorkQueueWith(ctx.db, composition, {
      input,
      memberPartyId: first.id,
      memberOnly: false,
    });
    expect(own.items.map((row) => row.key)).toEqual(["both", "mine", "shared"]);
    expect(own.meta.incompleteSources?.[0]?.count).toBe(3);
    const noValue = await read([source], {
      owner: first.shortcode,
      ownerPresence: "none",
    });
    expect(noValue.items.map((row) => row.key)).toEqual([
      "both",
      "mine",
      "missing",
      "shared",
      "unresolved",
    ]);
    const anyValue = await read([source], {
      owner: first.shortcode,
      ownerPresence: "has",
    });
    expect(anyValue.items.map((row) => row.key)).toEqual([
      "both",
      "mine",
      "shared",
      "theirs",
    ]);
    const fenced = await readWorkQueueWith(ctx.db, composition, {
      input: { pageSize: 100 },
      memberPartyId: first.id,
      memberOnly: true,
    });
    expect(fenced.items.map((row) => row.key)).toEqual([
      "mine",
      "missing",
      "shared",
    ]);
    expect(fenced.meta.incompleteSources?.[0]?.count).toBe(3);
    const memberPage = await readWorkCausesWith(ctx.db, composition, {
      input: { cause: "owners///agent_work", limit: 1 },
      memberPartyId: first.id,
      memberOnly: true,
    });
    expect(memberPage.coverage.incompleteSources).toEqual(
      fenced.meta.incompleteSources,
    );
    const fencedSummary = await readWorkQueueWith(ctx.db, composition, {
      input: { pageSize: 0 },
      memberPartyId: first.id,
      memberOnly: true,
    });
    expect(fencedSummary.meta.totalCount).toBeUndefined();
    expect(fencedSummary.causes[0]?.count).toBeNull();
    expect(fencedSummary.meta).toMatchObject({
      incompleteSources: fenced.meta.incompleteSources,
    });
    const unlinked = await readWorkQueueWith(ctx.db, composition, {
      input: {},
      memberPartyId: null,
      memberOnly: true,
    });
    expect(unlinked.items.map((row) => row.key)).toEqual(["shared"]);
    expect(unlinked.meta.incompleteSources?.[0]?.count).toBe(1);
    const withoutMe = await read([source], { ownerExclude: first.shortcode });
    expect(withoutMe.items.map((row) => row.key)).toEqual([
      "missing",
      "theirs",
      "unresolved",
    ]);

    const records = fakeSource(
      "member-records",
      [
        {
          key: "a-first",
          recordId: "PRD-AAAAA",
          reason: "First reason",
          reasons: ["a"],
          owners: [first.id],
          executor: "human",
        },
        {
          key: "b-repeat",
          recordId: "prd-aaaaa",
          reason: "Second reason",
          reasons: ["b"],
          shared: true,
          executor: "human",
        },
        {
          key: "c-shared",
          recordId: "PRD-BBBBB",
          reasons: ["a"],
          shared: true,
          executor: "human",
        },
        {
          key: "d-other",
          recordId: "PRD-CCCCC",
          reasons: ["a"],
          owners: [second.id],
          executor: "human",
        },
        {
          key: "e-agent",
          recordId: "PRD-DDDDD",
          reasons: ["a"],
          shared: true,
          executor: "agent",
        },
        {
          key: "f-deferred",
          recordId: "PRD-EEEEE",
          reasons: ["a"],
          shared: true,
          executor: "human",
        },
        {
          key: "g-without-record",
          reasons: ["a"],
          shared: true,
          executor: "human",
        },
      ],
      { entity: "product", executor: "dynamic" },
    );
    expect(
      await readMemberWorkRecordsWith(
        ctx.db,
        { sources: [records], deferrals: [sql`key = ${"f-deferred"}`] },
        first.id,
      ),
    ).toEqual([
      {
        entity: "product",
        id: "PRD-AAAAA",
        reason: "First reason",
        since: null,
      },
      {
        entity: "product",
        id: "PRD-BBBBB",
        reason: "Synthetic reason",
        since: null,
      },
    ]);
  });

  const readDiagnostics = (
    input: WorkQueueInput,
    memberPartyId: Parameters<
      typeof readWorkQueueWith
    >[2]["memberPartyId"] = null,
    memberOnly = false,
  ) =>
    readWorkQueueWith(
      ctx.db,
      { ...diagnosticWorkSources(), deferrals: [] },
      { input, memberPartyId, memberOnly },
    );

  it("distinguishes an unavailable diagnostic from an empty cause without exposing it to record readers", async () => {
    const key = "dependencyCycles" as const;
    const issue = {
      key,
      state: "unavailable" as const,
      pending: false,
      error: null,
      computedAt: null,
    };
    const source = { ...fakeSource(key, []), candidates: async () => null };
    const page = (recordsOnly: boolean) =>
      readWorkCausesWith(
        ctx.db,
        {
          sources: [source],
          deferrals: [],
          incompleteDiagnosticSources: async () => [issue],
        },
        {
          input: { cause: `${key}///member_hold` },
          memberPartyId: null,
          memberOnly: recordsOnly,
          recordsOnly,
        },
      );
    expect(await page(false)).toMatchObject({
      items: [],
      partialReason: "incomplete_sources",
      coverage: { incompleteDiagnosticSources: [issue] },
    });
    expect((await page(true)).coverage).toEqual({});
  });

  it("evaluates live diagnostic counts directly without ProjectReadSnapshot caching", async () => {
    const empty = await readDiagnostics({ reason: "dependencyCycles" });
    expect(empty.items).toEqual([]);
    expect(empty.meta.incompleteDiagnosticSources).toEqual([]);
    const counts = await loadWorkDiagnosticFacts(ctx.db);
    expect(counts).toMatchObject({
      cancellationConservationViolations: 0,
      duplicateSettledMoney: 0,
    });
  });

  it("composes real gap sources with their declared labels and fresh record facts", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic source gap widget",
        categoryId: null,
        expectedQuantity: 1,
      }),
      ctx.actor,
    );
    const queue = await readComposedQueue(ctx.db, {
      input: {
        reason: "product_category",
        query: "Synthetic source gap widget",
      },
      memberPartyId: null,
      memberOnly: false,
    });
    expect(queue.meta.totalCount).toBe(1);
    expect(queue.items).toEqual([
      expect.objectContaining({
        id: product.id,
        family: "research",
        executor: "external",
        reason: "Left for a member research session",
        reasonKeys: expect.arrayContaining(["product_category"]),
      }),
    ]);
    expect(queue.items[0]?.gaps.map((gap) => gap.check)).toContain(
      "product_category",
    );
    expect(queue.meta.incompleteSources).toEqual([]);
    const excluded = await readComposedQueue(ctx.db, {
      input: { reason: "product_category", reasonExclude: "product_category" },
      memberPartyId: null,
      memberOnly: false,
    });
    expect(excluded.meta.totalCount).toBe(0);
    const linkedIngredient = await createIngredientFixture(
      ctx.db,
      { name: "Synthetic optional linked ingredient", aliases: [] },
      ctx.actor,
    );
    const conversionProduct = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic optional linked product",
      ingredientId: linkedIngredient.entityId,
    });
    await writeProductConversionCoverageProjection(ctx.db, [
      {
        productId: conversionProduct.id,
        coverageTier: "partial",
        status: "ready",
        coveredKinds: ["weight"],
        applicableKinds: ["volume", "weight"],
        islandCount: 1,
      },
    ]);
    const conversion = (filters: Pick<WorkQueueInput, "view" | "executor">) =>
      readComposedQueue(ctx.db, {
        input: { ...filters, reason: "ingredientsWithPartialCoverage" },
        memberPartyId: null,
        memberOnly: false,
      });
    expect((await conversion({ executor: "agent" })).items).toEqual([]);
    expect((await conversion({ view: "problems" })).items).toMatchObject([
      {
        id: conversionProduct.shortcode,
        executor: "external",
        reason: expect.stringContaining("source-backed conversion"),
        actions: [
          expect.objectContaining({
            id: "ingredientsWithPartialCoverage:repair-coverage",
          }),
        ],
      },
    ]);
  });
});
