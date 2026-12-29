import { AsyncLocalStorage } from "node:async_hooks";

import type { RuntimeInfo } from "@cubby/schemas/maintenance";

import { HOUSEHOLD_TIMEZONE, quietHoursEnd } from "~/lib/household-date";
import { CUBBY_AI_GATEWAY_ID } from "~/server/ai/gateway-metadata";
import { withoutInteractiveReadBudget } from "~/server/db/interactive-read-budget";
import { withStoreSecrets } from "~/server/store-secrets";

import type { VectorizeIndexBinding } from "./generic/embedding/service/semantic/vector-store";
import type { TelemetryQueueProducer } from "./observability/telemetry-queue-types";
import type { BackgroundQueueProducer } from "./workflows/background-queue-types";

interface WaitUntilContext {
  waitUntil(promise: Promise<unknown>): void;
  origin?: string;
}

type TrackedExecutionContext = WaitUntilContext & {
  /** Work registered through this request's `waitUntil`, until it settles. */
  readonly pending: Set<Promise<unknown>>;
  readonly untracked: (task: Promise<unknown>) => void;
};

/**
 * Execution context belongs to one request. A module-level one would be overwritten by
 * whichever request landed last in the isolate, and calling waitUntil on a
 * context whose request already settled throws.
 */
const executionCtxStore = new AsyncLocalStorage<TrackedExecutionContext>();

export const runWithExecutionCtx = <T>(
  ctx: WaitUntilContext,
  fn: () => Promise<T>,
  origin?: string,
): Promise<T> => {
  const pending = new Set<Promise<unknown>>();
  return executionCtxStore.run(
    {
      pending,
      origin,
      untracked: (task) => ctx.waitUntil(task),
      waitUntil: (task) => {
        // The platform owns the task's own rejection; tracking only observes it.
        const tracked: Promise<void> = task
          .then(
            () => undefined,
            () => undefined,
          )
          .finally(() => pending.delete(tracked));
        pending.add(tracked);
        ctx.waitUntil(task);
      },
    },
    fn,
  );
};

/** Undefined outside a Worker fetch request, including queue/cron invocations. */
export const getExecutionCtx = (): WaitUntilContext | undefined =>
  executionCtxStore.getStore();

/**
 * Runs `work` after `ready` (when provided) and then every `waitUntil` task
 * the current request registered (including tasks those tasks registered)
 * settle, keeping the request alive for it. Returns false outside a Worker
 * execution context, or when neither `ready` nor any pending `waitUntil` task
 * exists so the caller can close its resources synchronously before returning.
 */
export const afterExecutionTasks = (
  ready: Promise<void> | undefined,
  work: () => Promise<void>,
): boolean => {
  const execution = executionCtxStore.getStore();
  if (!execution || (!ready && execution.pending.size === 0)) return false;
  execution.untracked(
    (async () => {
      if (ready) await ready;
      while (execution.pending.size)
        await Promise.allSettled(execution.pending);
      await work();
    })(),
  );
  return true;
};

/**
 * Best-effort work the response does not need: inside a Worker request it
 * runs past the response; elsewhere nothing keeps an un-awaited promise
 * alive, so the caller waits. `task` must catch and log its own failure.
 */
export const afterResponse = async (
  run: () => Promise<void>,
): Promise<void> => {
  const execution = getExecutionCtx();
  const task = withoutInteractiveReadBudget(run);
  if (execution) execution.waitUntil(task);
  else await task;
};

const environmentStore = new AsyncLocalStorage<Env>();
// Node test adapters can install a fallback. Production events and DO work use
// withCfEnv so concurrent invocations and binding updates cannot replace it.
let fallbackEnv: Env | undefined;
const currentEnv = (): Env | undefined =>
  environmentStore.getStore() ?? fallbackEnv;

export const withCfEnv = <T>(env: Env, run: () => Promise<T>): Promise<T> => {
  const resolved = withStoreSecrets(env);
  return resolved instanceof Promise
    ? resolved.then((ready) => environmentStore.run(ready, run))
    : environmentStore.run(resolved, run);
};

