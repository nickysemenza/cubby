import { runEntityId } from "@cubby/schemas/identifiers";
import {
  CAPTURE_PRODUCT_KIND,
  productCaptureInput,
} from "@cubby/schemas/product-capture-research";
import { testUserId } from "@cubby/schemas/testing";
import {
  generateShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/values/shortcode";
import { eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import {
  loadRunReportedWork,
  publishImportReview,
} from "~/domains/run/server/repo/import-review-gaps";
import { importReviewGap as runFinding } from "~/domains/run/server/repo/import-review-read";
import { readRecordWorkQueue } from "~/domains/work/server/service/work-queue-read";
import { MCP_RESOURCE } from "~/lib/auth-constants";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { user } from "~/server/db/auth.schema";
import { browserAgentCommand } from "~/server/db/browser-companion-schema";
import { getDb } from "~/server/db/helpers/core";
import {
  oauthClient,
  oauthClientResource,
  oauthResource,
  run as runTable,
} from "~/server/db/schema";
import type { ShortcodeGeneratorPort } from "~/server/generic/shortcode/repo/shortcode-utils";
import { PURCHASE_AGENT_OAUTH_CLIENT_ID } from "~/server/lib/purchase-agent-delegation";
import { insertEntityFixtures } from "~/server/testing/repo.fixtures";
import { seedRunFinding } from "~/server/testing/run-finding.fixtures";

import { ensurePurchaseAgentOAuthClient } from "./agent-auth";
import { loadRunDetail } from "./run-detail";
import { workRunReviewOwners, workRunReviewRead } from "./work-owners";

describe("retained Capture research stops", () => {
  const ctx = withTestDb();

  it("reads only the owning member’s latest saved stop code", async () => {
    const db = getDb(ctx.db);
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Capture member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const otherParty = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic other party",
      kind: "guest",
    });
    const run = await insertWithShortcode(ctx.db, "run", {
      actorUserId: ctx.actor.userId,
      ledgerPartyId: member.id,
      actorName: "Synthetic Capture member",
      actorEmail: "",
      actorLedgerPartyShortcode: member.shortcode,
      actorLedgerPartyName: member.name,
      actorLedgerPartyKind: "person",
      purpose: "product_enrichment",
      trigger: "scheduled",
      coordinatorModel: "synthetic-model",
      status: "completed",
      endedAt: new Date(),
      input: productCaptureInput.parse({
        kind: CAPTURE_PRODUCT_KIND,
        productId: crypto.randomUUID(),
        revision: "1".repeat(64),
        publicRunId: null,
        targetGrantId: crypto.randomUUID(),
        accountId: crypto.randomUUID(),
        vendorId: crypto.randomUUID(),
        binding: {
          expenseId: crypto.randomUUID(),
          purchaseId: crypto.randomUUID(),
          observationId: crypto.randomUUID(),
          lineKey: "synthetic-line",
        },
        evidenceKey: "2".repeat(64),
        orderNumber: "SYNTHETIC-1",
        historyUrl: null,
        directUrl: "https://store.example/orders/1",
        visit: {
          id: crypto.randomUUID(),
          kind: "listing",
          url: "https://store.example/items/part",
        },
        visitedHistory: [],
        result: "unresolved",
      }),
    });
    const command = {
      runId: run.id,
      ledgerPartyId: member.id,
      userId: ctx.actor.userId,
      generation: "synthetic-capture",
      kind: "read",
      url: "https://store.example/items/part",
      expectedHost: "store.example",
      expiresAt: new Date(),
      completedAt: new Date(),
    } as const;
    await db.insert(browserAgentCommand).values({
      ...command,
      piTaskId: "historical-denial",
      createdAt: new Date("2026-12-10T00:00:00Z"),
      status: "failed",
      errorCode: "denied_domain",
      errorMessage: "Synthetic private browser detail",
    });
    const read = (party: typeof member.id, actor = ctx.actor) =>
      loadRunDetail(ctx.db, run.shortcode, undefined, undefined, actor, party);

    const detail = await read(member.id);
    expect(detail.captureStopCode).toBe("denied_domain");
    expect(JSON.stringify(detail)).not.toContain(
      "Synthetic private browser detail",
    );
    expect((await read(otherParty.id)).captureStopCode).toBeUndefined();
    expect(
      (
        await read(member.id, {
          ...ctx.actor,
          userId: testUserId("capture-other-viewer"),
        })
      ).captureStopCode,
    ).toBeUndefined();
    expect(
      (await read(member.id, { ...ctx.actor, agentId: "synthetic-agent" }))
        .captureStopCode,
    ).toBeUndefined();

    await db.insert(browserAgentCommand).values({
      ...command,
      piTaskId: "later-success",
      createdAt: new Date("2026-12-11T00:00:00Z"),
      status: "completed",
    });
    expect((await read(member.id)).captureStopCode).toBeUndefined();
  });
});

