import {
  AI_FUNDING_SOURCES,
  CREDIT_SOURCE_IDS,
  isCreditFunding,
  type CreditFunding,
  type InferenceFunding,
} from "@cubby/schemas/values/ai/funding";
import { z } from "zod";

/**
 * Why one funding source refused a request (ADR 0027). Only capacity and
 * funding refusals classify; bad keys, invalid prompts, outages and plain rate
 * limits on paid or credit routes stay ordinary failures.
 */
type FundingRefusalKind =
  /** A provider credit balance or spend limit. */
  | "credit_exhausted"
  /** The ChatGPT plan's usage or rate limit. */
  | "plan_quota"
  /** A request the plan cannot carry, or a plan that is unavailable. */
  | "plan_unsupported"
  /** Cubby's own plan window budget. */
  | "plan_budget"
  /** The AI Gateway account has no Unified Billing balance. */
  | "gateway_balance_empty"
  /** The gateway has no BYOK credential for a paid provider. */
  | "byok_missing";

export interface FundingRefusal {
  funding: InferenceFunding;
  kind: FundingRefusalKind;
  /** Cubby answered it before any provider call; it is not a usage row. */
  local: boolean;
  /** When the provider says the refusal lifts, if it names a time. */
  until: number | null;
}

/**
 * A refusal as it reaches Cubby: an HTTP response (`status` + body), or text
 * with no status: a stream's terminal message, or a failure message that
 * wraps the provider body.
 */
export interface FundingFailure {
  status?: number;
  text: string;
  funding: InferenceFunding;
  /** Explicit wire marker proving Cubby refused locally before any provider call. */
  local?: boolean;
}

const CREDIT_FUNDINGS: CreditFunding[] = CREDIT_SOURCE_IDS.map(
  (id) => AI_FUNDING_SOURCES[id].funding,
);

const OPENAI_CREDIT =
  /^(?:Error Code )?(?:credit_balance_exhausted|insufficient_quota)(?::|$)|^You have no credits remaining\b/u;
const GOOGLE_BILLING =
  /prepayment credits are depleted|billing account has exceeded its monthly spending cap|project has exceeded its spending cap/iu;
const CLAUDE_BILLING =
  /credit balance is too low|enforced_spend_limit_reached/iu;
const CLAUDE_WINDOW = /reached your specified[^\n]*API usage limits/iu;
const GATEWAY_BALANCE_EMPTY =
  /Insufficient unified billing balance|Insufficient balance; add money to your gateway or use BYOK/u;
const BYOK_MISSING = /has no BYOK credential/u;
const PLAN_QUOTA =
  /\b(?:usage_limit_reached|rate_limit_exceeded|subscription_sharing_usage_limit_exceeded)\b/u;
const PLAN_UNSUPPORTED_CODE = "subscription_sharing_unsupported_capability";
const PLAN_BUDGET_CODE = "cubby_plan_budget_reached";
const PLAN_UNAVAILABLE = /^(?:cubby_)?subscription_unavailable$/u;
const PLAN_QUOTA_SENTENCE =
  "The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.";
const NON_FUNDING_LOCAL =
  /^(?:cubby_admission_refused|cubby_transport_failed)$/u;
const HTTP_PREFIX =
  /^(?:HTTP|(?:OpenAI|Anthropic|Google|Gemini) API error)\s*\(?(\d{3})\)?(?:\s+[A-Za-z][A-Za-z ]*)?:\s*/iu;

const errorFields = z.object({
  code: z.string().optional().catch(undefined),
  type: z.string().optional().catch(undefined),
  message: z.string().optional().catch(undefined),
  detail: z.string().optional().catch(undefined),
  funding: z.enum(CREDIT_FUNDINGS).optional().catch(undefined),
  until: z.number().finite().optional().catch(undefined),
  resets_at: z.number().optional().catch(undefined),
  resets_in_seconds: z.number().optional().catch(undefined),
});
const errorValue = z.union([errorFields, z.string()]);
const errorEnvelope = errorFields.extend({
  error: errorValue.optional().catch(undefined),
  response: z.object({ error: errorValue }).optional().catch(undefined),
  errors: z.array(errorValue).optional().catch(undefined),
});

