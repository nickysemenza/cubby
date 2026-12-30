import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Queue } from "@cloudflare/workers-types";
import { runEntityId, parseEntityId } from "@cubby/schemas/identifiers";
import { FAST_MODEL, QUALITY_MODEL } from "@cubby/schemas/values/ai/models";
import { and, eq, inArray } from "drizzle-orm";
import {
  type EvalCandidate,
  evalCandidates,
  evalCostUsd,
  evalUsageReport,
  evalWebRoot,
  liveEvalModelWorker,
  meanEvalCostUsd,
} from "tooling/ai/eval-support";
import { withTestDb } from "tooling/test/test-setup";
import { withWorkerdRuntime } from "tooling/workerd/workerd-runtime";
import { describe, expect, it } from "vite-plus/test";

import {
  startPhotoInventoryCoordinator,
  startPhotoInventoryRun,
} from "~/domains/photo-import/server/repo/run/photo-run";
import { ensurePurchaseAgentOAuthClient } from "~/domains/run/server/repo/agent-auth";
import { resolveProductBrandName } from "~/domains/vendor/server/repo/product-brand";
import { formatCurrency } from "~/lib/number-format";
import { sleep } from "~/lib/retry";
import { getDb } from "~/server/db/helpers/core";
import {
  aiAnalysis,
  run as runTable,
  photoRunImage,
  oauthRefreshToken,
  photoGroupProposal,
  session,
} from "~/server/db/schema";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { PURCHASE_AGENT_OAUTH_CLIENT_ID } from "~/server/lib/purchase-agent-delegation";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  createImageFixture,
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  type EvalCase,
  agentModelEvalCases,
} from "../service/agent-model-eval.fixtures";
import { scoreProposals } from "../service/agent-model-eval.score";

/**
 * Live photo-coordinator model comparison. Opt-in and billed: it runs the real
 * import-run agent in workerd against an isolated database, with its model calls
 * forwarded to Cubby's AI Gateway as each candidate. Run with
 * `pnpm --dir apps/web eval:agent-models`.
 */
const candidates = evalCandidates(
  `${FAST_MODEL}:medium,${FAST_MODEL}:high,${QUALITY_MODEL}:medium,${QUALITY_MODEL}:high`,
);
const caseFilter = process.env.AGENT_EVAL_CASES?.split(",");
const cases = agentModelEvalCases.filter(
  (evalCase) => !caseFilter || caseFilter.includes(evalCase.name),
);
if (!cases.length) throw new Error("No photo cases matched AGENT_EVAL_CASES");
const repeats = Number(process.env.AGENT_EVAL_REPEATS ?? "1");
if (!Number.isSafeInteger(repeats) || repeats < 1)
  throw new Error("AGENT_EVAL_REPEATS must be a positive integer");
const RUN_TIMEOUT_MS = 8 * 60_000;

async function poll(done: () => Promise<boolean>) {
  const deadline = Date.now() + RUN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await done()) return true;
    await sleep(1_000);
  }
  return false;
}

