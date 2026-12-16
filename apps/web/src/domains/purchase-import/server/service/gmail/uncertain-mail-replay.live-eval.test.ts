import {
  providerFor,
  type SupportedDecisionModel,
} from "@cubby/schemas/values/ai/models";
import type { AiTokenUsage } from "@cubby/schemas/values/ai/pricing";
import { fromPartial } from "@total-typescript/shoehorn";
import {
  emptyEvalUsage,
  evalCostUsd,
  meteredStructuredPorts,
} from "tooling/ai/eval-support";
import { localSecret } from "tooling/local-providers/local-secret";
import { expect, it } from "vite-plus/test";

import { hasMailForwardingEvidence } from "~/domains/purchase-import/server/policy/mail-owner";
import { normalizeMessage } from "~/domains/purchase-import/server/repo/gmail/normalize";
import {
  GmailApiError,
  type GmailProvider,
} from "~/domains/purchase-import/server/repo/gmail/types";

import { interpretMailRelevance } from "./relevance";
import { gmailOriginalComplete, routeGmailMessage } from "./triage";
import { uncertainMailEvidence } from "./uncertain-mail";
import {
  decideUncertainMail,
  uncertainMailFeature,
} from "./uncertain-mail-decision";
import { uncertainMailReplayCases } from "./uncertain-mail-replay.fixtures";

const provider = {
  getAttachment: async () => {
    throw new GmailApiError({
      status: 404,
      message: "Synthetic attachment unavailable",
    });
  },
} satisfies Pick<GmailProvider, "getAttachment">;

const offsets =
  process.env.MAIL_REPLAY_OFFSET === undefined
    ? Array.from(
        { length: uncertainMailReplayCases.length / 8 },
        (_, index) => index * 8,
      )
    : [Number(process.env.MAIL_REPLAY_OFFSET)];