type ErrorFields = z.infer<typeof errorFields>;
type ErrorEnvelope = z.infer<typeof errorEnvelope>;

function readEnvelope(text: string): ErrorEnvelope | null {
  try {
    return errorEnvelope.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

function fields(envelope: ErrorEnvelope): ErrorFields[] {
  const errors = [
    envelope.error,
    envelope.response?.error,
    ...(envelope.errors ?? []),
  ].filter((value) => value !== undefined);
  return errors.length
    ? errors.map((value) =>
        typeof value === "string" ? { message: value } : value,
      )
    : [envelope];
}

function namedUntil(errors: ErrorFields[], now: number): number | null {
  for (const error of errors) {
    const regain =
      /regain access on (\d{4}-\d{2}-\d{2})(?: at (\d{1,2}):(\d{2}))?/u.exec(
        error.message ?? "",
      );
    if (regain) {
      const at = Date.parse(
        `${regain[1]}T${(regain[2] ?? "0").padStart(2, "0")}:${regain[3] ?? "00"}:00Z`,
      );
      if (Number.isFinite(at) && at > now) return at;
    }
    const absolute = (error.resets_at ?? 0) * 1_000;
    if (absolute > now && absolute <= 8.64e15 && absolute >= 1e11)
      return absolute;
    const relative = now + (error.resets_in_seconds ?? 0) * 1_000;
    if (relative > now && relative <= 8.64e15) return relative;
  }
  return null;
}

export function fundingRefusalStatus(
  status: number | undefined,
  funding: InferenceFunding,
) {
  if (status === undefined) return true;
  if (funding === "paid") return [400, 402, 403].includes(status);
  if (funding === "subscription") return [400, 429].includes(status);
  return [400, 402, 429].includes(status);
}

const creditMatchers = {
  openai_credit: (codes, messages) =>
    [...codes, ...messages].some((value) => OPENAI_CREDIT.test(value)),
  google_credit: (_, messages) =>
    messages.some((value) => GOOGLE_BILLING.test(value)),
  subscriber_credit: (codes, messages, http) =>
    [...codes, ...messages].some(
      (value) =>
        CLAUDE_BILLING.test(value) || (http && CLAUDE_WINDOW.test(value)),
    ),
} satisfies Record<
  CreditFunding,
  (codes: string[], messages: string[], http: boolean) => boolean
>;

function classifyFields(
  { funding, status, local = false }: Omit<FundingFailure, "text">,
  errors: ErrorFields[],
  now: number,
  http: boolean,
): FundingRefusal | null {
  const codes = errors.flatMap(({ code, type }) => [code ?? "", type ?? ""]);
  const messages = errors.map(({ message }) => message?.trim() ?? "");
  if (codes.some((code) => NON_FUNDING_LOCAL.test(code))) return null;

  const result = (
    kind: FundingRefusalKind,
    isLocal = local,
    until = namedUntil(errors, now),
  ): FundingRefusal => ({ funding, kind, local: isLocal, until });
  const creditHold = errors.find(({ type }) => type === "cubby_credit_refused");
  if (creditHold) {
    if (
      !isCreditFunding(funding) ||
      (creditHold.funding && creditHold.funding !== funding)
    )
      return null;
    return result(
      "credit_exhausted",
      true,
      creditHold.until && creditHold.until > now ? creditHold.until : null,
    );
  }
  if (funding === "paid") {
    if (messages.some((message) => GATEWAY_BALANCE_EMPTY.test(message)))
      return result("gateway_balance_empty");
    return messages.some((message) => BYOK_MISSING.test(message))
      ? result("byok_missing")
      : null;
  }
  if (funding === "subscription") {
    if (!http || status === 429) {
      if (codes.includes(PLAN_BUDGET_CODE)) return result("plan_budget", true);
      if (codes.some((code) => PLAN_UNAVAILABLE.test(code)))
        return result("plan_unsupported", true);
      if (
        codes.some((code) => PLAN_QUOTA.test(code)) ||
        errors.some(({ detail }) => detail === "Rate limit exceeded") ||
        (!http &&
          messages.some(
            (message) =>
              message === PLAN_QUOTA_SENTENCE || PLAN_QUOTA.test(message),
          ))
      )
        return result("plan_quota");
    }
    return (!http || status === 400) && codes.includes(PLAN_UNSUPPORTED_CODE)
      ? result("plan_unsupported")
      : null;
  }
  return creditMatchers[funding](codes, messages, http)
    ? result("credit_exhausted")
    : null;
}

/** The wire status wins over a provider code repeated in SDK or stored text. */
export function classifyFundingRefusal(
  failure: FundingFailure,
  now = Date.now(),
): FundingRefusal | null {
  let text = failure.text.trim();
  if (text.startsWith("SSE {")) {
    const newline = text.indexOf("\n");
    text = newline < 0 ? "" : text.slice(newline + 1);
  }
  text = text.trim().replace(/^unknown:\s*/u, "");
  const prefix = failure.status === undefined ? HTTP_PREFIX.exec(text) : null;
  const status = failure.status ?? (prefix ? Number(prefix[1]) : undefined);
  if (!fundingRefusalStatus(status, failure.funding)) return null;
  const body = prefix ? text.slice(prefix[0].length).trim() : text;
  const json = /^[{[]/u.test(body)
    ? body
    : failure.status === undefined
      ? /\{[\s\S]*\}/u.exec(body)?.[0]
      : undefined;
  const envelope = json ? readEnvelope(json) : null;
  if (json && !envelope) return null;
  return classifyFields(
    { funding: failure.funding, status, local: failure.local },
    envelope ? fields(envelope) : [{ message: body }],
    now,
    status !== undefined,
  );
}

const ERROR_BODY_TIMEOUT_MS = 250;

/** Read only the diagnostic prefix, leaving the original response for its caller. */
export async function readGatewayErrorBody(
  response: Response,
  limit: number,
  requireComplete: boolean,
): Promise<string> {
  const reader = response.clone().body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let body = "";
  let remaining = limit;
  let timedOut = false;
  const cancel = () => {
    void reader.cancel().catch(() => {
      // SILENT: clone cleanup cannot replace the provider's response.
    });
  };
  const timeout = setTimeout(() => {
    timedOut = true;
    cancel();
  }, ERROR_BODY_TIMEOUT_MS);
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done)
        return timedOut && requireComplete ? "" : body + decoder.decode();
      if (requireComplete && part.value.byteLength > remaining) return "";
      const bytes = part.value.subarray(0, remaining);
      body += decoder.decode(bytes, { stream: true });
      remaining -= bytes.byteLength;
      if (remaining === 0 && !requireComplete) return body + decoder.decode();
    }
  } catch (error) {
    // An unreadable body cannot prove a refusal.
    return requireComplete
      ? ""
      : body + `[Gateway error body read failed: ${String(error)}]`;
  } finally {
    clearTimeout(timeout);
    cancel();
  }
}

export function readFundingErrorBody(response: Response): Promise<string> {
  return readGatewayErrorBody(response, 16_384, true);
}

/**
 * The paid rung itself cannot answer — no balance or no credential — whatever
 * wraps the gateway's text. No later attempt answers until someone changes it.
 */
export const paidFundingRefusal = (
  text: string,
  now = Date.now(),
  status?: number,
) => classifyFundingRefusal({ status, text, funding: "paid" }, now);

/** A gateway failure whose funding route is unknown. */
export function gatewayFundingRefused(
  status: number | undefined,
  text: string,
) {
  return (
    status === 402 ||
    classifyFundingRefusal({ status, text, funding: "paid" }) !== null ||
    CREDIT_FUNDINGS.some((funding) =>
      classifyFundingRefusal({ status, text, funding }),
    )
  );
}

/** HTTP statuses that could carry a gateway refusal, across all gateway sources. */
export const gatewayFundingRefusalStatus = (status: number) =>
  fundingRefusalStatus(status, "paid") ||
  CREDIT_FUNDINGS.some((funding) => fundingRefusalStatus(status, funding));
