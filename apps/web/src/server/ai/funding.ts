import type {
  AiFundingStatus,
  ChatGptPlanAvailability,
  FundingAvailability,
  FundingRefusalSource,
} from "@cubby/schemas/mail-import-settings";
import { CUBBY_AI_GATEWAY_ID } from "@cubby/shared/ai/gateway-metadata";

import { getAiGatewayEgress } from "~/server/cf-env";
import type { Database } from "~/server/db";

import { readAiBudget } from "./budget";
import { fundingResumeAt } from "./budget-window";
import type { CreditRefusal } from "./gateway-egress-contract";

/*
 * What decides whether work can be funded now (ADR 0027): recorded provider
 * refusals and the plan's connection. Loaded on use by `budget.ts`
 * admissions, so the request-path bundle carries only the spend reads.
 */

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
  creditRefusal?: () => Promise<CreditRefusal | null>;
  openaiCreditRefusal?: () => Promise<CreditRefusal | null>;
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
export async function readChatGptPlanAvailability({
  now = new Date(),
  // Loaded on use: the plan client stays out of the request-path bundle.
  planAvailability = async (at) =>
    (await import("./chatgpt/client")).chatGptPlanAvailability(at.getTime()),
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

/** The egress worker owns this meter's availability as well as its paid fallback fence. */
export async function readOpenAiCreditRefusal() {
  return (await egress()?.creditRefusal(undefined, "openai")) ?? null;
}

export async function readAiFundingSources(ports: FundingStatusPorts = {}) {
  const {
    creditRefusal = async () => (await egress()?.creditRefusal()) ?? null,
    openaiCreditRefusal = readOpenAiCreditRefusal,
    paidRefusal = async () => (await egress()?.paidRefusal()) ?? null,
  } = ports;
  const [plan, refusal, openaiRefusal, paidRefused]: [
    ChatGptPlanAvailability,
    CreditRefusal | null,
    CreditRefusal | null,
    CreditRefusal | null,
  ] = await Promise.all([
    readChatGptPlanAvailability(ports),
    creditRefusal(),
    openaiCreditRefusal(),
    paidRefusal(),
  ]);
  const credit = refusalState(refusal);
  const openaiCredit = refusalState(openaiRefusal);
  const paid = refusalState(paidRefused);
  const planBlocker = PLAN_BLOCKER[plan.state];
  const refusedBy = (
    state: ReturnType<typeof refusalState>,
    blocker: NonNullable<FundingAvailability["blocker"]>,
  ) => (state.state === "refused" ? { blocker, until: state.until } : null);
  return {
    credit: {
      ...credit,
      availability: availability(refusedBy(credit, "provider_refused")),
    },
    openaiCredit: {
      ...openaiCredit,
      availability: availability(refusedBy(openaiCredit, "provider_refused")),
    },
    plan: {
      ...plan,
      availability: availability(
        planBlocker ? { blocker: planBlocker, until: plan.until } : null,
      ),
    },
    paid: {
      ...paid,
      availability: availability(refusedBy(paid, "gateway_balance_empty")),
    },
  };
}

export async function readAiFundingStatus(
  db: Database,
  ports: FundingStatusPorts = {},
): Promise<AiFundingStatus> {
  const [budget, sources, waits] = await Promise.all([
    readAiBudget(db, ports.now),
    readAiFundingSources(ports),
    import("./funding-wait").then(({ readFundingWaits }) =>
      readFundingWaits(db, ports.now),
    ),
  ]);
  return {
    ...budget,
    waiting: {
      ...waits,
      resumeAt:
        waits.runs || waits.work
          ? fundingResumeAt(budget.windowEnd).toISOString()
          : null,
    },
    credit: { ...budget.credit, ...sources.credit },
    openaiCredit: { ...budget.openaiCredit, ...sources.openaiCredit },
    plan: { ...budget.plan, ...sources.plan },
    paid: { ...budget.paid, ...sources.paid },
  };
}
