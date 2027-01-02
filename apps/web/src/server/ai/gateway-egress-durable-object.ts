import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  fundingRefusalSource,
  type FundingRefusalSource,
} from "@cubby/schemas/mail-import-settings";
import type { ProviderGateState } from "@cubby/schemas/provider-gate";
import {
  AI_FUNDING_SOURCES,
  CREDIT_SOURCE_IDS,
  creditProvider,
} from "@cubby/schemas/values/ai/funding";
import { mapRecord } from "@cubby/schemas/values/record";
import {
  and,
  count,
  eq,
  gt,
  inArray,
  lt,
  lte,
  max,
  min,
  sql,
} from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";

import { retryAfterMs } from "~/lib/retry";
import { aiBudgetWindow } from "~/server/ai/budget-window";
import {
  classifyFundingRefusal,
  fundingRefusalStatus,
  readFundingErrorBody,
  type FundingRefusal,
} from "~/server/ai/funding-refusal";
import {
  GATEWAY_EGRESS_LIMITS,
  isByokJevEndpoint,
  gatewayEgressInput,
  type GatewayAdmission,
  type GatewayPriority,
  type FundingRefusals,
} from "~/server/ai/gateway-egress-contract";
import { aiGatewayId, CF_ACCOUNT_ID } from "~/server/ai/gateway-metadata";
import {
  creditRefusedResponse,
  isGatewayEventStream,
  subscriberCreditSource,
  runProviderGateway,
  terminalStreamError,
  workersAiModel,
  workersAiRunRequest,
} from "~/server/ai/gateway-request";
import { SqlDurableObject } from "~/server/durable-sql-object";
import { reportServerError } from "~/server/errors/report-error";
import { withStoreSecrets } from "~/server/store-secrets";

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
  interactiveRequestsPerWindowReserve: INTERACTIVE_REQUESTS_PER_WINDOW_RESERVE,
  interactiveMaxInFlightReserve: INTERACTIVE_MAX_IN_FLIGHT_RESERVE,
  requestDeadlineMs: REQUEST_DEADLINE_MS,
} = GATEWAY_EGRESS_LIMITS;

const TYPESAFE_BUCKET = "byok:typesafe";
const WORKERS_AI_BUCKET = "workers-ai";
const creditBucket = (provider: string) => `subscriber-credit:${provider}`;
const CREDIT_BUCKETS = mapRecord(CREDIT_SOURCE_IDS, (id) =>
  creditBucket(creditProvider(id)),
);
const isCreditBucket = (bucket: string) =>
  Object.values(CREDIT_BUCKETS).includes(bucket);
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

