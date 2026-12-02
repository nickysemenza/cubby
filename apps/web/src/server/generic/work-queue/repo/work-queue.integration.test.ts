import { entitySchema } from "@cubby/schemas/entity-core";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { kernelStage } from "@cubby/schemas/kernel/stage";
import { HOUSEHOLD_PROJECT_SHORTCODE } from "@cubby/schemas/project-fields";
import { testUserId } from "@cubby/schemas/testing";
import {
  workDiagnosticFacts,
  type WorkDiagnosticFacts,
} from "@cubby/schemas/work-diagnostic-facts";
import {
  workQueueInput,
  type WorkQueueInput,
  type WorkFamily,
  type WorkExecutor,
} from "@cubby/schemas/work-queue";
import { CURRENT_MEMBER_FILTER } from "@cubby/shared";
import { eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { seedFieldSuggestion } from "tooling/shared-suggestion-fixtures";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it, vi } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { getDb } from "~/server/db/helpers/core";
import { ask } from "~/server/db/kernel-schema";
import { project, financialAccount } from "~/server/db/schema";
import {
  readKernelDiagnostics,
  readKernelHealth,
} from "~/server/domains/work/repo/kernel-diagnostics";
import { loadWorkDiagnosticFacts } from "~/server/domains/work/repo/work-diagnostic-facts";
import {
  diagnosticWorkSources,
  computeWorkDiagnosticFacts,
} from "~/server/domains/work/service/work-diagnostics";
import { readWorkQueue as readComposedQueue } from "~/server/domains/work/service/work-queue-read";
import { resolveFilterTokens } from "~/server/entity-kernel/filter-tokens";
import { needsYou } from "~/server/kernel/api";
import { askBlockedGap } from "~/server/kernel/ask-gap";
import { drainStoredDerived } from "~/server/testing/background-queue";
import { publishAllQualityFixtures } from "~/server/testing/quality.fixtures";
import {
  createIngredientFixture,
  createInventoryFixture,
  createLocationFixture,
  createProductIdentityFixture,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  readMemberAgentEmailRecordsWith,
  readMemberWorkRecordsWith,
  readRecordWorkQueueWith,
  readWorkQueueWith,
} from "./work-queue";
import { selectWorkCandidates, type WorkSource } from "./work-source";