describe("photo coordinator model eval", () => {
  const ctx = withTestDb();

  it(
    "compares candidate models on synthetic photo runs",
    async () => {
      await insertWithShortcode(ctx.db, "ledgerParty", {
        name: "Synthetic eval member",
        kind: "member",
        userId: ctx.actor.userId,
      });
      await ensurePurchaseAgentOAuthClient(ctx.db);
      const now = new Date();
      const sessionId = `agent-eval-${crypto.randomUUID()}`;
      await getDb(ctx.db)
        .insert(session)
        .values({
          id: sessionId,
          token: `${sessionId}-token`,
          userId: ctx.actor.userId,
          expiresAt: new Date(now.getTime() + 6 * 60 * 60_000),
          createdAt: now,
          updatedAt: now,
        });
      await getDb(ctx.db)
        .insert(oauthRefreshToken)
        .values({
          id: `${sessionId}-grant`,
          token: `${sessionId}-refresh`,
          clientId: PURCHASE_AGENT_OAUTH_CLIENT_ID,
          sessionId,
          userId: ctx.actor.userId,
          expiresAt: new Date(now.getTime() + 6 * 60 * 60_000),
          createdAt: now,
          authTime: now,
          scopes: ["openid", "profile", "email", "offline_access"],
        });

      // Closes workerd and the database environment even
      // when a case or the report fails, before Vitest releases the database.
      await withWorkerdRuntime(
        {
          profile: "purchase-agent",
          database: { borrowed: ctx.databaseUrl },
          models: { agent: liveEvalModelWorker() },
        },
        async ({ harness }) => {
          const model = harness.getWorker("cubby-test-model");

          // Catalog Products are created once and shared by every candidate:
          // proposals are never approved, so no run changes them.
          const catalog = new Map<string, string>();
          const runCase = async (evalCase: EvalCase, choice: EvalCandidate) => {
            const products = new Map<string, string>();
            for (const entry of evalCase.catalog) {
              let productId = catalog.get(entry.key);
              if (!productId) {
                productId = (
                  await createProductFixture(
                    ctx.db,
                    makeProductInput({
                      name: entry.name,
                      brandId: await resolveProductBrandName(
                        ctx.db,
                        entry.brandName,
                      ),
                    }),
                    ctx.actor,
                  )
                ).entityId;
                catalog.set(entry.key, productId);
              }
              products.set(productId, entry.key);
            }
            const run = await startPhotoInventoryRun(ctx.db, {
              actorUserId: ctx.actor.userId,
            });
            const runId = runEntityId.parse(run.id);
            const photoKeys = new Map<string, string>();
            for (const [position, photo] of evalCase.photos.entries()) {
              const fixture = await createImageFixture(
                ctx.db,
                `eval-${evalCase.name}-${photo.key}-${crypto.randomUUID()}`,
              );
              photoKeys.set(fixture.id, photo.key);
              await getDb(ctx.db)
                .insert(aiAnalysis)
                .values({
                  entityKind: "image",
                  entityId: fixture.id,
                  feature: "image-description",
                  model: "synthetic",
                  promptVersion: "eval",
                  inputFingerprint: `eval-${photo.key}`,
                  result: {
                    description: photo.labelText
                      ? `${photo.description} Readable text: "${photo.labelText}".`
                      : photo.description,
                    cutoutEligibility: "eligible",
                    claims: photo.labelText
                      ? [{ text: photo.labelText, evidenceKind: "label" }]
                      : [],
                  },
                });
              await getDb(ctx.db)
                .insert(photoRunImage)
                .values({
                  runId,
                  imageId: parseEntityId("image", fixture.id),
                  position,
                  state: "pending",
                  targetFingerprint: `eval-${crypto.randomUUID()}`,
                });
            }
            const configured = await model.fetch(
              "https://model.test/configure",
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(choice),
              },
            );
            if (!configured.ok)
              throw new Error(
                `Model configuration failed with HTTP ${configured.status}: ${await configured.text()}`,
              );
            const startedAt = Date.now();
            const queue = captureBackgroundQueue();
            try {
              await startPhotoInventoryCoordinator(ctx.db, {
                publicId: run.publicId,
                actorUserId: ctx.actor.userId,
              });
              const step = queue.runStep(runId);
              const env = await harness
                .getWorker<{ BACKGROUND_QUEUE: Queue<typeof step> }>()
                .getEnv();
              await env.BACKGROUND_QUEUE.send(step);
            } finally {
              queue.restore();
            }
            const settled = await poll(async () => {
              const [row] = await getDb(ctx.db)
                .select({
                  status: runTable.status,
                  live: runTable.liveProgress,
                })
                .from(runTable)
                .where(eq(runTable.id, runId));
              return Boolean(
                row &&
                (row.status !== "running" ||
                  row.live?.phase === "awaiting_approval"),
              );
            });
            const wallMs = Date.now() - startedAt;
            const usage = evalUsageReport.parse(
              await (await model.fetch("https://model.test/usage")).json(),
            );
            const [final] = await getDb(ctx.db)
              .select({ status: runTable.status })
              .from(runTable)
              .where(eq(runTable.id, runId));
            const proposals = await getDb(ctx.db)
              .select({
                images: photoGroupProposal.images,
                productKind: photoGroupProposal.productKind,
                productId: photoGroupProposal.productId,
              })
              .from(photoGroupProposal)
              .where(
                and(
                  eq(photoGroupProposal.runId, runId),
                  inArray(photoGroupProposal.state, ["proposed"]),
                ),
              );
            const score = scoreProposals(
              evalCase.expected,
              evalCase.photos.map((photo) => photo.key),
              proposals.map((proposal) => ({
                photos: proposal.images.map(
                  (entry) => photoKeys.get(entry.imageId) ?? entry.imageId,
                ),
                product:
                  proposal.productKind === "existing" && proposal.productId
                    ? (products.get(proposal.productId) ?? proposal.productId)
                    : null,
              })),
            );
            // An ambiguous case may be handed to a human instead of proposed.
            const reviewed =
              evalCase.allowReview === true && final?.status === "needs_review";
            const reachedApproval =
              settled && (final?.status === "running" || reviewed);
            return {
              case: evalCase.name,
              model: choice.model,
              effort: choice.effort,
              settled,
              status: final?.status ?? "missing",
              reachedApproval,
              wallMs,
              usage,
              costUsd: await evalCostUsd(choice.model, usage),
              ...score,
              exact: reachedApproval && (reviewed || score.exact),
              pairF1: reviewed ? 1 : score.pairF1,
              matchAccuracy: reviewed ? 1 : score.matchAccuracy,
            };
          };

          const outDir = path.join(
            evalWebRoot,
            "artifacts/agent-model-eval",
            new Date().toISOString().replace(/[:.]/gu, "-"),
          );
          mkdirSync(outDir, { recursive: true });
          const results: Awaited<ReturnType<typeof runCase>>[] = [];
          for (const choice of candidates)
            for (const evalCase of cases)
              for (let attempt = 0; attempt < repeats; attempt += 1) {
                const result = await runCase(evalCase, choice);
                results.push(result);
                // Written per run so a later failure keeps finished results.
                const failure = !result.settled
                  ? "case did not settle before the deadline"
                  : result.usage.requests === 0
                    ? "case made no model requests"
                    : null;
                appendFileSync(
                  path.join(outDir, "results.jsonl"),
                  `${JSON.stringify({ ...result, harnessFailure: failure })}\n`,
                );
                if (failure)
                  throw new Error(
                    `Model eval stopped for ${result.case}: ${failure}. Partial results: ${outDir}`,
                  );
              }

          expect(results).toHaveLength(
            candidates.length * cases.length * repeats,
          );
          const summary = candidates.map((choice) => {
            const mine = results.filter(
              (result) =>
                result.model === choice.model &&
                result.effort === choice.effort,
            );
            const mean = (values: number[]) =>
              values.reduce((sum, value) => sum + value, 0) / values.length;
            return {
              candidate: `${choice.model}:${choice.effort}`,
              runs: mine.length,
              exact: mine.filter((result) => result.exact).length,
              meanPairF1: mean(mine.map((result) => result.pairF1)),
              meanMatchAccuracy: mean(
                mine.map((result) => result.matchAccuracy),
              ),
              reachedApproval: mine.filter((result) => result.reachedApproval)
                .length,
              meanWallSeconds: mean(mine.map((result) => result.wallMs)) / 1000,
              meanOutputTokens: mean(
                mine.map((result) => result.usage.outputTokens),
              ),
              meanInputTokens: mean(
                mine.map((result) => result.usage.inputTokens),
              ),
              meanCostUsd: meanEvalCostUsd(
                mine.map((result) => result.costUsd),
              ),
            };
          });
          writeFileSync(
            path.join(outDir, "report.json"),
            `${JSON.stringify({ summary, results }, null, 2)}\n`,
          );
          const table = [
            "| Candidate | Exact | Pair F1 | Match acc. | Reached approval | Wall s | In tok | Out tok | Cost/run |",
            "|---|---|---|---|---|---|---|---|---|",
            ...summary.map(
              (row) =>
                `| ${row.candidate} | ${row.exact}/${row.runs} | ${row.meanPairF1.toFixed(2)} | ${row.meanMatchAccuracy.toFixed(2)} | ${row.reachedApproval}/${row.runs} | ${row.meanWallSeconds.toFixed(0)} | ${Math.round(row.meanInputTokens)} | ${Math.round(row.meanOutputTokens)} | ${row.meanCostUsd === null ? "unknown" : formatCurrency(row.meanCostUsd, 3)} |`,
            ),
          ].join("\n");
          writeFileSync(path.join(outDir, "report.md"), `${table}\n`);
          console.log(`[agent-eval] report: ${outDir}\n${table}`);
        },
      );
    },
    24 * 60 * 60_000,
  );
});