const collisionGenerator = (
  first: string,
  second: string,
): ShortcodeGeneratorPort => {
  const codes = [first, second];
  return {
    generate: (entity) => parseShortcodeFor(entity, codes.shift() ?? second),
  };
};

describe("ensureRun shortcode collisions", () => {
  const ctx = withTestDb();

  it("retries a used code for an unkeyed AI run", async () => {
    const existingId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
    });
    const [existing] = await getDb(ctx.db)
      .select({ shortcode: runTable.shortcode })
      .from(runTable)
      .where(eq(runTable.id, existingId));
    const next = "RUN-YYYY";
    const id = await ensureRun(
      ctx.db,
      ctx.actor,
      { purpose: "ai_suggest" },
      collisionGenerator(existing!.shortcode, next),
    );
    const [created] = await getDb(ctx.db)
      .select({ shortcode: runTable.shortcode })
      .from(runTable)
      .where(eq(runTable.id, id));
    expect(created?.shortcode).toBe(next);
  });

  it("retries a used code and reuses the same client-keyed run", async () => {
    const existingId = await ensureRun(ctx.db, ctx.actor, {
      purpose: "ai_suggest",
    });
    const [existing] = await getDb(ctx.db)
      .select({ shortcode: runTable.shortcode })
      .from(runTable)
      .where(eq(runTable.id, existingId));
    const key = "test:shared-suggestion-run";
    const next = "RUN-ZZZZ";
    const createdId = await ensureRun(
      ctx.db,
      ctx.actor,
      { purpose: "ai_suggest", clientKey: key },
      collisionGenerator(existing!.shortcode, next),
    );
    expect(
      await ensureRun(ctx.db, ctx.actor, {
        purpose: "ai_suggest",
        clientKey: key,
      }),
    ).toBe(createdId);
    const [created] = await getDb(ctx.db)
      .select({ shortcode: runTable.shortcode })
      .from(runTable)
      .where(eq(runTable.id, createdId));
    expect(created?.shortcode).toBe(next);
  });
});

describe("ephemeral AI runs", () => {
  const ctx = withTestDb("mcp");

  it("preserves an unfinished keyed Run when its asynchronous starter replays", async () => {
    const input = {
      purpose: "background" as const,
      trigger: "scheduled" as const,
      status: "running" as const,
      clientKey: "synthetic-unfinished-work",
    };
    const first = await ensureRun(ctx.db, ctx.actor, input);
    expect(await ensureRun(ctx.db, ctx.actor, input)).toBe(first);
    const [saved] = await getDb(ctx.db)
      .select()
      .from(runTable)
      .where(eq(runTable.id, first));
    expect(saved).toMatchObject({ status: "running", endedAt: null });
  });
  it("records an explicit causal parent without treating it as a retry predecessor", async () => {
    const parent = await ensureRun(ctx.db, ctx.actor, {
      purpose: "background",
    });
    const child = await ensureRun(ctx.db, ctx.actor, {
      purpose: "background",
      trigger: "discovery",
      status: "running",
      parentRunId: parent,
      cause: "source_discovered",
    });
    const [saved] = await getDb(ctx.db)
      .select()
      .from(runTable)
      .where(eq(runTable.id, child));
    expect(saved).toMatchObject({
      parentRunId: parent,
      predecessorRunId: null,
      cause: "source_discovered",
      attempt: 1,
    });
  });
});