describe("Work health", () => {
  const ctx = withTestDb();

  it("preserves the diagnostics verdict without loading failure records", async () => {
    const now = new Date();
    const old = new Date(now.getTime() - 6 * 60_000);
    await getDb(ctx.db)
      .insert(ask)
      .values([
        ...Array.from({ length: 100 }, (_, i) => ({
          inputHash: `synthetic-health-failure-${i}`,
          feature: "synthetic-health",
          promptVersion: "1",
          producer: "model" as const,
          input: {},
          state: "unknown" as const,
          lastError: "Synthetic private failure detail",
        })),
        {
          inputHash: "synthetic-health-waiting",
          feature: "mailbox-relevance",
          promptVersion: "1",
          producer: "model",
          input: {},
          availableAt: old,
          createdAt: old,
        },
        {
          inputHash: "synthetic-health-answered",
          feature: "synthetic-health",
          promptVersion: "1",
          producer: "model",
          input: {},
          state: "answered",
          answeredAt: old,
        },
      ]);
    // Waiting work counts only while something waits on it.
    await getDb(ctx.db)
      .execute(sql`INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey")
      SELECT id, 'synthetic', 'synthetic:waiting' FROM "Ask"
      WHERE "inputHash" = 'synthetic-health-waiting'`);
    const baseline = await withDatabaseOperationMetrics(async (metrics) => {
      const diagnostics = await readKernelDiagnostics(ctx.db, ctx.actor);
      return { diagnostics, queries: metrics.queryCount };
    });
    const actual = await withDatabaseOperationMetrics(async (metrics) => {
      const health = await readKernelHealth(ctx.db, now);
      return { health, queries: metrics.queryCount };
    });
    expect(actual).toEqual({
      health: {
        readAt: now.toISOString(),
        lastFinishedAt: baseline.diagnostics.lastFinishedAt,
        stuckCount: 100,
        stuckGroups: [
          {
            type: "ask",
            kind: "synthetic-health",
            reason: "unknown_outcome",
            count: 100,
          },
        ],
        behind: true,
      },
      queries: 1,
    });
    expect(
      baseline.diagnostics.groups.reduce(
        (total, group) => total + group.stuck,
        0,
      ),
    ).toBe(100);
    expect(baseline.diagnostics.failures).toHaveLength(100);
    expect(baseline.queries).toBeGreaterThan(actual.queries);
    const cutoff = new Date(old.getTime() + 5 * 60_000);
    expect((await readKernelHealth(ctx.db, cutoff)).behind).toBe(false);
    expect(
      (await readKernelHealth(ctx.db, new Date(cutoff.getTime() + 1))).behind,
    ).toBe(true);
  });
});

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

  it("prunes impossible sources before preparing evidence and unions admitted rows", async () => {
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
    const union = await read([admitted, other], { reason: "a" });
    expect(union.items.map((row) => row.key)).toEqual(["one", "three", "two"]);
    expect(union.meta.totalCount).toBe(3);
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

  it("filters overlapping reasons, counts views and reason actions before offset paging", async () => {
    const source = fakeSource(
      "dynamic",
      [
        {
          key: "Alpha",
          reasons: ["a", "b", "b", "c"],
          executor: "agent",
          amount: -5,
          date: "2026-09-01",
        },
        {
          key: "Beta",
          reasons: ["b"],
          executor: "human",
          amount: 12,
          date: "2026-09-02",
        },
        { key: "Gamma", reasons: ["c"], executor: "external" },
        { key: "Deferred", reasons: ["a"], executor: "automatic" },
      ],
      { executor: "dynamic" },
    );
    const deferrals = [sql`key = ${"Deferred"}`];
    const page = await read(
      [source],
      { reason: ["a", "b"], group: "reason", pageSize: 1, pageIndex: 1 },
      deferrals,
    );
    expect(page.items.map((row) => row.key)).toEqual(["Beta"]);
    // Summary-only counts cover the same population before paging. A row
    // carrying two reasons belongs in both cells, but only once in margins.
    const summary = await read(
      [source],
      { reason: ["a", "b"], pageSize: 0 },
      deferrals,
    );
    expect(summary.items).toEqual([]);
    expect(summary.meta).toMatchObject({
      totalCount: 2,
      summary: {
        cells: [
          { reason: "a", entity: null, count: 1, oldest: "2026-09-01" },
          { reason: "b", entity: null, count: 2, oldest: "2026-09-01" },
        ],
        types: [{ entity: null, count: 2 }],
      },
    });
    expect(page.meta).toMatchObject({
      totalCount: 2,
      viewCounts: { all: 2, agent: 1, human: 1, external: 0, automatic: 0 },
      groups: [
        {
          key: "a",
          count: 1,
          actions: [{ id: "dynamic:repair", scope: "group" }],
        },
        {
          key: "b",
          count: 1,
          actions: [{ id: "dynamic:repair", scope: "group" }],
        },
      ],
    });
    const excluded = await read(
      [source],
      { reason: "b", reasonExclude: "a" },
      deferrals,
    );
    expect(excluded.items.map((row) => row.key)).toEqual(["Beta"]);
    expect(
      (
        await read(
          [source],
          { reason: "b", reasonExclude: "a", pageSize: 0 },
          deferrals,
        )
      ).meta.summary?.cells,
    ).toEqual([{ reason: "b", entity: null, count: 1, oldest: "2026-09-02" }]);
    const view = await read([source], { view: "agent" }, deferrals);
    expect(view.items.map((row) => row.key)).toEqual(["Alpha"]);
    expect(
      (await read([source], { view: "agent", pageSize: 0 }, deferrals)).meta
        .summary,
    ).toEqual({
      cells: [
        { reason: "a", entity: null, count: 1, oldest: "2026-09-01" },
        { reason: "b", entity: null, count: 1, oldest: "2026-09-01" },
        { reason: "c", entity: null, count: 1, oldest: "2026-09-01" },
      ],
      types: [{ entity: null, count: 1 }],
    });
    expect(view.meta.viewCounts).toMatchObject({
      all: 3,
      agent: 1,
      human: 1,
      external: 1,
    });
    const sorted = await read(
      [source],
      { sort: [{ orderBy: "amount", direction: "asc" }] },
      deferrals,
    );
    expect(sorted.items.map((row) => row.amount)).toEqual([-5, 12, null]);
    expect(
      (
        await read(
          [source],
          { executorExclude: "agent", query: "Beta" },
          deferrals,
        )
      ).items.map((row) => row.key),
    ).toEqual(["Beta"]);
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
    const base = fakeSource("owners", [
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
    ]);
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
    expect(household.meta.totalCount).toBe(6);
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
    const ownSummary = await readWorkQueueWith(ctx.db, composition, {
      input: { ...input, pageSize: 0 },
      memberPartyId: first.id,
      memberOnly: false,
    });
    expect(ownSummary.meta).toMatchObject({
      totalCount: 3,
      summary: {
        cells: [{ reason: "a", entity: null, count: 3, oldest: null }],
        types: [{ entity: null, count: 3 }],
      },
      incompleteSources: own.meta.incompleteSources,
    });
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
    expect(noValue.meta.totalCount).toBe(5);
    expect(noValue.meta.viewCounts).toMatchObject({ all: 5, human: 5 });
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
    expect(anyValue.meta.totalCount).toBe(4);
    expect(anyValue.meta.viewCounts).toMatchObject({ all: 4, human: 4 });
    expect(
      (
        await read([source], { owner: [first.shortcode, second.shortcode] })
      ).items.map((row) => row.key),
    ).toEqual(anyValue.items.map((row) => row.key));
    const fenced = await readWorkQueueWith(ctx.db, composition, {
      input: { pageSize: 100 },
      memberPartyId: first.id,
      memberOnly: true,
    });
    expect(fenced.items.map((row) => row.key)).toEqual(["mine", "shared"]);
    expect(fenced.meta.incompleteSources?.[0]?.count).toBe(2);
    const fencedSummary = await readWorkQueueWith(ctx.db, composition, {
      input: { pageSize: 0 },
      memberPartyId: first.id,
      memberOnly: true,
    });
    expect(fencedSummary.meta).toMatchObject({
      totalCount: 2,
      summary: {
        cells: [{ reason: "a", entity: null, count: 2, oldest: null }],
        types: [{ entity: null, count: 2 }],
      },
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
    const emailResearch = {
      ...fakeSource(
        "email:import-gap",
        [
          {
            key: "own",
            recordId: "EML-AAAAA",
            reasons: ["email:import-gap"],
            owners: [first.id],
            executor: "agent",
          },
          {
            key: "own-duplicate",
            recordId: "EML-AAAAA",
            reasons: ["email:import-gap"],
            owners: [first.id],
            executor: "agent",
          },
          {
            key: "other",
            recordId: "EML-BBBBB",
            reasons: ["email:import-gap"],
            owners: [second.id],
            executor: "agent",
          },
          {
            key: "human",
            recordId: "EML-CCCCC",
            reasons: ["email:import-gap"],
            owners: [first.id],
            executor: "human",
          },
          {
            key: "shared",
            recordId: "EML-DDDDD",
            reasons: ["email:import-gap"],
            shared: true,
            executor: "agent",
          },
        ],
        { entity: "email", executor: "dynamic" },
      ),
      reasons: [{ key: "email:import-gap", label: "Unresolved mail import" }],
    };
    expect(
      await readMemberAgentEmailRecordsWith(
        ctx.db,
        { sources: [emailResearch], deferrals: [] },
        first.id,
      ),
    ).toEqual([
      {
        entity: "email",
        id: "EML-AAAAA",
        reason: "Synthetic reason",
        since: null,
      },
      {
        entity: "email",
        id: "EML-DDDDD",
        reason: "Synthetic reason",
        since: null,
      },
    ]);
  });

  // Copy a writer-created Project through the identity writer to install the reserved system anchor.
  const diagnosticAnchor = async () => {
    const created = await createRepoEntity(ctx, "project", {
      name: "Synthetic diagnostic anchor",
    });
    const [row] = await getDb(ctx.db)
      .select()
      .from(project)
      .where(eq(project.shortcode, created.output.id));
    if (!row) throw new Error("Synthetic project was not persisted");
    const { id: _id, shortcode: _shortcode, ...values } = row;
    const anchor = await insertWithShortcode(ctx.db, "project", values, {
      generate: (entity) =>
        parseShortcodeFor(entity, HOUSEHOLD_PROJECT_SHORTCODE),
    });
    return anchor.id;
  };
  const publishDiagnostics = async (
    id: string,
    value: WorkDiagnosticFacts,
    computedAt = new Date(),
  ) => {
    const parsed = workDiagnosticFacts.parse(value);
    await getDb(ctx.db).execute(sql`
      INSERT INTO "ProjectReadSnapshot" ("entityId", kind, "workDiagnosticFacts", "workDiagnosticFactsComputedAt", "workDiagnosticFactsDecision")
      VALUES (${id}::uuid, ${entitySchema.enum.project}, ${JSON.stringify(parsed)}::jsonb,
        ${computedAt.toISOString()}::timestamp, '{"outcome":{"kind":"value"},"provenance":{"kind":"computed"}}'::jsonb)
      ON CONFLICT ("entityId") DO UPDATE SET "workDiagnosticFacts" = excluded."workDiagnosticFacts", "workDiagnosticFactsComputedAt" = excluded."workDiagnosticFactsComputedAt", "workDiagnosticFactsDecision" = excluded."workDiagnosticFactsDecision"`);
  };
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

  it("retains published diagnostic counts across missing inputs without read repair", async () => {
    const anchor = await diagnosticAnchor();
    const missing = await readDiagnostics({ reason: "dependencyCycles" });
    expect(missing.items).toEqual([]);
    expect(missing.meta.incompleteDiagnosticSources).toEqual([
      expect.objectContaining({
        key: "dependencyCycles",
        state: "unavailable",
      }),
    ]);
    await publishDiagnostics(anchor, {
      counts: { dependencyCycles: 17, unconnectedEntities: 0 },
      privateEntries: {},
    });
    const published = await readDiagnostics({ reason: "dependencyCycles" });
    expect(published.meta.totalCount).toBe(1);
    expect(published.items[0]?.reason).toContain("17 work items.");
    const knownEmpty = await readDiagnostics({ reason: "unconnectedEntities" });
    expect(knownEmpty.items).toEqual([]);
    expect(knownEmpty.meta.incompleteDiagnosticSources).not.toContainEqual(
      expect.objectContaining({ state: "unavailable" }),
    );
    // Retained tickets no longer report per-value freshness; the coarse pass owns failures.
    // A Project created mid-pass leaves that source unavailable without failing the pass.
    const partial = await computeWorkDiagnosticFacts(ctx.db, [anchor]);
    const facts = workDiagnosticFacts.parse(partial.get(anchor)?.value);
    expect(facts.counts).not.toHaveProperty("projectsWithDateDrift");
    expect(facts.counts.dependencyCycles).toBe(0);
    expect(
      (await loadWorkDiagnosticFacts(ctx.db))?.counts?.dependencyCycles,
    ).toBe(17);
    await getDb(ctx.db)
      .update(project)
      .set({ name: "Synthetic changed diagnostic anchor" })
      .where(eq(project.id, anchor));
    expect((await loadWorkDiagnosticFacts(ctx.db))?.pending).toBe(false);
    // The next pass converges after its upstream roots publish.
    await drainStoredDerived(ctx.db);
    const ready = await loadWorkDiagnosticFacts(ctx.db);
    expect(ready?.counts?.dependencyCycles).toBe(0);
    expect(ready).toMatchObject({ stale: false, pending: false, error: null });
    await getDb(ctx.db).execute(
      sql`INSERT INTO "ExternalSource" (slug, label, "vendorId", issuer) VALUES ('synthetic-work-source', 'Synthetic work source', NULL, false)`,
    );
    expect((await loadWorkDiagnosticFacts(ctx.db))?.pending).toBe(false);
    await getDb(ctx.db).execute(
      sql`UPDATE "ExternalSource" SET issuer = true WHERE slug = 'synthetic-work-source'`,
    );
    expect((await loadWorkDiagnosticFacts(ctx.db))?.pending).toBe(false);
  });

  it("pages stored private findings under current member ownership instead of private population samples", async () => {
    const anchor = await diagnosticAnchor();
    const first = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic diagnostic member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const otherUser = testUserId("synthetic-diagnostic-other");
    await getDb(ctx.db).insert(user).values({
      id: otherUser,
      name: "Synthetic diagnostic other",
      email: "diagnostic-other@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const second = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic diagnostic other",
      kind: "member",
      userId: otherUser,
    });
    const own = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic own account",
      ledgerPartyId: first.shortcode,
    });
    const other = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic other account",
      ledgerPartyId: second.shortcode,
    });
    const ownRef = {
      type: "financialAccount",
      shortcode: own.output.id,
    } as const;
    const otherRef = {
      type: "financialAccount",
      shortcode: other.output.id,
    } as const;
    await publishDiagnostics(anchor, {
      counts: { invalidFinancialJson: 3 },
      privateEntries: {
        invalidFinancialJson: [
          {
            key: "private:own",
            name: "Synthetic own finding",
            reason: "Synthetic private evidence",
            refs: [ownRef],
          },
          {
            key: "private:other",
            name: "Synthetic other finding",
            reason: "Synthetic private evidence",
            refs: [otherRef],
          },
          {
            key: "private:mixed",
            name: "Synthetic mixed finding",
            reason: "Synthetic private evidence",
            refs: [ownRef, otherRef],
          },
        ],
      },
    });
    const household = await readDiagnostics({
      reason: "invalidFinancialJson",
      pageSize: 1,
      pageIndex: 1,
      sort: [{ orderBy: "name", direction: "asc" }],
    });
    expect(household.meta.totalCount).toBe(3);
    expect(household.items).toHaveLength(1);
    const member = await readDiagnostics(
      { reason: "invalidFinancialJson" },
      first.id,
      true,
    );
    expect(member.items.map((row) => row.key)).toEqual(["private:own"]);
    expect(member.meta.totalCount).toBe(1);
    const searched = await readDiagnostics({
      reason: "invalidFinancialJson",
      query: "mixed",
      group: "reason",
    });
    expect(searched.meta.totalCount).toBe(1);
    expect(searched.meta.groups?.map((group) => group.count)).toEqual([1]);
    await getDb(ctx.db).execute(
      sql`UPDATE "FinancialAccount" SET "ledgerPartyId" = (SELECT id FROM "LedgerParty" WHERE shortcode = ${second.shortcode}) WHERE shortcode = ${own.output.id}`,
    );
    expect(
      (
        await readDiagnostics(
          { reason: "invalidFinancialJson" },
          first.id,
          true,
        )
      ).items,
    ).toEqual([]);
    // A deleted reference fails closed even though its published finding remains retained.
    await getDb(ctx.db)
      .update(financialAccount)
      .set({ deletedAt: new Date() })
      .where(eq(financialAccount.shortcode, own.output.id));
    expect(
      (
        await readDiagnostics(
          { reason: "invalidFinancialJson" },
          first.id,
          true,
        )
      ).meta.totalCount,
    ).toBe(0);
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
    const readResearch = () =>
      readComposedQueue(ctx.db, {
        input: {
          reason: "product_category",
          query: "Synthetic source gap widget",
        },
        memberPartyId: null,
        memberOnly: false,
      });
    const unpublished = await readResearch();
    expect(unpublished.meta.totalCount).toBe(0);
    expect(unpublished.meta.incompleteSources).toEqual([
      {
        source: "research:product",
        label: "Product quality checks",
        count: 1,
        message: expect.stringContaining("derived-data pass"),
      },
    ]);
    const human = await readComposedQueue(ctx.db, {
      input: {
        view: "human",
        reason: "product_category",
        query: "Synthetic source gap widget",
      },
      memberPartyId: null,
      memberOnly: false,
    });
    expect(human.meta.incompleteSources).toEqual([]);
    const agent = await readComposedQueue(ctx.db, {
      input: {
        view: "agent",
        reason: "product_category",
        query: "Synthetic source gap widget",
      },
      memberPartyId: null,
      memberOnly: false,
    });
    expect(agent.meta.incompleteSources).toEqual(
      unpublished.meta.incompleteSources,
    );
    await publishAllQualityFixtures(ctx.db);
    const queue = await readComposedQueue(ctx.db, {
      input: {
        reason: "product_category",
        query: "Synthetic source gap widget",
      },
      memberPartyId: null,
      memberOnly: false,
    });
    expect(queue.items).toEqual([
      expect.objectContaining({
        id: product.id,
        family: "research",
        executor: "agent",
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
    for (const name of ["Synthetic first shelf", "Synthetic second shelf"]) {
      const location = await createLocationFixture(
        ctx.db,
        makeLocationInput({ name }),
        ctx.actor,
      );
      await createInventoryFixture(
        ctx.db,
        {
          productId: product.entityId,
          locationId: location.entityId,
          amount: { value: 1, unit: "each" },
        },
        ctx.actor,
      );
    }
    await publishAllQualityFixtures(ctx.db);
    const problems = (executor?: WorkExecutor) =>
      readComposedQueue(ctx.db, {
        input: {
          family: "problem",
          reason: ["productsMissingPrice", "duplicateInventory"],
          query: "Synthetic source gap widget",
          executor,
        },
        memberPartyId: null,
        memberOnly: false,
      });
    expect(
      (await problems()).items
        .map((row) => ({ reason: row.reasonKeys[0], executor: row.executor }))
        .sort((a, b) => a.reason!.localeCompare(b.reason!)),
    ).toEqual([
      { reason: "duplicateInventory", executor: "human" },
      { reason: "productsMissingPrice", executor: "agent" },
    ]);
    expect(
      (await problems("agent")).items.map((row) => row.reasonKeys),
    ).toEqual([["productsMissingPrice"]]);
    expect(
      (await problems("human")).items.map((row) => row.reasonKeys),
    ).toEqual([["duplicateInventory"]]);
    const linkedIngredient = await createIngredientFixture(
      ctx.db,
      { name: "Synthetic optional linked ingredient", aliases: [] },
      ctx.actor,
    );
    await createIngredientFixture(
      ctx.db,
      { name: "Synthetic optional unlinked ingredient", aliases: [] },
      ctx.actor,
    );
    await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic optional linked product",
      ingredientId: linkedIngredient.entityId,
    });
    await publishAllQualityFixtures(ctx.db);
    const ingredientQueue = (input: Pick<WorkQueueInput, "view">) =>
      readComposedQueue(ctx.db, {
        input: {
          ...input,
          entity: "ingredient",
          query: "Synthetic optional",
          reason: [
            "unusedIngredientsWithProduct",
            "unusedIngredientsWithoutProduct",
          ],
        },
        memberPartyId: null,
        memberOnly: false,
      });
    const cleanup = await ingredientQueue({ view: "problems" });
    expect(
      cleanup.items.map((row) => row.actions.map((action) => action.id)),
    ).toEqual(
      expect.arrayContaining([
        ["unusedIngredientsWithProduct:delete"],
        ["unusedIngredientsWithoutProduct:delete"],
      ]),
    );
    const general = await ingredientQueue({});
    expect(general.items).toEqual([]);
    expect(general.meta.viewCounts).toMatchObject({
      all: 0,
      problems: 2,
      human: 0,
      agent: 0,
    });
    expect((await ingredientQueue({ view: "human" })).items).toEqual([]);
    expect((await ingredientQueue({ view: "agent" })).items).toEqual([]);
    const pendingProject = await createRepoEntity(ctx, "project", {
      name: "Synthetic source pending project",
      kind: "household",
    });
    for (const record of [
      {
        entity: "product",
        recordId: product.entityId,
        field: "model",
        suggestedValue: "Synthetic revised model",
      },
      {
        entity: "project",
        recordId: pendingProject.entityId,
        field: "emoji",
        suggestedValue: "🧰",
      },
    ])
      await seedFieldSuggestion(ctx.db, record);
    const retryProject = await createRepoEntity(ctx, "project", {
      name: "Synthetic source uncertain field request",
      kind: "household",
    });
    const retryGap = askBlockedGap(
      {
        inputHash: "synthetic-work-unknown-answer",
        state: "unknown",
        attempts: 1,
        maxAttempts: 3,
        cancelled: false,
        hosted: false,
        lastError: null,
      },
      "Suggest a project emoji",
    )!;
    const retryProjectScope = `project:${retryProject.entityId}`;
    const pendingProjectScope = `project:${pendingProject.entityId}`;
    await getDb(ctx.db).execute(sql`
      INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, gaps)
      VALUES ('fields', ${retryProjectScope}, 1, 'synthetic', ${kernelStage.enum.stuck}, ${JSON.stringify([retryGap])}::jsonb)
      ON CONFLICT ("scopeKind", "scopeKey") DO UPDATE SET gaps = excluded.gaps
    `);
    await getDb(ctx.db).execute(sql`
      UPDATE "ScopeState" SET gaps = gaps || ${JSON.stringify([retryGap])}::jsonb
      WHERE "scopeKind" = 'fields' AND "scopeKey" = ${pendingProjectScope}
    `);
    const memberWork = await needsYou(ctx.db, {
      selected: [{ entity: "project", shortcode: retryProject.output.id }],
    });
    expect(memberWork.items).toEqual([]);
    const pending = async (filters: WorkQueueInput) => {
      const result = await readComposedQueue(ctx.db, {
        input: {
          family: "suggestion",
          reason: "suggestions:field",
          query: "Synthetic source",
          ...filters,
        },
        memberPartyId: null,
        memberOnly: false,
      });
      return result.items.map((row) => row.id).sort();
    };
    expect(await pending({ entity: "product" })).toEqual([product.id]);
    expect(await pending({ entityExclude: "project" })).toEqual([product.id]);
    expect(await pending({ entity: ["product", "project"] })).toEqual(
      [product.id, pendingProject.output.id].sort(),
    );
    expect(
      await pending({ entity: "inventory", entityPresence: "has" }),
    ).toEqual([product.id, pendingProject.output.id].sort());
    expect(await pending({ entityPresence: "none" })).toEqual([]);
  });
});