/** One identity per gateway; subscription requests never enter this object. */
export class AiGatewayEgressDurableObject extends SqlDurableObject {
  private readonly db;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { paramsInErrors: true });
    void ctx.blockConcurrencyWhile(() => initializeGatewayEgress(ctx.storage));
  }

  private creditEpoch(bucket: string) {
    return (
      this.db
        .select({ epoch: creditEpochs.epoch })
        .from(creditEpochs)
        .where(eq(creditEpochs.bucket, bucket))
        .get()?.epoch ?? 0
    );
  }

  private bumpCreditEpoch(bucket: string) {
    this.db
      .insert(creditEpochs)
      .values({ bucket, epoch: 1 })
      .onConflictDoUpdate({
        target: creditEpochs.bucket,
        set: { epoch: sql`${creditEpochs.epoch} + 1` },
      })
      .run();
  }

  private activeCreditRefusal(now: number, bucket: string) {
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

  async fundingRefusals(now = Date.now()): Promise<FundingRefusals> {
    const active = this.db
      .select()
      .from(creditRefusals)
      .where(gt(creditRefusals.untilMs, now))
      .all();
    const rows = new Map(active.map((row) => [row.bucket, row]));
    return mapRecord(fundingRefusalSource.options, (source) => {
      const row = rows.get(CREDIT_BUCKETS[source]);
      return row ? { until: row.untilMs, reason: row.reason } : null;
    });
  }

  /** Retry one source now, or every source without one. */
  async resetFundingRefusal(source?: FundingRefusalSource) {
    const buckets = source
      ? [CREDIT_BUCKETS[source]]
      : Object.values(CREDIT_BUCKETS);
    for (const bucket of buckets) {
      this.clearCreditRefusal(bucket);
      this.bumpCreditEpoch(bucket);
    }
  }

  async providerGateState(now = Date.now()): Promise<ProviderGateState> {
    const activeRefusals = this.db
      .select()
      .from(creditRefusals)
      .where(
        and(
          gt(creditRefusals.untilMs, now),
          inArray(creditRefusals.bucket, Object.values(CREDIT_BUCKETS)),
        ),
      )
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

  private clearCreditRefusal(bucket: string) {
    this.db
      .delete(creditRefusals)
      .where(eq(creditRefusals.bucket, bucket))
      .run();
  }

  /** Settle a funded response only against the refusal epoch it was admitted under. */
  async noteFundingResponse(
    source: FundingRefusalSource,
    status: number | undefined,
    body: string,
    now = Date.now(),
    epoch?: number,
    privatePayload?: boolean,
  ) {
    const bucket = CREDIT_BUCKETS[source];
    const currentEpoch = this.creditEpoch(bucket);
    if (epoch !== undefined && epoch !== currentEpoch) return;
    if (status !== undefined && status >= 200 && status < 300)
      return this.clearCreditRefusal(bucket);
    const refusal = classifyFundingRefusal(
      { status, text: body, funding: AI_FUNDING_SOURCES[source].funding },
      now,
    );
    if (!refusal) return;
    const reason = !privatePayload ? body : "Provider credit is unavailable.";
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
   * `refusalBucket` is the credit funding refusal bucket that gates this
   * admission, if any. Interactive callers draw from dedicated headroom above
   * the background concurrency/window caps while still honoring all funding
   * refusals and provider 429 cooldowns.
   */
  async admit(
    bucket: string,
    now = Date.now(),
    refusalBucket: string | undefined = isCreditBucket(bucket)
      ? bucket
      : undefined,
    priority: GatewayPriority = "background",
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
    if (bucket === WORKERS_AI_BUCKET) {
      const interactive = priority === "interactive";
      const maxInFlight =
        UNIFIED_MAX_IN_FLIGHT +
        (interactive ? INTERACTIVE_MAX_IN_FLIGHT_RESERVE : 0);
      const maxStarts =
        REQUESTS_PER_WINDOW +
        (interactive ? INTERACTIVE_REQUESTS_PER_WINDOW_RESERVE : 0);
      const active = this.db
        .select({ count: count(), earliest: min(permits.deadline) })
        .from(permits)
        .where(eq(permits.bucket, bucket))
        .get()!;
      if (active.count >= maxInFlight)
        return {
          kind: "wait",
          until: Math.min(active.earliest ?? now, now + 1_000),
        };
      const recent = this.db
        .select({ count: count(), earliest: min(starts.started) })
        .from(starts)
        .where(eq(starts.bucket, bucket))
        .get()!;
      if (recent.count >= maxStarts)
        return { kind: "wait", until: (recent.earliest ?? now) + WINDOW_MS };
    }
    const token = crypto.randomUUID();
    // Spent only once admitted, so a capacity wait cannot use up the probe.
    if (probing && refusalBucket)
      this.db
        .update(creditRefusals)
        .set({ probeWindow: windowStart(now) })
        .where(eq(creditRefusals.bucket, refusalBucket))
        .run();
    if (bucket === WORKERS_AI_BUCKET)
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
      this.db
        .insert(cooldowns)
        .values({
          bucket: permit.bucket,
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
    // Workers AI's allowance resets at 00:00 UTC. Retain yesterday alongside
    // today so claims racing UTC midnight or retrying yesterday's events are
    // not pruned mid-flight; prune only days older than yesterday.
    const cutoff = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const microNeurons = Math.max(
      0,
      Math.round(neurons * MICRO_NEURONS_PER_NEURON),
    );
    this.db
      .delete(workersAiDailyNeuronClaims)
      .where(lt(workersAiDailyNeuronClaims.day, cutoff))
      .run();
    this.db
      .delete(workersAiDailyNeurons)
      .where(lt(workersAiDailyNeurons.day, cutoff))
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

  /** Read `day`'s (UTC `YYYY-MM-DD`) claimed Workers AI neurons without mutating the ledger. */
  async workersAiDailyNeurons(day: string) {
    const microNeurons =
      this.db
        .select({ microNeurons: workersAiDailyNeurons.microNeurons })
        .from(workersAiDailyNeurons)
        .where(eq(workersAiDailyNeurons.day, day))
        .get()?.microNeurons ?? 0;
    return { day, neurons: microNeurons / MICRO_NEURONS_PER_NEURON };
  }

  async fetch(request: Request): Promise<Response> {
    const input = gatewayEgressInput.parse(await request.json());
    const { AI_GATEWAY_API_KEY: gatewayToken } = await withStoreSecrets(
      this.env,
    );
    const byokJev = isByokJevEndpoint(input.provider, input.endpoint);
    // Preserve configuration refusals across the Durable Object boundary so
    // callers and queues do not mistake them for transient transport failures.
    if (byokJev && !gatewayToken)
      return new Response("Jev BYOK requires gateway authentication", {
        status: 401,
      });
    const credit = subscriberCreditSource(
      input.provider,
      new Headers(input.headers),
    );
    // Preserve the configuration refusal across the Durable Object boundary.
    // A thrown error here looks like a transient transport failure to the queue.
    if (credit && !gatewayToken)
      return new Response("Subscriber credit requires gateway authentication", {
        status: 401,
      });
    if (!credit && input.provider !== "workers-ai")
      return Response.json(
        {
          error: {
            message:
              "Third-party AI requests require an included provider credit BYOK route; Unified Billing is disabled.",
          },
        },
        { status: 400 },
      );
    const source = credit;
    const refusalBucket = source && CREDIT_BUCKETS[source];
    const priority: GatewayPriority = input.controls.priority ?? "background";
    const admitStartedAt = performance.now();
    const admitted = await this.admit(
      byokJev
        ? TYPESAFE_BUCKET
        : credit
          ? CREDIT_BUCKETS[credit]
          : WORKERS_AI_BUCKET,
      Date.now(),
      refusalBucket,
      priority,
    );
    const admitMs = Math.round(performance.now() - admitStartedAt);
    if (admitted.kind === "refused") {
      if (!credit)
        throw new Error("Unexpected funding refusal on non-credit route");
      return creditRefusedResponse(
        admitted,
        AI_FUNDING_SOURCES[credit].funding,
      );
    }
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
            "x-cubby-egress-admit-ms": String(admitMs),
            "x-cubby-egress-priority": priority,
          },
        },
      );
    const { token, epoch } = admitted;
    const settleFunding = async (status: number | undefined, body = "") => {
      if (source)
        await this.noteFundingResponse(
          source,
          status,
          body,
          Date.now(),
          epoch,
          input.controls.privatePayload,
        );
    };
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
    let downstream: ReadableStreamDefaultController<Uint8Array> | undefined;
    controller.signal.addEventListener(
      "abort",
      () => {
        const reason = controller.signal.reason;
        downstream?.error(reason);
        void reader?.cancel(reason).catch(() => {
          // SILENT: the downstream already has the abort reason.
        });
        this.ctx.waitUntil(finish(0, null));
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
      if (provider !== "workers-ai" && !gatewayToken)
        throw new Error(
          "Third-party AI requires the AI Gateway token for gateway authentication",
        );
      const byokRequest = byokJev
        ? workersAiRunRequest({
            accountId: CF_ACCOUNT_ID,
            token: gatewayToken,
            model: workersAiModel(endpoint),
            input: query,
            gateway: { id: gatewayId, ...controls },
            signal: controller.signal,
          })
        : null;
      // Require stored TypeSafe credentials; never spend Unified Billing credits.
      byokRequest?.init.headers.set("cf-aig-no-wholesale", "true");
      // The shared transport preserves credit aliases over native BYOK routes.
      const providerStartedAt = performance.now();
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
              token: gatewayToken,
              request: outbound,
              controls,
            });
      const providerMs = Math.round(performance.now() - providerStartedAt);
      if (!(response instanceof Response))
        throw new Error("AI Gateway returned no raw Response");
      controller.signal.throwIfAborted();
      const withTimingHeaders = (sourceHeaders: Headers) => {
        const headers = new Headers(sourceHeaders);
        headers.set("x-cubby-egress-admit-ms", String(admitMs));
        headers.set("x-cubby-egress-provider-ms", String(providerMs));
        headers.set("x-cubby-egress-priority", priority);
        return headers;
      };
      // A stream can still end in a funding refusal after 2xx headers, so its
      // hold settles when it ends; any other 2xx is a complete answer.
      const streamed =
        response.ok &&
        source !== undefined &&
        isGatewayEventStream(response, query.stream === true);
      if (source && response.ok && !streamed)
        await settleFunding(response.status);
      if (
        source &&
        !response.ok &&
        fundingRefusalStatus(
          response.status,
          AI_FUNDING_SOURCES[source].funding,
        )
      ) {
        const text = await readFundingErrorBody(response);
        controller.signal.throwIfAborted();
        await settleFunding(response.status, text);
      }
      if (response.status === 429 || !response.body) {
        await finish(response.status, response.headers.get("retry-after"));
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: withTimingHeaders(response.headers),
        });
      }
      const upstreamReader = response.body.getReader();
      reader = upstreamReader;
      const decoder = new TextDecoder();
      let tail = "";
      let truncated = false;
      // Only a stream that ends settles its hold; an abort or read failure
      // leaves it as it was.
      const settleStream = async () => {
        // A cancelled read can resolve as done; it is not a clean end.
        if (!streamed || controller.signal.aborted) return;
        const error = terminalStreamError(tail + decoder.decode(), truncated);
        if (error === undefined) return;
        try {
          await settleFunding(error === null ? 200 : undefined, error ?? "");
        } catch (error) {
          // SILENT: the answer already reached the caller; the hold can be probed again.
          reportServerError(error, {
            operation: "gateway_egress.settle_stream",
          });
        }
      };
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          downstream = stream;
        },
        async pull(stream) {
          try {
            const next = await upstreamReader.read();
            controller.signal.throwIfAborted();
            if (next.done) {
              await settleStream();
              controller.signal.throwIfAborted();
              await finish(response.status, null);
              stream.close();
            } else {
              if (streamed) {
                const text =
                  tail + decoder.decode(next.value, { stream: true });
                truncated ||= text.length > STREAM_TAIL_CHARS;
                tail = text.slice(-STREAM_TAIL_CHARS);
              }
              stream.enqueue(next.value);
            }
          } catch (error) {
            await finish(0, null);
            stream.error(error);
          }
        },
        cancel(reason) {
          controller.abort(reason);
          return finish(0, null);
        },
      });
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: withTimingHeaders(response.headers),
      });
    } catch (error) {
      await finish(0, null);
      throw error;
    }
  }
}