/** The deployed Worker version, recorded on each background execution. */
export const getWorkerVersion = (): string | null =>
  currentEnv()?.CF_VERSION_METADATA?.id ?? null;

/** Authentication reads binding values before constructing its cached instance. */
export const getAuthBindings = () => currentEnv();

export const setCfEnv = (env?: Env): void => {
  fallbackEnv = env;
};

/** True after the request has entered the Cloudflare Worker adapter. */
export const isCloudflareRuntime = (): boolean => currentEnv() !== undefined;

/**
 * The background queue producer (`env.BACKGROUND_QUEUE`) on local or deployed
 * Workers, or undefined outside the Worker adapter. The binding
 * is declared in cloudflare.config.ts; this accessor narrows it to the producer
 * surface shared by production and tests.
 */
export const getBackgroundQueue = (): BackgroundQueueProducer | undefined => {
  // SAFETY: native configuration infers Env bindings structurally;
  // this adapter narrows that generated queue binding to Cubby's owned port.
  return currentEnv()?.BACKGROUND_QUEUE as BackgroundQueueProducer | undefined;
};

/** The low-priority telemetry queue when configured in the Worker environment. */
export const getTelemetryQueue = (): TelemetryQueueProducer | undefined => {
  // SAFETY: native configuration infers Env bindings structurally;
  // this adapter narrows that generated queue binding to Cubby's owned port.
  return currentEnv()?.TELEMETRY_QUEUE as TelemetryQueueProducer | undefined;
};

/** Workers Analytics Engine dataset (`env.TELEMETRY`), absent outside Workers. */
export const getTelemetryDataset = () => currentEnv()?.TELEMETRY;

/** Cloudflare Agent Tracing OTLP sink (`env.OTLP`), absent in local dev/tests. */
export const getOtlpExporter = () => currentEnv()?.OTLP;

/** Cloudflare API token (`AI_GATEWAY_API_KEY`) used for Analytics Engine SQL reads. */
export const getCloudflareApiToken = (): string | undefined =>
  currentEnv()?.AI_GATEWAY_API_KEY ||
  process.env.AI_GATEWAY_API_KEY ||
  undefined;

/** Worker secrets are not part of the generated Wrangler Env type. */
export const getGmailOAuthCredentials = () => {
  const cfEnv = currentEnv();
  if (!cfEnv) return undefined;
  // SAFETY: Wrangler secrets are runtime Env fields absent from generated binding types.
  const google = cfEnv as Env & {
    GOOGLE_CLIENT_ID?: string;
    GOOGLE_CLIENT_SECRET?: string;
  };
  return {
    clientId: google.GOOGLE_CLIENT_ID,
    clientSecret: google.GOOGLE_CLIENT_SECRET,
  };
};

/**
 * APNs token-auth credentials for photo-run Live Activity pushes: the key id,
 * team id, and the `.p8` PKCS8 PEM. Absent outside a configured Worker.
 */
export const getApnsCredentials = () => {
  const cfEnv = currentEnv();
  if (!cfEnv) return undefined;
  // SAFETY: Wrangler secrets are runtime Env fields absent from generated binding types.
  const apns = cfEnv as Env & {
    APNS_KEY_ID?: string;
    APNS_TEAM_ID?: string;
    APNS_PRIVATE_KEY?: string;
  };
  if (!apns.APNS_KEY_ID || !apns.APNS_TEAM_ID || !apns.APNS_PRIVATE_KEY)
    return undefined;
  return {
    keyId: apns.APNS_KEY_ID,
    teamId: apns.APNS_TEAM_ID,
    privateKey: apns.APNS_PRIVATE_KEY,
  };
};

/** Origin-keyed durable calendar publishing state from the Worker environment. */
export const getCalendarFeedNamespace = () => currentEnv()?.CALENDAR_FEED;

/** The purchase agent's per-Run coordinators (`domains/purchase-import/server/operations/agent-host`). */
export const getPurchaseImportRunAgentNamespace = () =>
  currentEnv()?.PURCHASE_IMPORT_RUN;