it.each(offsets)(
  "compares isolated and production classification at replay offset %d",
  async (offset) => {
    const key = localSecret(["AI_GATEWAY_API_KEY"]);
    if (!key) throw new Error("AI Gateway credential unavailable");
    const { withCfEnv } = await import("~/server/cf-env");
    const { gatewayEgressEnv } =
      await import("~/server/testing/ai-gateway-egress");
    const { piCallTarget } = await import("~/server/ai/adapters");
    const { runStructuredFeature } = await import("~/server/ai/run-feature");
    const { decisionModelFor, runDecisionChoice } =
      await import("~/server/ai/decision-model");
    const { estimateAiUsageCostUsd } = await import("~/server/ai/pricing");
    const { MAILBOX_TRIAGE_FEATURE, MAILBOX_RELEVANCE_FEATURE } =
      await import("~/server/ai/policy/features");
    const cases = uncertainMailReplayCases.slice(offset, offset + 8);
    expect(cases).toHaveLength(8);
    const isolatedUsage = emptyEvalUsage();
    const relevanceUsage = emptyEvalUsage();
    const creditTarget: typeof piCallTarget = (model, call) =>
      piCallTarget(model, { ...call, funding: "openai_credit" });
    const isolatedPorts = meteredStructuredPorts(isolatedUsage, creditTarget);
    const relevancePorts = meteredStructuredPorts(relevanceUsage, creditTarget);
    const ctx = {
      operation: "mail-classifier-replay",
      ownAsk: true,
      applicationCache: false,
    };
    const counts = new Map<string, number>();
    const wrongLabels: string[] = [];
    let triageCalls = 0;
    let mainCoordinator = 0;
    let isolatedCoordinator = 0;
    const prompts: { actual: unknown; expected: unknown }[] = [];
    let maxCallsPerMessage = 0;
    const triageUsage: {
      model: SupportedDecisionModel;
      tokens: AiTokenUsage;
    }[] = [];
    await withCfEnv(fromPartial<Env>(gatewayEgressEnv(key)), async () => {
      for (const { category, expected, raw } of cases) {
        const mail = normalizeMessage("synthetic-mailbox", raw);
        const legacy = await routeGmailMessage(raw, mail, async (body) => {
          triageCalls++;
          const prompt = MAILBOX_TRIAGE_FEATURE.prompt(body);
          const question = {
            ...prompt,
            feature: MAILBOX_TRIAGE_FEATURE,
            usage: ctx,
          };
          const model = decisionModelFor(question);
          const { selectedIndex, confidence } = await runDecisionChoice({
            ...question,
            onTokenUsage: (tokens) => {
              triageUsage.push({ model, tokens });
            },
          });
          const choice =
            selectedIndex === null
              ? "uncertain"
              : prompt.choices[selectedIndex];
          return choice === "unrelated" && confidence !== "high"
            ? "uncertain"
            : (choice ?? "uncertain");
        });
        let oldLabel = legacy.decision.classification;
        if (oldLabel === "uncertain") {
          const interpreted = await interpretMailRelevance(
            fromPartial<GmailProvider>(provider),
            mail,
            (request) =>
              runStructuredFeature(
                MAILBOX_RELEVANCE_FEATURE,
                request,
                ctx,
                relevancePorts,
              ),
            gmailOriginalComplete(raw, mail),
          );
          oldLabel = interpreted.classification;
        }
        const evidence = uncertainMailEvidence(raw, mail);
        const before = isolatedUsage.requests;
        const result = evidence
          ? await decideUncertainMail(
              evidence.text,
              (request) => {
                prompts.push({
                  actual: request.messages,
                  expected: [{ role: "user", content: evidence.text }],
                });
                return runStructuredFeature(
                  uncertainMailFeature,
                  request,
                  ctx,
                  isolatedPorts,
                );
              },
              evidence.unavailableEvidence,
            )
          : null;
        maxCallsPerMessage = Math.max(
          maxCallsPerMessage,
          isolatedUsage.requests - before,
        );
        const newLabel =
          result?.disposition === "classified" ? result.relevance : "uncertain";
        if (oldLabel !== "unrelated") mainCoordinator++;
        const forwarded = hasMailForwardingEvidence({
          headers: mail.mail.headers,
          subject: mail.mail.headers.subject,
          bodyText: mail.mail.bodyText,
        });
        if ((forwarded ? oldLabel : newLabel) !== "unrelated")
          isolatedCoordinator++;
        const key = [
          category,
          expected,
          oldLabel,
          newLabel,
          result?.disposition === "exception"
            ? result.reason
            : result
              ? "classified"
              : "unsupported",
        ].join(":");
        counts.set(key, (counts.get(key) ?? 0) + 1);
        if (result?.disposition === "classified" && newLabel !== expected)
          wrongLabels.push(key);
        console.info(
          JSON.stringify({
            offset,
            compared: [...counts.values()].reduce((a, b) => a + b, 0),
            counts: Object.fromEntries(counts),
            triageCalls,
            relevanceCalls: relevanceUsage.requests,
            isolatedCalls: isolatedUsage.requests,
            cacheReadTokens: isolatedUsage.cachedInputTokens,
            mainCoordinator,
            isolatedCoordinator,
            maxCallsPerMessage,
          }),
        );
      }
    });
    const triageCosts = await Promise.all(
      triageUsage.map(({ model, tokens }) =>
        estimateAiUsageCostUsd(providerFor(model), model, tokens),
      ),
    );
    console.info(
      JSON.stringify({
        offset,
        triageStandardUsd:
          triageCosts.length !== triageCalls ||
          triageCosts.some((amount) => amount === null)
            ? null
            : triageCosts.reduce<number>(
                (sum, amount) => sum + (amount ?? 0),
                0,
              ),
        isolatedStandardUsd: await evalCostUsd(
          uncertainMailFeature.model,
          isolatedUsage,
        ),
        relevanceStandardUsd: await evalCostUsd(
          MAILBOX_RELEVANCE_FEATURE.model,
          relevanceUsage,
        ),
      }),
    );
    expect(prompts.map(({ actual }) => actual)).toEqual(
      prompts.map(({ expected }) => expected),
    );
    expect(wrongLabels).toEqual([]);
    expect(maxCallsPerMessage).toBeLessThanOrEqual(1);
  },
  120_000,
);
