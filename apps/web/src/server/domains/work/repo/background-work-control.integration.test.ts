import { actorInRun, buildActorContext } from "@cubby/schemas/context";
import { testUserId } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { afterEach, expect, it, vi } from "vitest";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { setCfEnv } from "~/server/cf-env";
import { getDb } from "~/server/db/helpers/core";
import { scopeDirty } from "~/server/db/kernel-schema";
import { run, user } from "~/server/db/schema";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { HouseholdMachineryFake } from "~/server/testing/household-machinery";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { runBackgroundWorkNow } from "./background-work-control";
import { readBackgroundWork } from "./background-work-read";

const ctx = withTestDb();
afterEach(() => setCfEnv(undefined));

it("promotes one member-owned Run only while its routine page is ready", async () => {
  const machinery = new HouseholdMachineryFake();
  const promoteRun = vi.fn(async () => ({ status: "running" }));
  const runStub = fromPartial({ promote: promoteRun });
  setCfEnv(
    fromPartial<Env>({
      HOUSEHOLD_MACHINERY: machinery.namespace,
      RUN: {
        idFromName: (name: string) =>
          name as unknown as ReturnType<Env["RUN"]["idFromName"]>,
        get: () => runStub,
        getByName: () => runStub,
      },
    }),
  );
  await insertFieldsFixture(ctx.db, "ledgerParty", {
    kind: "member",
    name: "Synthetic controller",
    userId: ctx.actor.userId,
  });
  const runId = await ensureRun(ctx.db, ctx.actor, {
    purpose: "maintenance",
    trigger: "scheduled",
    execution: false,
  });
  const db = getDb(ctx.db);
  const [owner] = await db
    .select({ shortcode: run.shortcode })
    .from(run)
    .where(eq(run.id, runId));
  const nowIso = new Date().toISOString();
  await machinery.upsertRun({
    runId,
    shortcode: owner!.shortcode,
    purpose: "maintenance",
    status: "waiting",
    waitingCause: "quiet_hours",
    waitingGateKey: null,
    waitingDetail: null,
    retryAt: new Date(Date.now() + 3_600_000).toISOString(),
    yieldedToDaylight: true,
    updatedAt: nowIso,
    finishedAt: null,
  });
  const item = (await readBackgroundWork(ctx.db, ctx.actor, {})).items.find(
    (row) => row.kind === "run" && row.run,
  );
  expect(item?.canRunNow).toBe(true);
  if (!item) throw new Error("Missing synthetic Run work item");
  const other = buildActorContext(testUserId("synthetic-run-controller"));
  await db.insert(user).values({
    id: other.userId,
    name: "Synthetic other controller",
    email: "other-controller@example.test",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await insertFieldsFixture(ctx.db, "ledgerParty", {
    kind: "member",
    name: "Synthetic other controller",
    userId: other.userId,
  });
  expect(await runBackgroundWorkNow(ctx.db, other, item.id)).toEqual({
    started: false,
  });
  const promote = () => runBackgroundWorkNow(ctx.db, ctx.actor, item.id);
  expect(
    await runBackgroundWorkNow(ctx.db, actorInRun(ctx.actor, runId), item.id),
  ).toEqual({ started: false });
  await db
    .update(run)
    .set({ status: "paused_auth", failureCode: "execution_limit" })
    .where(eq(run.id, runId));
  expect(await promote()).toEqual({ started: false });
  await db
    .update(run)
    .set({ status: "running", failureCode: null })
    .where(eq(run.id, runId));
  await machinery.upsertRun({
    runId,
    shortcode: owner!.shortcode,
    purpose: "maintenance",
    status: "waiting",
    waitingCause: "in_flight",
    waitingGateKey: null,
    waitingDetail: null,
    retryAt: null,
    yieldedToDaylight: false,
    updatedAt: nowIso,
    finishedAt: null,
  });
  expect(await promote()).toEqual({ started: false });
  await machinery.upsertRun({
    runId,
    shortcode: owner!.shortcode,
    purpose: "maintenance",
    status: "running",
    waitingCause: null,
    waitingGateKey: null,
    waitingDetail: null,
    retryAt: null,
    yieldedToDaylight: false,
    updatedAt: nowIso,
    finishedAt: null,
  });
  expect(await promote()).toEqual({ started: false });
  await machinery.upsertRun({
    runId,
    shortcode: owner!.shortcode,
    purpose: "maintenance",
    status: "waiting",
    waitingCause: "quiet_hours",
    waitingGateKey: null,
    waitingDetail: null,
    retryAt: new Date(Date.now() + 3_600_000).toISOString(),
    yieldedToDaylight: true,
    updatedAt: nowIso,
    finishedAt: null,
  });
  expect(await promote()).toEqual({ started: true });
  expect(promoteRun).toHaveBeenCalledTimes(1);
});

it("promotes the chosen record scope and preserves its sibling and attempt history", async () => {
  await insertFieldsFixture(ctx.db, "ledgerParty", {
    kind: "member",
    name: "Synthetic controller",
    userId: ctx.actor.userId,
  });
  const db = getDb(ctx.db);
  const products = [];
  for (const name of ["Selected synthetic item", "Unselected synthetic item"]) {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name }),
      ctx.actor,
    );
    const key = `product:${product.entityId}`;
    await db
      .insert(scopeDirty)
      .values({
        scopeKind: "fields",
        scopeKey: key,
        lane: "catalog",
        reason: "synthetic test",
        attempts: 1,
        admittedAt: null,
      })
      .onConflictDoUpdate({
        target: [scopeDirty.scopeKind, scopeDirty.scopeKey],
        set: { admittedAt: null, attempts: 1 },
      });
    products.push({ code: product.id, key });
  }
  const [chosen, sibling] = products;
  if (!chosen || !sibling) throw new Error("Missing synthetic products");
  const work = await readBackgroundWork(ctx.db, ctx.actor, { limit: 100 });
  const item = work.items.find(
    (row) => row.canRunNow && row.record?.id === chosen.code,
  );
  if (!item) throw new Error("Missing synthetic actionable scope");
  expect(await runBackgroundWorkNow(ctx.db, ctx.actor, item.id)).toEqual({
    started: true,
  });
  const row = (key: string) =>
    db
      .select({
        routine: sql<boolean>`${scopeDirty.admittedAt} IS NULL`,
        attempts: scopeDirty.attempts,
      })
      .from(scopeDirty)
      .where(
        and(eq(scopeDirty.scopeKind, "fields"), eq(scopeDirty.scopeKey, key)),
      );
  expect(await row(chosen.key)).toEqual([{ routine: false, attempts: 1 }]);
  expect(await row(sibling.key)).toEqual([{ routine: true, attempts: 1 }]);
});

