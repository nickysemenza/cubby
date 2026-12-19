import type { DurableObjectState } from "@cloudflare/workers-types";
import type { FundingRefusalSource } from "@cubby/schemas/mail-import-settings";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import {
  CREDIT_SOURCE_IDS,
  creditProvider,
} from "@cubby/schemas/values/ai/funding";
import { mapRecord } from "@cubby/schemas/values/record";
import { count, eq, gt, inArray, lt, lte, max, min, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";

import { retryAfterMs } from "~/lib/retry";
import { aiBudgetWindow } from "~/server/ai/budget-window";
import {
  classifyFundingRefusal,
  type FundingRefusal,
  paidFundingRefusal,
} from "~/server/ai/funding-refusal";
import {
  GATEWAY_EGRESS_LIMITS,
  isByokJevEndpoint,
  gatewayEgressInput,
  type GatewayAdmission,
} from "~/server/ai/gateway-egress-contract";
import { aiGatewayId, CF_ACCOUNT_ID } from "~/server/ai/gateway-metadata";
import {
  creditRefusedResponse,
  creditFundingFor,
  isSubscriberCreditRequest,
  paidRefusedResponse,
  runProviderGateway,
  workersAiModel,
  workersAiRunRequest,
} from "~/server/ai/gateway-request";
import { SqlDurableObject } from "~/server/durable-sql-object";
import { reportServerError } from "~/server/errors/report-error";

import { initializeGatewayEgress } from "./repo/gateway-egress-initialization";
import {
  cooldowns,
  creditEpochs,
  creditRefusals,
  permits,
  starts,
  workersAiDailyNeuronClaims,
  workersAiDailyNeurons,
} from "./repo/gateway-egress-sql-schema";

const {
  windowMs: WINDOW_MS,
  requestsPerWindow: REQUESTS_PER_WINDOW,
  unifiedMaxInFlight: UNIFIED_MAX_IN_FLIGHT,
  requestDeadlineMs: REQUEST_DEADLINE_MS,
} = GATEWAY_EGRESS_LIMITS;

const TYPESAFE_BUCKET = "byok:typesafe";
const creditBucket = (provider: string) => `subscriber-credit:${provider}`;
const CREDIT_BUCKET = creditBucket("anthropic");
/** Paid Unified Billing's refusal: the gateway account has no balance. */
const PAID_BUCKET = "paid:gateway";
const CREDIT_BUCKETS = mapRecord(CREDIT_SOURCE_IDS, (id) =>
  creditBucket(creditProvider(id)),
);
const REFUSAL_BUCKETS = { ...CREDIT_BUCKETS, paid: PAID_BUCKET };
const isCreditBucket = (bucket: string) =>
  Object.values(CREDIT_BUCKETS).includes(bucket);
// Paid gateway refusals arrive as small JSON errors on these statuses.
const PAID_REFUSAL_STATUSES = [400, 402, 403];
// Enough of a stream's end to hold its terminal error frame.
const STREAM_TAIL_CHARS = 16_384;
// Store integer micro-neurons (`1 neuron = 1_000_000`) so small embedding and
// reranker calls accumulate without rounding drift.
const MICRO_NEURONS_PER_NEURON = 1_000_000;

const windowStart = (now: number) =>
  aiBudgetWindow(new Date(now)).start.getTime();

/**
 * When a credit refusal lifts: the date the provider names, else the end of
 * the current credit window.
 */
const refusalUntil = (refusal: FundingRefusal, now: number) =>
  refusal.until ?? aiBudgetWindow(new Date(now)).end.getTime();

/**
 * The terminal error frame of a streamed answer, if it ended in one: a
 * provider funding refusal can arrive after 2xx headers. Only an `error` or
 * `response.failed` frame classifies, so model output never does. Undefined
 * when the last frame cannot be read (cut off by the tail, or not JSON), so
 * the hold stays as it was.
 */
function terminalStreamError(tail: string): string | null | undefined {
  let last: string | null | undefined = null;
  for (const frame of tail.split(/\r?\n\r?\n/u)) {
    const lines = frame.split(/\r?\n/u);
    const event = lines
      .find((line) => line.startsWith("event:"))
      ?.slice(6)
      .trim();
    const data = lines
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    if (!data) continue;
    // Chat Completions ends a clean stream with a non-JSON sentinel.
    if (data === "[DONE]") {
      last = null;
      continue;
    }
    let type: unknown;
    let hasError: boolean;
    try {
      const parsed: unknown = JSON.parse(data);
      type =
        parsed && typeof parsed === "object" && "type" in parsed
          ? parsed.type
          : undefined;
      hasError =
        !!parsed &&
        typeof parsed === "object" &&
        "error" in parsed &&
        parsed.error != null;
    } catch {
      // SILENT: unreadable; a later frame still decides.
      last = undefined;
      continue;
    }
    last =
      event === "error" ||
      type === "error" ||
      type === "response.failed" ||
      hasError
        ? data
        : null;
  }
  return last;
}

/** One identity per gateway; subscription requests never enter this object. */
export class AiGatewayEgressDurableObject extends SqlDurableObject {
  private readonly db;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { paramsInErrors: true });
    void ctx.blockConcurrencyWhile(() => initializeGatewayEgress(ctx.storage));
  }

  private creditEpoch(bucket = CREDIT_BUCKET) {
    return (
      this.db
        .select({ epoch: creditEpochs.epoch })
        .from(creditEpochs)
        .where(eq(creditEpochs.bucket, bucket))
        .get()?.epoch ?? 0
    );
  }

  private bumpCreditEpoch(bucket = CREDIT_BUCKET) {
    this.db
      .insert(creditEpochs)
      .values({ bucket, epoch: 1 })
      .onConflictDoUpdate({
        target: creditEpochs.bucket,
        set: { epoch: sql`${creditEpochs.epoch} + 1` },
      })
      .run();
  }

  private activeCreditRefusal(now: number, bucket = CREDIT_BUCKET) {
    this.db
      .delete(creditRefusals)
      .where(lte(creditRefusals.untilMs, now))
      .run();
    return this.db
      .select()
      .from(creditRefusals)
      .where(eq(creditRefusals.bucket, bucket))
      .get();
  }

  /** The selected provider credit refusal, if any. */
  async creditRefusal(now = Date.now(), provider = "anthropic") {
    const row = this.activeCreditRefusal(now, creditBucket(provider));
    return row ? { until: row.untilMs, reason: row.reason } : null;
  }

  /** The recorded paid-gateway funding refusal, if any. */
  async paidRefusal(now = Date.now()) {
    const row = this.activeCreditRefusal(now, PAID_BUCKET);
    return row ? { until: row.untilMs, reason: row.reason } : null;
  }

  /** Retry one source now, or every source without one. */
  async resetFundingRefusal(source?: FundingRefusalSource) {
    const buckets = source
      ? [REFUSAL_BUCKETS[source]]
      : Object.values(REFUSAL_BUCKETS);
    for (const bucket of buckets) {
      this.clearCreditRefusal(bucket);
      this.bumpCreditEpoch(bucket);
    }
  }

  async providerGateState(now = Date.now()): Promise<ProviderGateState> {
    const activeRefusals = this.db
      .select()
      .from(creditRefusals)
      .where(gt(creditRefusals.untilMs, now))
      .all();
    const activeCooldowns = this.db
      .select()
      .from(cooldowns)
      .where(gt(cooldowns.untilMs, now))
      .all();

    let status: ProviderGateState["status"] = "open";
    let blockedUntilMs: number | null = null;
    let lastErrorDetail: string | null = null;

    if (activeRefusals.length > 0) {
      const longest = activeRefusals.reduce((a, b) =>
        b.untilMs > a.untilMs ? b : a,
      );
      status = "funding";
      blockedUntilMs = longest.untilMs;
      lastErrorDetail = `${longest.bucket}: ${longest.reason}`;
    } else if (activeCooldowns.length > 0) {
      const longest = activeCooldowns.reduce((a, b) =>
        b.untilMs > a.untilMs ? b : a,
      );
      status = "rate_limited";
      blockedUntilMs = longest.untilMs;
      lastErrorDetail = `Cooldown active on ${longest.bucket}`;
    }

    return {
      gateKey: "ai:gateway",
      provider: "ai",
      label: "AI Gateway",
      connected: true,
      status,
      blockedUntil:
        blockedUntilMs !== null ? new Date(blockedUntilMs).toISOString() : null,
      streak: activeRefusals.length + activeCooldowns.length,
      upstream429Count: activeCooldowns.length,
      localDeferralCount: 0,
      lastErrorDetail,
      waitingRunCount: 0,
      updatedAt: new Date(now).toISOString(),
    };
  }

  async clearCooldowns(now = Date.now()): Promise<ProviderGateState> {
    this.db.delete(cooldowns).run();
    return this.providerGateState(now);
  }

  private clearCreditRefusal(bucket = CREDIT_BUCKET) {
    this.db
      .delete(creditRefusals)
      .where(eq(creditRefusals.bucket, bucket))
      .run();
  }

  /**
   * A credit response's effect on the refusal: success clears it; a
   * recognized provider funding refusal records (or re-records) it with its
   * raw body. `epoch` is the request's admission epoch; a response from
   * before the latest reset or refusal is ignored.
   */
  async noteCreditResponse(
    status: number,
    body: string,
    now = Date.now(),
    epoch?: number,
    provider = "anthropic",
  ) {
    this.noteCredit(status, body, now, epoch, provider);
  }

  /** `status` undefined: `body` is a stream's terminal error frame. */
  private noteCredit(
    status: number | undefined,
    body: string,
    now: number,
    epoch: number | undefined,
    provider: string,
  ) {
    this.noteFundingResponse(
      creditBucket(provider),
      status,
      body,
      now,
      epoch,
      classifyFundingRefusal(
        {
          status,
          text: body,
          funding: creditFundingFor(provider) ?? "subscriber_credit",
        },
        now,
      ),
    );
  }

  /**
   * A paid Unified Billing response's effect on the gateway refusal, under the
   * same epoch rule: success clears it; an empty gateway balance records it
   * until the window ends. A missing BYOK credential is one provider's setup
   * failure and must not refuse every paid provider, so it never records.
   */
  async notePaidResponse(
    status: number,
    body: string,
    now = Date.now(),
    epoch?: number,
  ) {
    const refusal = paidFundingRefusal(body, now);
    this.noteFundingResponse(
      PAID_BUCKET,
      status,
      body,
      now,
      epoch,
      refusal?.kind === "gateway_balance_empty" ? refusal : null,
    );
  }

  private noteFundingResponse(
    bucket: string,
    status: number | undefined,
    body: string,
    now: number,
    epoch: number | undefined,
    refusal: FundingRefusal | null,
  ) {
    const currentEpoch = this.creditEpoch(bucket);
    if (epoch !== undefined && epoch !== currentEpoch) return;
    if (status !== undefined && status >= 200 && status < 300)
      return this.clearCreditRefusal(bucket);
    if (!refusal) return;
    // Raw diagnostics stay whole (AGENTS.md); only credentials are redacted.
    const reason = body;
    this.bumpCreditEpoch(bucket);
    const held = {
      untilMs: refusalUntil(refusal, now),
      reason,
      probeWindow: windowStart(now),
    };
    this.db
      .insert(creditRefusals)
      .values({ bucket, ...held })
      .onConflictDoUpdate({ target: creditRefusals.bucket, set: held })
      .run();
  }

  /**
   * `refusalBucket` is the funding refusal that gates this admission: the
   * credit bucket itself, or paid Unified Billing's gateway refusal.
   */
  async admit(
    bucket: string,
    now = Date.now(),
    refusalBucket: string | undefined = isCreditBucket(bucket)
      ? bucket
      : undefined,
  ): Promise<GatewayAdmission> {
    // No await between checking capacity and reserving the permit.
    this.db
      .delete(starts)
      .where(lte(starts.started, now - WINDOW_MS))
      .run();
    this.db.delete(permits).where(lte(permits.deadline, now)).run();
    const refusal = refusalBucket
      ? this.activeCreditRefusal(now, refusalBucket)
      : undefined;
    const probing =
      refusal !== undefined && refusal.probeWindow < windowStart(now);
    // A refused source answers at once so the ladder moves on without waiting.
    if (refusal && !probing)
      return {
        kind: "refused",
        until: refusal.untilMs,
        reason: refusal.reason,
      };
    const cooldown =
      this.db
        .select({ untilMs: max(cooldowns.untilMs) })
        .from(cooldowns)
        .where(
          inArray(cooldowns.bucket, [
            bucket,
            bucket === TYPESAFE_BUCKET ? bucket : "all",
          ]),
        )
        .get()?.untilMs ?? 0;
    if (cooldown > now)
      return { kind: "wait", until: cooldown, providerRateLimit: true };
    if (bucket === "unified") {
      const active = this.db
        .select({ count: count(), earliest: min(permits.deadline) })
        .from(permits)
        .where(eq(permits.bucket, bucket))
        .get();
      if (!active) throw new Error("Missing permit admission aggregate");
      if (active.count >= UNIFIED_MAX_IN_FLIGHT)
        return {
          kind: "wait",
          until: Math.min(active.earliest ?? now, now + 1_000),
        };
      const recent = this.db
        .select({ count: count(), earliest: min(starts.started) })
        .from(starts)
        .where(eq(starts.bucket, bucket))
        .get();
      if (!recent) throw new Error("Missing unified admission aggregate");
      if (recent.count >= REQUESTS_PER_WINDOW)
        return { kind: "wait", until: (recent.earliest ?? now) + WINDOW_MS };
    }
    const token = crypto.randomUUID();
    // Spent only once admitted, so a capacity wait cannot use up the probe.
    if (probing)
      this.db
        .update(creditRefusals)
        .set({ probeWindow: windowStart(now) })
        .where(eq(creditRefusals.bucket, refusalBucket ?? bucket))
        .run();
    if (bucket === "unified")
      this.db.insert(starts).values({ bucket, started: now }).run();
    this.db
      .insert(permits)
      .values({ token, bucket, deadline: now + REQUEST_DEADLINE_MS })
      .run();
    return refusalBucket
      ? { kind: "admitted", token, epoch: this.creditEpoch(refusalBucket) }
      : { kind: "admitted", token };
  }

  async finish(
    token: string,
    status: number,
    retryAfter: string | null,
    now = Date.now(),
  ) {
    const permit = this.db
      .select({ bucket: permits.bucket })
      .from(permits)
      .where(eq(permits.token, token))
      .get();
    if (!permit) return;
    this.db.delete(permits).where(eq(permits.token, token)).run();
    if (status === 429) {
      const until =
        now + Math.max(1_000, retryAfterMs(retryAfter, now) ?? 1_000);
      // Unified responses have unknown limit scope; credit refusals must leave paid fallback available.
      this.db
        .insert(cooldowns)
        .values({
          bucket: permit.bucket === "unified" ? "all" : permit.bucket,
          untilMs: until,
        })
        .onConflictDoUpdate({
          target: cooldowns.bucket,
          set: { untilMs: sql`max(${cooldowns.untilMs}, ${until})` },
        })
        .run();
    }
  }

  /**
   * The shared Workers AI daily neuron allowance's ledger across all
   * Cloudflare-hosted models. No await between reading the day's total and
   * adding to it, so concurrent claims each see the others.
   */
  async claimWorkersAiNeurons(day: string, eventId: string, neurons: number) {
    // Workers AI's allowance resets at 00:00 UTC.
    const today = new Date().toISOString().slice(0, 10);
    const microNeurons = Math.max(
      0,
      Math.round(neurons * MICRO_NEURONS_PER_NEURON),
    );
    this.db
      .delete(workersAiDailyNeuronClaims)
      .where(lt(workersAiDailyNeuronClaims.day, today))
      .run();
    this.db
      .delete(workersAiDailyNeurons)
      .where(lt(workersAiDailyNeurons.day, today))
      .run();
    const claimed = this.db
      .select({
        priorMicroNeurons: workersAiDailyNeuronClaims.priorMicroNeurons,
      })
      .from(workersAiDailyNeuronClaims)
      .where(eq(workersAiDailyNeuronClaims.eventId, eventId))
      .get();
    if (claimed) {
      return {
        priorNeurons: claimed.priorMicroNeurons / MICRO_NEURONS_PER_NEURON,
      };
    }
    const priorMicroNeurons =
      this.db
        .select({ microNeurons: workersAiDailyNeurons.microNeurons })
        .from(workersAiDailyNeurons)
        .where(eq(workersAiDailyNeurons.day, day))
        .get()?.microNeurons ?? 0;
    this.db
      .insert(workersAiDailyNeurons)
      .values({ day, microNeurons })
      .onConflictDoUpdate({
        target: workersAiDailyNeurons.day,
        set: {
          microNeurons: sql`${workersAiDailyNeurons.microNeurons} + ${microNeurons}`,
        },
      })
      .run();
    this.db
      .insert(workersAiDailyNeuronClaims)
      .values({ eventId, day, priorMicroNeurons })
      .run();
    return { priorNeurons: priorMicroNeurons / MICRO_NEURONS_PER_NEURON };
  }

  async fetch(request: Request): Promise<Response> {
    const input = gatewayEgressInput.parse(await request.json());
    const byokJev = isByokJevEndpoint(input.provider, input.endpoint);
    if (byokJev && !this.env.AI_GATEWAY_API_KEY)
      throw new Error("Jev BYOK requires the AI_GATEWAY_API_KEY Worker secret");
    // Stored-key traffic does not consume Unified Billing's capacity window.
    const credit = isSubscriberCreditRequest(
      input.provider,
      new Headers(input.headers),
    );
    // Paid Unified Billing draws the gateway balance; Workers AI bills apart.
    const paid = !byokJev && !credit && input.provider !== "workers-ai";
    const admitted = await this.admit(
      byokJev
        ? TYPESAFE_BUCKET
        : credit
          ? creditBucket(input.provider)
          : "unified",
      Date.now(),
      credit ? creditBucket(input.provider) : paid ? PAID_BUCKET : undefined,
    );
    if (admitted.kind === "refused")
      return credit
        ? creditRefusedResponse(admitted, input.provider)
        : paidRefusedResponse(admitted);
    if (admitted.kind === "wait")
      return new Response(
        "AI Gateway admission is waiting for shared capacity",
        {
          status: 429,
          headers: {
            "retry-after": String(
              Math.max(1, Math.ceil((admitted.until - Date.now()) / 1_000)),
            ),
            "x-cubby-admission-wait": admitted.providerRateLimit
              ? "rate_limit"
              : "true",
          },
        },
      );
    const { token, epoch } = admitted;
    const controller = new AbortController();
    const abort = () => controller.abort(request.signal.reason);
    request.signal.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(
      () => controller.abort(new Error("AI Gateway egress deadline exceeded")),
      Math.min(
        input.controls.requestTimeoutMs ?? REQUEST_DEADLINE_MS,
        REQUEST_DEADLINE_MS,
      ),
    );
    let finished = false;
    const finish = async (status: number, retryAfter: string | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      request.signal.removeEventListener("abort", abort);
      try {
        await this.finish(token, status, retryAfter);
      } catch (error) {
        // SILENT: an unreleased permit expires at its deadline. A storage
        // fault here (a reset during deploy) errored a stream the provider
        // had already answered and failed the Run for good (2026-11-09).
        reportServerError(error, { operation: "gateway_egress.finish" });
      }
    };
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    controller.signal.addEventListener(
      "abort",
      () => {
        this.ctx.waitUntil(
          Promise.allSettled([reader?.cancel(controller.signal.reason)]).then(
            () => finish(0, null),
          ),
        );
      },
      { once: true },
    );
    if (request.signal.aborted) abort();
    try {
      controller.signal.throwIfAborted();
      const { provider, endpoint, query, controls } = input;
      const gatewayId = aiGatewayId(controls.metadata.environment);
      const outbound = {
        endpoint,
        input: new URL(`https://gateway.internal/${endpoint}`),
        init: { method: "POST" },
        headers: new Headers(input.headers),
        signal: controller.signal,
        query: async () => query,
      };
      if (credit && !this.env.AI_GATEWAY_API_KEY)
        throw new Error(
          "Named subscriber-credit BYOK requires the AI_GATEWAY_API_KEY Worker secret for native gateway authentication",
        );
      if (provider !== "workers-ai" && !this.env.AI_GATEWAY_API_KEY)
        throw new Error(
          "Paid third-party AI requires the AI_GATEWAY_API_KEY Worker secret for gateway authentication",
        );
      const byokRequest = byokJev
        ? workersAiRunRequest({
            accountId: CF_ACCOUNT_ID,
            token: this.env.AI_GATEWAY_API_KEY,
            model: workersAiModel(endpoint),
            input: query,
            gateway: { id: gatewayId, ...controls },
            signal: controller.signal,
          })
        : null;
      // Require stored TypeSafe credentials; never spend Unified Billing credits.
      byokRequest?.init.headers.set("cf-aig-no-wholesale", "true");
      // The shared transport preserves credit aliases and selects dedicated paid REST.
      const response = byokRequest
        ? await fetch(byokRequest.url, byokRequest.init)
        : provider === "workers-ai"
          ? await this.env.AI.run(workersAiModel(endpoint), query, {
              gateway: { id: gatewayId, ...controls },
              returnRawResponse: true,
              signal: controller.signal,
            })
          : await runProviderGateway({
              accountId: CF_ACCOUNT_ID,
              gatewayId,
              provider,
              token: this.env.AI_GATEWAY_API_KEY,
              request: outbound,
              controls,
            });
      if (!(response instanceof Response))
        throw new Error("AI Gateway returned no raw Response");
      // A stream can still end in a funding refusal after 2xx headers, so its
      // hold settles when it ends; any other 2xx is a complete answer.
      const streamed =
        response.ok &&
        (credit || paid) &&
        !!response.body &&
        !!response.headers.get("content-type")?.includes("text/event-stream");
      if (credit && response.ok && !streamed)
        await this.noteCreditResponse(200, "", Date.now(), epoch, provider);
      if (paid && response.ok && !streamed)
        await this.notePaidResponse(200, "", Date.now(), epoch);
      if (
        (credit && [400, 402, 429].includes(response.status)) ||
        (paid && PAID_REFUSAL_STATUSES.includes(response.status))
      ) {
        // Refusal bodies are small JSON errors; read one to classify it.
        const text = await response.text();
        if (credit)
          await this.noteCreditResponse(
            response.status,
            text,
            Date.now(),
            epoch,
            provider,
          );
        else
          await this.notePaidResponse(response.status, text, Date.now(), epoch);
        await finish(response.status, response.headers.get("retry-after"));
        return new Response(text, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }
      if (response.status === 429 || !response.body) {
        await finish(response.status, response.headers.get("retry-after"));
        return response;
      }
      const upstreamReader = response.body.getReader();
      reader = upstreamReader;
      const decoder = new TextDecoder();
      let tail = "";
      // Only a stream that ends settles its hold; an abort or read failure
      // leaves it as it was.
      const settleStream = () => {
        // A cancelled read can resolve as done; it is not a clean end.
        if (!streamed || controller.signal.aborted) return;
        tail += decoder.decode();
        const error = terminalStreamError(tail);
        if (error === undefined) return;
        const now = Date.now();
        try {
          if (credit)
            this.noteCredit(
              error === null ? 200 : undefined,
              error ?? "",
              now,
              epoch,
              provider,
            );
          else {
            const refusal =
              error === null ? null : paidFundingRefusal(error, now);
            this.noteFundingResponse(
              PAID_BUCKET,
              error === null ? 200 : undefined,
              error ?? "",
              now,
              epoch,
              refusal?.kind === "gateway_balance_empty" ? refusal : null,
            );
          }
        } catch (error) {
          // SILENT: the answer already reached the caller; a hold left as it was
          // is probed again next window.
          reportServerError(error, {
            operation: "gateway_egress.settle_stream",
          });
        }
      };
      const body = new ReadableStream<Uint8Array>({
        async pull(stream) {
          try {
            const next = await upstreamReader.read();
            if (next.done) {
              settleStream();
              await finish(response.status, null);
              stream.close();
            } else {
              if (streamed)
                tail = (
                  tail + decoder.decode(next.value, { stream: true })
                ).slice(-STREAM_TAIL_CHARS);
              stream.enqueue(next.value);
            }
          } catch (error) {
            await finish(response.status, null);
            stream.error(error);
          }
        },
        async cancel(reason) {
          controller.abort(reason);
          try {
            await upstreamReader.cancel(reason);
          } finally {
            await finish(response.status, null);
          }
        },
      });
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (error) {
      await finish(0, null);
      throw error;
    }
  }
}