/** One Run's coordinator. The first call for a name decides where it lives, so every caller asks for the database's region (ADR 0034). */
export const runCoordinator = (
  namespace: Env["PURCHASE_IMPORT_RUN"],
  agentId: string,
) => namespace.getByName(agentId, { locationHint: "wnam" });

/** USDA release Durable Objects and the active release name (`domains/usda-release/server`). */
export const getUsdaReleaseEnv = ():
  | Pick<Env, "USDA_RELEASE" | "USDA_ACTIVE_RELEASE">
  | undefined => currentEnv();

/** Connected native image workers share this transport; job authority stays in Postgres. */
export const getImageProcessingNamespace = () => currentEnv()?.IMAGE_PROCESSING;

/**
 * The optional Workers AI binding (`env.AI`) from the Worker environment. The
 * transport shim in `~/server/ai/gateway` runs Workers AI models on it
 * directly; third-party models use native provider passthrough.
 */
export const getAi = () => currentEnv()?.AI;

export const getCaptureCorpus = () => currentEnv()?.CAPTURE_CORPUS;

/**
 * The optional Cloudflare Browser Run binding (`env.BROWSER`) from the Worker
 * environment, used as a JS-rendering fallback when direct fetches are blocked
 * or return incomplete HTML.
 */
export const getBrowser = () => currentEnv()?.BROWSER;

/** The Cloudflare AI Search binding over R2 PDF documents (`cubby-documents`). */
export const getDocsSearch = () => currentEnv()?.DOCS_SEARCH;

/** The binding's Universal endpoint for Cubby's gateway (`env.AI.gateway("cubby")`). */
export const getAiGateway = (gatewayId: string = CUBBY_AI_GATEWAY_ID) =>
  currentEnv()?.AI?.gateway(gatewayId);

/**
 * The deterministic gateway peer that exists only in the workerd harness's
 * offline and purchase-agent profiles (`tooling/workerd/workerd-harness.ts`). It is deliberately
 * absent from cloudflare.config.ts, so a deployed Worker can never resolve it and
 * keeps the mandatory `env.AI` transport above.
 */
export const getTestAiGateway = (): { fetch: typeof fetch } | undefined => {
  // The optional extension describes only the harness-only service binding;
  // generated production bindings cannot supply it.
  const env:
    | (Env & { CUBBY_TEST_AI_GATEWAY?: { fetch: typeof fetch } })
    | undefined = currentEnv();
  return env?.CUBBY_TEST_AI_GATEWAY;
};

/**
 * The optional entity-vector index (`env.VECTORIZE`) from the Worker
 * environment. Narrowed to Cubby's owned surface because the inferred binding
 * uses the legacy `VectorizeIndex` class, which omits `queryById`.
 */
export const getVectorIndex = (): VectorizeIndexBinding | undefined => {
  // SAFETY: the generated binding is the v2 Vectorize index at runtime; this
  // adapter narrows it to the methods Cubby calls.
  return currentEnv()?.VECTORIZE as VectorizeIndexBinding | undefined;
};

export const getDatabaseFreshnessNamespace = () => currentEnv()?.DB_FRESHNESS;

/** Invocation work never competes for the interactive Hyperdrive origin pool. */
export const getBackgroundDatabaseConnectionString = () =>
  currentEnv()?.HYPERDRIVE_BACKGROUND?.connectionString;

export const getAiResponseCacheNamespace = () =>
  currentEnv()?.AI_RESPONSE_CACHE;
/** Per-member provider accounts (`shop:<ledgerPartyId>`, `parcel:<ledgerPartyId>`). */
export const getExternalAccountNamespace = () => currentEnv()?.EXTERNAL_ACCOUNT;
export const getChatGptPlanNamespace = () => currentEnv()?.CHATGPT_PLAN;
export const getCronGateNamespace = () => currentEnv()?.CRON_GATE;

export const getAiGatewayEgress = (gatewayId: string) =>
  currentEnv()?.AI_GATEWAY_EGRESS?.getByName(gatewayId);

/** The web-fetch telemetry and budget object; absent in unit tests. */
export const getWebFetchEgressNamespace = () => currentEnv()?.WEB_FETCH_EGRESS;

export const getAppOrigin = () => currentEnv()?.APP_ORIGIN;

