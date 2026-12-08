import { nocTopologyInput } from "@cubby/schemas/observability";
import { fromPartial } from "@total-typescript/shoehorn";
import { withTestDb } from "tooling/test/test-setup";
import { afterEach, describe, expect, it, vi } from "vitest";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { readFundingWaits } from "~/server/ai/funding-wait";
import { setCfEnv } from "~/server/cf-env";
import {
  memberImportWorld,
  retainedMailFixture,
} from "~/server/domains/purchase-import/operations/order-import.fixtures";
import { readMailCoverage } from "~/server/domains/purchase-import/repo/gmail/mail-coverage";
import {
  listCoverageMailboxes,
  listGmailSyncTargets,
} from "~/server/domains/purchase-import/repo/gmail/targets";
import { upsertRecipe } from "~/server/domains/recipe/repo/crud";
import * as telemetry from "~/server/observability/execution-metrics";
import { DatabaseFreshnessFake } from "~/server/testing/database-freshness";
import {
  createIngredients,
  ingredientRef,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";

import { readNocTopology } from "./noc-topology";
import { readQualityOverview } from "./quality";
import { readSourcesOverview } from "./sources";

describe("observability overview", () => {
  const ctx = withTestDb();

  it("counts forwarded messages at source grain without scheduling Gmail and reports safe Shop counters", async () => {
    const { party } = await memberImportWorld(ctx.db, ctx.actor);
    await insertFieldsFixture(ctx.db, "email", {
      ledgerPartyId: party.id,
      provider: "inbound",
      mailboxId: "inbox@synthetic.example",
      messageId: "synthetic-forward",
      checksum: "a".repeat(64),
      classification: "related",
      status: "pending",
      receivedAt: new Date(),
    });
    expect(await listCoverageMailboxes(ctx.db)).toMatchObject([
      { inbound: true, mailboxId: "inbox@synthetic.example" },
    ]);
    expect(await listGmailSyncTargets(ctx.db)).toEqual([]);
    const coverage = await readMailCoverage(
      ctx.db,
      ctx.actor.userId,
      async () => [],
    );
    expect(coverage.mailboxes).toMatchObject([
      { label: "Synthetic import member · inbox@", canControl: false },
    ]);
    expect(coverage.discovery).toMatchObject([
      { scanned: 1, pending: 1, searchesTotal: 0 },
    ]);
    const data = await readSourcesOverview(ctx.db, async () => ({
      connected: true,
      retryAt: null,
      upstream429Count: 2,
      localDeferralCount: 3,
    }));
    expect(data.globalEmailFunnel).toMatchObject({
      known: 1,
      related: 1,
      pending: 1,
    });
    expect(data.coverageCalendar.at(-1)).toMatchObject({
      mailState: "observed_only",
      emailCount: 1,
      shopState: "unknown",
    });
    expect(data.shopTimeline).toMatchObject({
      connectedMembers: 1,
      totalUpstream429s: 2,
      totalLocalDeferrals: 3,
    });
  });

  it("keeps all 27 entity kinds visible before assessment and upserts one daily cohort", async () => {
    await memberImportWorld(ctx.db, ctx.actor);
    const [ingredient] = await createIngredients(
      ctx.db,
      ["Synthetic millet"],
      ctx.actor,
    );
    await upsertRecipe(
      makeRecipeInput({
        name: "Synthetic grain bowl",
        sections: [
          {
            ingredients: [
              ingredientRef(ingredient!.id, {
                amounts: [{ value: 1, unit: "cup" }],
              }),
            ],
            instructions: [{ instruction: "Stir." }],
          },
        ],
      }),
      ctx.db,
      ctx.actor,
    );
    const first = await readQualityOverview(ctx.db);
    expect(first.recipeWaterfall).toMatchObject({
      totalLines: 1,
      linkedIngredient: 1,
      linkedProduct: 0,
      hasUsablePrice: 0,
    });
    expect(first.entityScorecard).toHaveLength(27);
    expect(
      first.entityScorecard.find((r) => r.entityType === "ledgerParty")
        ?.unassessed,
    ).toBeGreaterThan(0);
    expect(first.typedEvidence).toHaveLength(5);
    expect(first.cohortTrend).toHaveLength(1);
    expect((await readQualityOverview(ctx.db)).cohortTrend).toEqual(
      first.cohortTrend,
    );
  });
});

describe("NOC topology", () => {
  const ctx = withTestDb();
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    setCfEnv(undefined);
  });

  it("builds the ordered graph, isolates window and vendor evidence, and serves each retained slice overnight", async () => {
    const { party, vendor } = await memberImportWorld(ctx.db, ctx.actor);
    const other = await insertFieldsFixture(ctx.db, "vendor", {
      name: "Synthetic second merchant",
    });
    const daytime = new Date("2026-12-04T20:00:00Z");
    for (const [i, seller, at] of [
      [1, vendor, daytime],
      [2, other, daytime],
      [3, vendor, new Date("2026-12-01T20:00:00Z")],
    ] as const) {
      await retainedMailFixture(ctx.db, {
        ledgerPartyId: party.id,
        vendorId: seller.id,
        receivedAt: at,
        messageId: "synthetic-noc-" + i,
        checksum: String(i).repeat(64),
      });
      await insertFieldsFixture(ctx.db, "purchase", {
        vendorId: seller.id,
        createdAt: at,
      });
    }
    vi.useFakeTimers({ toFake: ["Date"] });
    const owner = new DatabaseFreshnessFake();
    setCfEnv(fromPartial<Env>({ DB_FRESHNESS: owner.namespace }));
    const database = vi.fn(() => ctx.db);
    const shop = vi.fn(async () => ({
      connected: true,
      retryAt: null,
      upstream429Count: 2,
      localDeferralCount: 0,
    }));
    const calendar = vi.fn(async () => null);
    const metrics = vi
      .spyOn(telemetry, "readExecutionMetrics")
      .mockResolvedValue({
        passes: [],
        wakes: [],
        asks: [],
        laneContention: [],
        neonTimeline: [
          {
            hour: "2026-12-04T08:00:00.000Z",
            pacificHour: 0,
            wakeCount: 2,
            maxAcquireMs: 850,
            quietRoutineWakes: 1,
            quietNoProgressClaims: 0,
          },
          {
            hour: "2026-12-04T09:00:00.000Z",
            pacificHour: 1,
            wakeCount: 4,
            maxAcquireMs: 300,
            quietRoutineWakes: 0,
            quietNoProgressClaims: 3,
          },
        ],
      });
    const read = (input: Parameters<typeof readNocTopology>[0]) =>
      readNocTopology(input, database, shop, calendar, readFundingWaits);
    expect(nocTopologyInput.parse({})).toEqual({ window: "7d" });
    vi.setSystemTime(new Date("2026-12-04T08:00:00Z"));
    expect(await read({ forceRefresh: true })).toMatchObject({
      meta: { window: "7d", vendorId: null, nightMode: true },
      data: null,
    });
    expect(database).not.toHaveBeenCalled();
    vi.setSystemTime(daytime);
    const whole = await read({});
    expect(whole.data?.stages.map((s) => s.id)).toEqual([
      "sources",
      "runtime",
      "pipelines",
      "entities",
      "projections",
    ]);
    expect(whole.data?.nodes).toHaveLength(19);
    const nodes = new Map(whole.data?.nodes.map((n) => [n.id, n]));
    expect(
      nodes
        .get("cron")
        ?.scheduledJobs?.jobs.find((j) => j.key === "mailbox-discovery"),
    ).toBeDefined();
    expect(nodes.get("purchases")?.primaryMetric).toBe("3");
    expect(nodes.get("gmail")?.deltaLabel).toBe("received · last 7d");
    expect(whole.data?.neonTimeline).toHaveLength(24);
    expect(
      whole.data?.neonTimeline.find((hour) => hour.hourPacific === 0),
    ).toEqual({
      hourPacific: 0,
      wakes: 2,
      maxAcquireMs: 850,
      quietHour: true,
      quietNoProgressClaims: 0,
      unexpectedQuietWake: true,
    });
    expect(
      whole.data?.neonTimeline.find((hour) => hour.hourPacific === 1),
    ).toEqual({
      hourPacific: 1,
      wakes: 4,
      maxAcquireMs: 300,
      quietHour: true,
      quietNoProgressClaims: 3,
      unexpectedQuietWake: true,
    });
    for (const edge of whole.data!.edges) {
      const stages = whole.data!.stages.map((s) => s.id);
      expect(stages.indexOf(nodes.get(edge.target)!.stageId)).toBeGreaterThan(
        stages.indexOf(nodes.get(edge.source)!.stageId),
      );
    }
    const selected = await read({ window: "24h", vendorId: vendor.shortcode });
    expect(
      selected.data?.nodes.find((n) => n.id === "purchases")?.primaryMetric,
    ).toBe("1");
    expect(
      selected.data?.nodes.find((n) => n.id === "household")?.tags,
    ).toEqual([vendor.name]);
    expect(
      selected.data?.edges.find((e) => e.id === "gmail-mailImport"),
    ).toMatchObject({
      volume: 1,
      funnel: { kept: 1, disregarded: 0, failed: 0 },
    });
    expect(
      whole.data?.edges.find((e) => e.id === "gmail-mailImport")?.volume,
    ).toBe(3);
    expect(selected.data?.availableVendors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          shortcode: vendor.shortcode,
          emailCount: 1,
          purchaseCount: 1,
        }),
        expect.objectContaining({
          shortcode: other.shortcode,
          emailCount: 1,
          purchaseCount: 1,
        }),
      ]),
    );
    expect(await owner.readObservabilitySnapshot("noc:7d")).toBeDefined();
    expect(
      await owner.readObservabilitySnapshot("noc:24h:" + vendor.shortcode),
    ).toBeDefined();
    await owner.markObservabilitySnapshotDirty();
    vi.setSystemTime(new Date("2026-12-05T08:00:00Z"));
    expect(
      await read({
        window: "24h",
        vendorId: vendor.shortcode,
        forceRefresh: true,
      }),
    ).toMatchObject({
      meta: {
        nightMode: true,
        fromCache: true,
        computedAt: daytime.toISOString(),
        vendorId: vendor.shortcode,
      },
      data: { neonState: "sleeping", edges: selected.data!.edges },
    });
    expect(
      (await read({ window: "30d", vendorId: other.shortcode })).data,
    ).toBeNull();
    expect(database).toHaveBeenCalledTimes(2);
    expect(shop).toHaveBeenCalledTimes(2);
    expect(calendar).toHaveBeenCalledTimes(2);
    expect(metrics).toHaveBeenCalledTimes(2);
  });
});
