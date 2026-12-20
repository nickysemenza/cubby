import { recordKeys } from "../record";
import type { ChatGatewayProvider } from "./models";

export const AI_FUNDING_SOURCES = {
  openaiCredit: {
    funding: "openai_credit",
    provider: "openai",
    label: "OpenAI credit",
  },
  credit: {
    funding: "subscriber_credit",
    provider: "anthropic",
    label: "Claude credit",
  },
  plan: { funding: "subscription", label: "ChatGPT plan" },
  googleCredit: {
    funding: "google_credit",
    provider: "google-ai-studio",
    label: "Gemini credit",
  },
  paid: { funding: "paid", label: "Paid" },
} as const;

export const FUNDING_SOURCE_IDS = recordKeys(AI_FUNDING_SOURCES);
export type FundingSourceId = (typeof FUNDING_SOURCE_IDS)[number];
export type InferenceFunding =
  (typeof AI_FUNDING_SOURCES)[FundingSourceId]["funding"];

export type CreditSourceId = {
  [K in FundingSourceId]: (typeof AI_FUNDING_SOURCES)[K] extends {
    provider: string;
  }
    ? K
    : never;
}[FundingSourceId];
export type CreditFunding =
  (typeof AI_FUNDING_SOURCES)[CreditSourceId]["funding"];

export const CREDIT_SOURCE_IDS = FUNDING_SOURCE_IDS.filter(
  (id): id is CreditSourceId => "provider" in AI_FUNDING_SOURCES[id],
);

export const creditSourceFor = (provider: string) =>
  CREDIT_SOURCE_IDS.find((id) => AI_FUNDING_SOURCES[id].provider === provider);

export const isCreditFunding = (
  funding: InferenceFunding | undefined,
): funding is CreditFunding =>
  CREDIT_SOURCE_IDS.some((id) => AI_FUNDING_SOURCES[id].funding === funding);

export const creditFundingFor = (provider: string) => {
  const source = creditSourceFor(provider);
  return source && AI_FUNDING_SOURCES[source].funding;
};

/** Provider lookup for the ladder and refusal buckets. */
export const creditProvider = (source: CreditSourceId): ChatGatewayProvider =>
  AI_FUNDING_SOURCES[source].provider;

/** An exact source or a named filter on the default funding order. */
export type FundingPolicy = InferenceFunding | "included" | "plan-and-paid";

export function allowsFunding(
  policy: FundingPolicy | undefined,
  source: InferenceFunding,
): boolean {
  if (policy === "included") return source !== "paid";
  if (policy === "plan-and-paid")
    return source === "subscription" || source === "paid";
  return policy === undefined || policy === source;
}