it("leaves an Ask its provider rejected for its content out of Background Work", async () => {
  await insertFieldsFixture(ctx.db, "ledgerParty", {
    kind: "member",
    name: "Synthetic rejected-Ask owner",
    userId: ctx.actor.userId,
  });
  const runId = await ensureRun(ctx.db, ctx.actor, {
    purpose: "maintenance",
    trigger: "scheduled",
    execution: false,
  });
  // The stored shape of a settled rejection, with synthetic provider text.
  const rejected = JSON.stringify({
    causes: [
      {
        name: "ProviderRejectedError",
        message:
          'The provider rejected the request (HTTP 400): {"type":"error","error":{"type":"invalid_request_error","message":"Synthetic attachment is password protected."}}',
        status: 400,
      },
    ],
  });
  const failed = JSON.stringify({
    causes: [{ name: "Error", message: "Synthetic provider outage" }],
  });
  for (const [inputHash, lastError] of [
    ["synthetic-rejected-ask", rejected],
    ["synthetic-failed-ask", failed],
  ] as const)
    await getDb(ctx.db).execute(sql`
      WITH ask AS (
        INSERT INTO "Ask" ("inputHash", feature, producer, "promptVersion", input, attempts, "maxAttempts", "lastError")
        VALUES (${inputHash}, ${"mailbox-relevance"}, ${"model"}, '1', '{}'::jsonb, 3, 3, ${lastError})
        RETURNING id
      )
      INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey", "runId")
      SELECT id, ${"run"}, ${runId}, ${runId}::uuid FROM ask`);
  const asks = (
    await readBackgroundWork(ctx.db, ctx.actor, { limit: 100 })
  ).items.filter((row) => row.kind === "ask");
  expect(asks.map((row) => row.reason)).toEqual(["Attempt limit reached"]);
});
