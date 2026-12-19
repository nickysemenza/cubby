import type {
  ChatGptPlanAvailability,
  FundingAvailability,
  FundingRefusalSource,
} from "@cubby/schemas/mail-import-settings";
import { CREDIT_SOURCE_IDS } from "@cubby/schemas/values/ai/funding";
import { mapRecord } from "@cubby/schemas/values/record";

import { CUBBY_AI_GATEWAY_ID } from "~/server/ai/gateway-metadata";
import { getAiGatewayEgress } from "~/server/cf-env";

import { chatGptPlanAvailability } from "./chatgpt/client";
import type { CreditRefusal, FundingRefusals } from "./gateway-egress-contract";

/** The refusal a plan call receives while the plan Durable Object holds a quota refusal. */
export async function planPauseRefusal(): Promise<string | null> {
  // A quota refusal holds the plan until its probe deadline. Sending every
  // background request anyway made half of a coordinator's usage rows instant
  // plan failures.
  const availability = await readChatGptPlanAvailability();
  return availability.state === "paused"
    ? `ChatGPT plan paused${availability.until ? ` until ${availability.until}` : " until the next window"}: ${availability.reason ?? "usage limit reached"}`
    : null;
}

export interface FundingStatusPorts {
  now?: Date;
  /** The plan Durable Object's availability; null where no plan storage exists. */
  planAvailability?: (now: Date) => Promise<ChatGptPlanAvailability | null>;
  /** One snapshot of the gateway's active funding holds. */
  gatewayRefusals?: (now: Date) => Promise<FundingRefusals>;
}

/** The household's one egress object holds the credit refusal (ADR 0027). */
const egress = () => getAiGatewayEgress(CUBBY_AI_GATEWAY_ID);

/** Retry one source's recorded refusal now, or every source without one. */
export async function resetFundingRefusal(source?: FundingRefusalSource) {
  await egress()?.resetFundingRefusal(source);
}

/** The plan Durable Object owns its connection and its latest quota refusal. */
async function readChatGptPlanAvailability({
  now = new Date(),
  planAvailability = async (at) => chatGptPlanAvailability(at.getTime()),
}: FundingStatusPorts = {}): Promise<ChatGptPlanAvailability> {
  return (
    (await planAvailability(now)) ?? {
      state: "disconnected",
      until: null,
      reason: "ChatGPT plan storage is unavailable in this runtime.",
    }
  );
}

const refusalState = (refusal: CreditRefusal | null | undefined) =>
  refusal
    ? {
        state: "refused" as const,
        until: new Date(refusal.until).toISOString(),
        reason: refusal.reason,
      }
    : { state: "available" as const, until: null, reason: null };

const USABLE: FundingAvailability = {
  usable: true,
  blocker: null,
  until: null,
};
const blocked = (
  blocker: NonNullable<FundingAvailability["blocker"]>,
  until: string | null,
): FundingAvailability => ({ usable: false, blocker, until });

/** One verdict per source: a recorded refusal or connection problem blocks it. */
function availability(
  refused: {
    blocker: NonNullable<FundingAvailability["blocker"]>;
    until: string | null;
  } | null,
): FundingAvailability {
  return refused ? blocked(refused.blocker, refused.until) : USABLE;
}

const PLAN_BLOCKER = {
  available: null,
  paused: "plan_limit",
  disconnected: "disconnected",
  needs_reauthorization: "needs_reauthorization",
} as const satisfies Record<
  ChatGptPlanAvailability["state"],
  FundingAvailability["blocker"]
>;

async function readGatewayRefusals(now = new Date()): Promise<FundingRefusals> {
  return (await egress()?.fundingRefusals(now.getTime())) ?? {};
}

export async function readOpenAiCreditRefusal() {
  return (await readGatewayRefusals()).openaiCredit;
}

export async function readAiFundingSources(ports: FundingStatusPorts = {}) {
  const { now = new Date(), gatewayRefusals = readGatewayRefusals } = ports;
  const [plan, refusals]: [ChatGptPlanAvailability, FundingRefusals] =
    await Promise.all([
      readChatGptPlanAvailability({ ...ports, now }),
      gatewayRefusals(now),
    ]);
  const refusalAvailability = (
    refusal: CreditRefusal | null | undefined,
    blocker: NonNullable<FundingAvailability["blocker"]>,
  ) => ({
    ...refusalState(refusal),
    availability: refusal
      ? blocked(blocker, new Date(refusal.until).toISOString())
      : USABLE,
  });
  const planBlocker = PLAN_BLOCKER[plan.state];
  return {
    ...mapRecord(CREDIT_SOURCE_IDS, (id) =>
      refusalAvailability(refusals[id], "provider_refused"),
    ),
    plan: {
      ...plan,
      availability: availability(
        planBlocker ? { blocker: planBlocker, until: plan.until } : null,
      ),
    },
    paid: refusalAvailability(refusals.paid, "gateway_balance_empty"),
  };
}
