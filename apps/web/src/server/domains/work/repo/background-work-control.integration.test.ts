import { actorInRun, buildActorContext } from "@cubby/schemas/context";
import { testUserId } from "@cubby/schemas/testing";
import { and, eq, sql } from "drizzle-orm";
import { withTestDb } from "tooling/test-setup";
import { expect, it } from "vitest";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { kernelPass, scopeDirty } from "~/server/db/kernel-schema";
import { run, user } from "~/server/db/schema";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { RUN_EXECUTE_PASS } from "~/server/domains/run/repo/run-execution";
import { PASS_MEMBER_KEY } from "~/server/kernel/pass-timing";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { runBackgroundWorkNow } from "./background-work-control";
import { readBackgroundWork } from "./background-work-read";

const ctx = withTestDb();

it("promotes one member-owned Run only while its routine page is ready", async () => {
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
  await db.insert(kernelPass).values({
    name: RUN_EXECUTE_PASS,
    key: runId,
    runId,
    cursor: { purpose: "maintenance" },
  });
  const item = (await readBackgroundWork(ctx.db, ctx.actor, {})).items.find(
    (row) => row.kind === "pass" && row.run,
  );
  expect(item?.canRunNow).toBe(true);
  if (!item) throw new Error("Missing synthetic Pass");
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
  const target = eq(kernelPass.key, runId);
  await db.update(kernelPass).set({ waitCause: "in_flight" }).where(target);
  expect(await promote()).toEqual({ started: false });
  await db
    .update(kernelPass)
    .set({
      waitCause: null,
      claimToken: crypto.randomUUID(),
      claimDeadline: new Date(Date.now() + 60_000),
    })
    .where(target);
  expect(await promote()).toEqual({ started: false });
  await db
    .update(kernelPass)
    .set({ claimToken: null, claimDeadline: null })
    .where(target);
  expect(await promote()).toEqual({ started: true });
  expect(await promote()).toEqual({ started: false });
  const [stored] = await db.select().from(kernelPass).where(target);
  expect(stored?.cursor).toEqual({
    purpose: "maintenance",
    [PASS_MEMBER_KEY]: expect.any(String),
  });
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
