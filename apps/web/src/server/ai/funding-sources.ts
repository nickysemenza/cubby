import type {
  ChatGptPlanAvailability,
  FundingAvailability,
  FundingRefusalSource,
} from "@cubby/schemas/mail-import-settings";
import {
  CREDIT_SOURCE_IDS,
  creditProvider,
  type CreditSourceId,
} from "@cubby/schemas/values/ai/funding";
import { mapRecord } from "@cubby/schemas/values/record";

import { CUBBY_AI_GATEWAY_ID } from "~/server/ai/gateway-metadata";
import { getAiGatewayEgress } from "~/server/cf-env";

import { chatGptPlanAvailability } from "./chatgpt/client";
import type { CreditRefusal } from "./gateway-egress-contract";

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
  /** The egress Durable Object's recorded credit refusal; null without one. */
  creditRefusal?: (source: CreditSourceId) => Promise<CreditRefusal | null>;
  /** The egress Durable Object's recorded paid-gateway refusal. */
  paidRefusal?: () => Promise<CreditRefusal | null>;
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

const refusalState = (refusal: CreditRefusal | null) =>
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

/** The egress worker owns each provider's refusal. */
async function readCreditRefusal(source: CreditSourceId) {
  return (
    (await egress()?.creditRefusal(undefined, creditProvider(source))) ?? null
  );
}

export const readOpenAiCreditRefusal = () => readCreditRefusal("openaiCredit");

export async function readAiFundingSources(ports: FundingStatusPorts = {}) {
  const {
    creditRefusal = readCreditRefusal,
    paidRefusal = async () => (await egress()?.paidRefusal()) ?? null,
  } = ports;
  const [plan, paidRefused, credits]: [
    ChatGptPlanAvailability,
    CreditRefusal | null,
    (CreditRefusal | null)[],
  ] = await Promise.all([
    readChatGptPlanAvailability(ports),
    paidRefusal(),
    Promise.all(CREDIT_SOURCE_IDS.map(creditRefusal)),
  ]);
  const refusalAvailability = (
    refusal: CreditRefusal | null,
    blocker: NonNullable<FundingAvailability["blocker"]>,
  ) => ({
    ...refusalState(refusal),
    availability: availability(
      refusal && {
        blocker,
        until: new Date(refusal.until).toISOString(),
      },
    ),
  });
  const planBlocker = PLAN_BLOCKER[plan.state];
  return {
    ...mapRecord(CREDIT_SOURCE_IDS, (id) =>
      refusalAvailability(
        credits[CREDIT_SOURCE_IDS.indexOf(id)] ?? null,
        "provider_refused",
      ),
    ),
    plan: {
      ...plan,
      availability: availability(
        planBlocker ? { blocker: planBlocker, until: plan.until } : null,
      ),
    },
    paid: refusalAvailability(paidRefused, "gateway_balance_empty"),
  };
}
