import { runEntityId } from "@cubby/schemas/identifiers";
import { and, eq } from "drizzle-orm";
import {
  type ScriptedScenario,
  scenarioControls,
} from "tooling/e2e/purchase-agent-workerd-harness";
import type { TestDbContext } from "tooling/test/test-setup";
import type { WorkerdRuntimeOptions } from "tooling/workerd/workerd-runtime";
import type { TestHarness } from "wrangler";

import { setMailImport } from "~/domains/purchase-import/server/repo/mail-import-settings";
import { importReviewGap as runFinding } from "~/domains/run/server/repo/import-review-read";
import { sleep } from "~/lib/retry";
import { account } from "~/server/db/auth.schema";
import { getDb } from "~/server/db/helpers/core";
import {
  aiUsage,
  oauthRefreshToken,
  photoGroupProposal,
  run as runTable,
  runOperation,
  session,
} from "~/server/db/schema";

type Db = TestDbContext["db"];

const loadAgentAuth = () => import("~/domains/run/server/repo/agent-auth");
const eagerAgentAuth =
  process.env.TEST_WORKER_INDEX !== undefined ||
  process.argv.some(
    (arg) => arg === "--only-changed" || arg.startsWith("--only-changed="),
  )
    ? await loadAgentAuth()
    : undefined;

/** Poll a database predicate; a scenario never sleeps a fixed interval. */
export async function waitFor(
  predicate: () => Promise<boolean>,
  message: string,
  timeoutMs = 15_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(25);
  }
  throw new Error(message);
}

/** A connected synthetic mailbox with automatic Mail import on. */
export async function enableSyntheticMailImport(
  context: Pick<TestDbContext, "db" | "actor">,
  mailboxId: string,
) {
  const database = getDb(context.db);
  const [connected] = await database
    .select({ id: account.id })
    .from(account)
    .where(
      and(
        eq(account.userId, context.actor.userId),
        eq(account.providerId, "google"),
        eq(account.accountId, mailboxId),
      ),
    );
  if (!connected)
    await database.insert(account).values({
      id: crypto.randomUUID(),
      accountId: mailboxId,
      providerId: "google",
      userId: context.actor.userId,
      updatedAt: new Date(),
    });
  await setMailImport(context.db, { mailboxId, enabled: true });
}

/** The member's active Purchase Agent grant, which MCP delegation requires. */
export async function authorizePurchaseAgent(db: Db, userId: string) {
  const { ensurePurchaseAgentOAuthClient, PURCHASE_AGENT_OAUTH_CLIENT_ID } =
    eagerAgentAuth ?? (await loadAgentAuth());
  await ensurePurchaseAgentOAuthClient(db);
  const now = new Date();
  const sessionId = `purchase-agent-workerd-${crypto.randomUUID()}`;
  await getDb(db)
    .insert(session)
    .values({
      id: sessionId,
      token: `${sessionId}-token`,
      userId,
      expiresAt: new Date(now.getTime() + 60 * 60_000),
      createdAt: now,
      updatedAt: now,
    });
  await getDb(db)
    .insert(oauthRefreshToken)
    .values({
      id: `${sessionId}-grant`,
      token: `${sessionId}-refresh`,
      clientId: PURCHASE_AGENT_OAUTH_CLIENT_ID,
      sessionId,
      userId,
      expiresAt: new Date(now.getTime() + 60 * 60_000),
      createdAt: now,
      authTime: now,
      scopes: ["openid", "profile", "email", "offline_access"],
    });
}

export async function workerdDiagnostic(
  db: Db,
  runId: string,
  harness: TestHarness | undefined,
) {
  const id = runEntityId.parse(runId);
  const [run, operations, findings, progress, proposals, usage] =
    await Promise.all([
      getDb(db)
        .select({
          status: runTable.status,
          failureCode: runTable.failureCode,
          dispatchError: runTable.dispatchError,
          coordinatorStartedAt: runTable.coordinatorStartedAt,
        })
        .from(runTable)
        .where(eq(runTable.id, id)),
      getDb(db)
        .select({
          operationId: runOperation.operationId,
          kind: runOperation.kind,
          state: runOperation.state,
          result: runOperation.result,
          error: runOperation.error,
        })
        .from(runOperation)
        .where(eq(runOperation.runId, id)),
      // Findings retain the review reason beside the Run-owned display history.
      getDb(db)
        .select({
          kind: runFinding.kind,
          summary: runFinding.summary,
        })
        .from(runFinding)
        .where(eq(runFinding.runId, id)),
      getDb(db)
        .select({ history: runTable.progressHistory })
        .from(runTable)
        .where(eq(runTable.id, id))
        .then((rows) => rows[0]?.history ?? []),
      getDb(db)
        .select({ state: photoGroupProposal.state })
        .from(photoGroupProposal)
        .where(eq(photoGroupProposal.runId, id)),
      getDb(db)
        .select({ id: aiUsage.id })
        .from(aiUsage)
        .where(eq(aiUsage.runId, id)),
    ]);
  return JSON.stringify({
    run,
    operations,
    findings,
    progress,
    proposals,
    usage,
    logs: harness?.getLogs().slice(-60),
  });
}

/**
 * Start the built Worker with deterministic purchase-agent peers and load one
 * scenario: the scripted model's steps and the gateway's extraction, audit
 * and decision outputs. `gmail-research` adds the local Google provider and
 * real background consumers. Pass `objectStorage: undefined` when a scenario
 * never reads or writes objects. Call `close()` in `afterEach`.
 */
export async function startScenarioHarness(
  databaseUrl: string,
  scenario: ScriptedScenario,
  profile: "purchase-agent" | "gmail-research" = "purchase-agent",
  options: Pick<
    WorkerdRuntimeOptions,
    "coordinatorModels" | "objectStorage" | "readCode" | "onPhase"
  > = {},
) {
  const { openWorkerdRuntime } =
    await import("tooling/workerd/workerd-runtime");
  const { runtime, prepared: controls } = await openWorkerdRuntime(
    {
      profile,
      database: { borrowed: databaseUrl },
      objectStorage: {},
      ...options,
    },
    async ({ harness }) => {
      const controls = scenarioControls(harness);
      await controls.configure(scenario);
      return controls;
    },
  );
  return {
    harness: runtime.harness,
    origin: runtime.origin,
    googleProvider: runtime.googleProvider,
    ...controls,
    close: runtime.close,
  };
}