/** Native R2 bucket binding for user media and documents (`env.MEDIA_BUCKET`). */
export const getMediaBucket = () => currentEnv()?.MEDIA_BUCKET;

/** Cloudflare Images transformation binding (`env.IMAGES`), absent in offline dev/tests. */
export const getImages = () => currentEnv()?.IMAGES;

/** Worker signing secret for stateless HMAC capabilities (R2 upload/download grants). */
export const getSigningSecret = (): string | undefined =>
  currentEnv()?.BETTER_AUTH_SECRET;

type SourceReleaseEnv = Partial<
  Pick<
    Env,
    | "CF_VERSION_METADATA"
    | "CUBBY_SOURCE_COMMIT"
    | "CUBBY_SOURCE_BRANCH"
    | "CUBBY_SOURCE_DATE"
  >
>;

/**
 * The deployed source, read from Worker values set at deploy time
 * (`.github/workflows/deploy.yaml`) or by local runtimes, never compiled into
 * the bundle, so one build serves every commit with identical content. Unset
 * outside a configured Worker: `unknown`, and no date.
 */
export const getSourceRelease = (
  env: SourceReleaseEnv | undefined = currentEnv(),
) => {
  const commit = env?.CUBBY_SOURCE_COMMIT || "unknown";
  return {
    commit,
    fullCommit: env?.CF_VERSION_METADATA?.tag || null,
    branch: env?.CUBBY_SOURCE_BRANCH || "unknown",
    date: env?.CUBBY_SOURCE_DATE || null,
    // Must equal the Sentry plugin's release name (vite.config.ts).
    sentryRelease: `cubby@${commit}`,
  };
};

/**
 * The live Worker's deployment, clock and binding presence, read only from
 * the in-memory environment: no database, no secret or connection string values.
 */
export const getRuntimeInfo = (
  env: Env | undefined = currentEnv(),
  now: Date = new Date(),
): RuntimeInfo => {
  const sourceRelease = getSourceRelease(env);
  const version = env?.CF_VERSION_METADATA;
  const quietUntil = quietHoursEnd(now);
  // Deploy writes git's offset form (`%cI`); the contract carries UTC instants.
  const commitDate = sourceRelease.date ? new Date(sourceRelease.date) : null;
  return {
    release: {
      commit: sourceRelease.commit,
      fullCommit: sourceRelease.fullCommit,
      branch: sourceRelease.branch,
      commitDate:
        commitDate && !Number.isNaN(commitDate.getTime())
          ? commitDate.toISOString()
          : null,
      sentryRelease: sourceRelease.sentryRelease,
    },
    worker: {
      runtime: env ? "cloudflare" : "node",
      environment: env?.NODE_ENV || process.env.NODE_ENV || "unknown",
      versionId: version?.id || null,
      deployedAt: version?.timestamp || null,
      appOrigin: env?.APP_ORIGIN || null,
      usdaActiveRelease: env?.USDA_ACTIVE_RELEASE || null,
    },
    clock: {
      serverTime: now.toISOString(),
      timezone: HOUSEHOLD_TIMEZONE,
      quietHoursActive: quietUntil !== null,
      quietHoursUntil: quietUntil?.toISOString() ?? null,
    },
    bindings: {
      ai: Boolean(env?.AI),
      vectorize: Boolean(env?.VECTORIZE),
      docsSearch: Boolean(env?.DOCS_SEARCH),
      browser: Boolean(env?.BROWSER),
      backgroundQueue: Boolean(env?.BACKGROUND_QUEUE),
      telemetryQueue: Boolean(env?.TELEMETRY_QUEUE),
      telemetry: Boolean(env?.TELEMETRY),
      externalAccount: Boolean(env?.EXTERNAL_ACCOUNT),
      cronGate: Boolean(env?.CRON_GATE),
      usdaRelease: Boolean(env?.USDA_RELEASE),
      mediaBucket: Boolean(env?.MEDIA_BUCKET),
      images: Boolean(env?.IMAGES),
    },
  };
};

/** Host-only access for constructing the narrowed purchase dispatch services. */
export const getCoordinatorHostEnv = () => currentEnv();