describe("purchase agent OAuth client provisioning", () => {
  const ctx = withTestDb();

  it("transactionally preserves consent, PKCE, resource, and client linkage", async () => {
    await ensurePurchaseAgentOAuthClient(ctx.db);
    await ensurePurchaseAgentOAuthClient(ctx.db);

    const database = getDb(ctx.db);
    const [client] = await database
      .select({
        skipConsent: oauthClient.skipConsent,
        requirePKCE: oauthClient.requirePKCE,
      })
      .from(oauthClient)
      .where(eq(oauthClient.clientId, PURCHASE_AGENT_OAUTH_CLIENT_ID));
    const resources = await database
      .select({ identifier: oauthResource.identifier })
      .from(oauthResource)
      .where(eq(oauthResource.identifier, MCP_RESOURCE));
    const links = await database
      .select({ resourceId: oauthClientResource.resourceId })
      .from(oauthClientResource)
      .where(eq(oauthClientResource.clientId, PURCHASE_AGENT_OAUTH_CLIENT_ID));

    expect(client).toEqual({ skipConsent: false, requirePKCE: true });
    expect(resources).toEqual([{ identifier: MCP_RESOURCE }]);
    expect(links).toEqual([{ resourceId: MCP_RESOURCE }]);
  });
});

// Failure mode: each historical Run's review authority rereads that same Run
// through source-owner arrays, multiplying database work before queue paging.
describe("Run review authority query work", () => {
  const ctx = withTestDb();
  const run = runTable;

  // Failure modes: joining authority can duplicate candidates, admit a deleted
  // account, or turn an unresolved private owner into shared work.
  it("preserves review authority and retired source findings across retained Run states", async () => {
    const otherUserId = testUserId("synthetic-authority-other-user");
    await getDb(ctx.db).insert(user).values({
      id: otherUserId,
      name: "Synthetic other authority member",
      email: "synthetic-other-authority@example.test",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic authority member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const other = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic authority guest",
      kind: "guest",
    });
    const deletedMember = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic deleted authority member",
      kind: "member",
      userId: otherUserId,
      deletedAt: new Date(),
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic authority vendor",
    });
    const account = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: member.id,
    });
    const deletedAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: member.id,
      deletedAt: new Date(),
    });
    const otherAccount = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendor.id,
      ledgerPartyId: other.id,
    });
    const first = await insertWithShortcode(ctx.db, "run", {
      purpose: "account_sync",
      trigger: "manual",
      status: "paused_auth",
      ledgerPartyId: member.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic authority member",
      actorEmail: "synthetic-authority@example.test",
      actorLedgerPartyShortcode: member.shortcode,
      actorLedgerPartyName: member.name,
      actorLedgerPartyKind: member.kind,
    });
    const variants = [
      { vendorAccountId: account.id },
      { vendorAccountId: deletedAccount.id },
      { vendorAccountId: otherAccount.id },
      { actorUserId: otherUserId },
      { ledgerPartyId: other.id },
      { ledgerPartyId: deletedMember.id, actorUserId: otherUserId },
      { deletedAt: new Date() },
    ];
    const retained = await insertEntityFixtures(
      ctx.db,
      run,
      "run",
      variants.map((variant) => ({
        ...first,
        id: runEntityId.parse(crypto.randomUUID()),
        shortcode: generateShortcode("run"),
        ...variant,
      })),
    );
    const ids = [first.id, ...retained.map((row) => row.id)];
    const expected = [
      [member.id],
      [member.id],
      [null],
      [null],
      [null],
      [null],
      [null],
      [],
    ];
    for (const [index, id] of ids.entries()) {
      const result = await getDb(ctx.db).execute(
        sql`SELECT ${workRunReviewOwners(sql`${id}::uuid`)} AS owners`,
        "objects",
      );
      expect(result[0]?.owners).toEqual(expected[index]);
    }
    const missing = await getDb(ctx.db).execute(
      sql`SELECT ${workRunReviewOwners(sql`${crypto.randomUUID()}::uuid`)} AS owners`,
      "objects",
    );
    expect(missing[0]?.owners).toEqual([]);
    const read = workRunReviewRead();
    const joined = await getDb(ctx.db).execute(
      sql`SELECT "Run".id, ${read.owners} AS owners
      FROM ${read.table} WHERE "Run".id IN (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
      AND "Run"."deletedAt" IS NULL`,
      "objects",
    );
    expect(joined).toHaveLength(ids.length - 1);
    for (const [index, id] of ids.slice(0, -1).entries()) {
      expect(joined.find((row) => row.id === id)?.owners).toEqual(
        expected[index],
      );
    }
    const memberQueue = await readRecordWorkQueue(ctx.db, {
      id: first.shortcode,
      memberPartyId: member.id,
      memberOnly: true,
    });
    expect(
      memberQueue.items.filter((row) => row.family === "account"),
    ).toMatchObject([
      {
        id: first.shortcode,
        owners: [{ id: member.shortcode }],
      },
    ]);
    const unresolved = retained[1];
    if (!unresolved) throw new Error("Missing synthetic deleted-account Run");
    const fenced = await readRecordWorkQueue(ctx.db, {
      id: unresolved.shortcode,
      memberPartyId: member.id,
      memberOnly: true,
    });
    expect(fenced.items.filter((row) => row.family === "account")).toEqual([]);

    const sourceRun = retained[0]!;
    const finding = await publishImportReview(ctx.db, {
      runId: sourceRun.id,
      ledgerPartyId: member.id,
      entityKind: "run",
      entityId: sourceRun.id,
      kind: "other",
      summary: "Synthetic source evidence still needs review",
      evidenceFingerprint: "synthetic-retained-source-finding",
      proposedFix: null,
    });
    const before = await getDb(ctx.db)
      .select()
      .from(runFinding)
      .where(eq(runFinding.id, finding.id));
    const retiredAt = new Date();
    await getDb(ctx.db)
      .update(run)
      .set({ status: "needs_review", retiredAt })
      .where(sql`${run.id} IN (${first.id}::uuid, ${sourceRun.id}::uuid)`);
    const history = await readRecordWorkQueue(ctx.db, {
      id: first.shortcode,
      memberPartyId: member.id,
      memberOnly: true,
    });
    expect(history.items.filter((row) => row.family === "account")).toEqual([]);
    await getDb(ctx.db)
      .update(run)
      .set({ failureCode: "execution_limit" })
      .where(eq(run.id, first.id));
    const retiredFundingWait = await readRecordWorkQueue(ctx.db, {
      id: first.shortcode,
      memberPartyId: member.id,
      memberOnly: true,
    });
    expect(
      retiredFundingWait.items.filter((row) => row.family === "execution"),
    ).toEqual([]);
    const sourceReview = await readRecordWorkQueue(ctx.db, {
      id: sourceRun.shortcode,
      memberPartyId: member.id,
      memberOnly: true,
    });
    expect(
      sourceReview.items.filter((row) =>
        row.key.startsWith("import-evidence:"),
      ),
    ).toEqual([]);
    expect(await loadRunReportedWork(ctx.db, sourceRun.id)).toMatchObject([
      {
        id: finding.id,
        target: { entity: "run", id: sourceRun.shortcode },
        summary: "Synthetic source evidence still needs review",
      },
    ]);
    expect(
      await getDb(ctx.db)
        .select()
        .from(runFinding)
        .where(eq(runFinding.id, finding.id)),
    ).toEqual(before);
    expect(
      (await getDb(ctx.db).select().from(run).where(eq(run.id, first.id)))[0],
    ).toMatchObject({ status: "needs_review", retiredAt });
  });

  it("still reports a finished review whose kind and fix nothing writes now", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic history member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const source = await insertWithShortcode(ctx.db, "run", {
      purpose: "account_sync",
      trigger: "manual",
      status: "completed",
      ledgerPartyId: member.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic history member",
      actorEmail: "synthetic-history@example.test",
      actorLedgerPartyShortcode: member.shortcode,
      actorLedgerPartyName: member.name,
      actorLedgerPartyKind: member.kind,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic history vendor",
    });
    const order = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
    });
    await seedRunFinding(ctx.db, {
      runId: source.id,
      ledgerPartyId: member.id,
      entityKind: "purchase",
      entityId: order.id,
      kind: "arrived",
      summary: "Synthetic order delivered",
      evidenceFingerprint: "synthetic-history",
      proposedFix: { kind: "receive_purchase", purchaseId: order.id },
      status: "dismissed",
    });
    expect(await loadRunReportedWork(ctx.db, source.id)).toMatchObject([
      {
        kind: "arrived",
        summary: "Synthetic order delivered",
        status: "dismissed",
        target: { entity: "purchase", id: order.shortcode },
        proposedFix: null,
      },
    ]);
  });

  it("reads each retained Run at most once while resolving review authority", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic review member",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const first = await insertWithShortcode(ctx.db, "run", {
      purpose: "account_sync",
      trigger: "manual",
      status: "paused_auth",
      ledgerPartyId: member.id,
      actorUserId: ctx.actor.userId,
      actorName: "Synthetic review member",
      actorEmail: "synthetic-review@example.test",
      actorLedgerPartyShortcode: member.shortcode,
      actorLedgerPartyName: member.name,
      actorLedgerPartyKind: member.kind,
    });
    const additionalRuns = 128;
    await insertEntityFixtures(
      ctx.db,
      run,
      "run",
      Array.from({ length: additionalRuns }, () => ({
        ...first,
        id: runEntityId.parse(crypto.randomUUID()),
        shortcode: generateShortcode("run"),
      })),
    );
    const statement = sql`SELECT ${workRunReviewOwners(sql`candidate.id`)} AS owners
      FROM "Run" candidate WHERE candidate."ledgerPartyId" = ${member.id}`;
    const rows = await getDb(ctx.db).execute(statement, "objects");
    expect(rows).toHaveLength(additionalRuns + 1);
    for (const row of rows) expect(row.owners).toEqual([member.id]);
    const result = await getDb(ctx.db).execute(
      sql`EXPLAIN (ANALYZE, FORMAT JSON) ${statement}`,
      "objects",
    );
    const nodeSchema = z.object({
      "Relation Name": z.string().optional(),
      "Actual Loops": z.number().int().nonnegative().optional(),
      Plans: z.array(z.unknown()).optional(),
    });
    const plans = z
      .array(
        z.object({
          "QUERY PLAN": z.array(z.object({ Plan: z.unknown() })).min(1),
        }),
      )
      .min(1)
      .parse(result);
    let runNodes = 0;
    let runReads = 0;
    const visit = (value: unknown) => {
      const node = nodeSchema.parse(value);
      if (node["Relation Name"] === "Run") {
        runNodes++;
        runReads += z.number().int().nonnegative().parse(node["Actual Loops"]);
      }
      node.Plans?.forEach(visit);
    };
    plans.forEach((row) =>
      row["QUERY PLAN"].forEach(({ Plan }) => visit(Plan)),
    );
    // At least one outer Run scan, plus at most one indexed review lookup per candidate.
    expect(runNodes).toBeGreaterThanOrEqual(1);
    expect(runReads).toBeGreaterThanOrEqual(1);
    expect(runReads).toBeLessThanOrEqual(additionalRuns + 3);
  });
});
