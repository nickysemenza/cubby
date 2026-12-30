import {
  bindings,
  defineConfig,
  defineWorker,
  exports,
  triggers,
  type WorkerConfig,
} from "cf/config";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { resolveDevProfile } from "./tooling/dev-services/dev-profile.ts";
import { localWorker } from "./tooling/dev/config.ts";

// Read shared data as bytes: importing runtime modules here makes Cloudflare's
// Vite plugin deny them to the Worker module loader. The Run page's limits
// catalog imports the same file.
const backgroundQueueConsumer = z
  .object({
    maxBatchSize: z.number().int().positive(),
    maxBatchTimeout: z.number().int().nonnegative(),
    maxConcurrency: z.number().int().positive(),
    maxRetries: z.number().int().nonnegative(),
  })
  .parse(
    JSON.parse(
      readFileSync(
        new URL(
          "./src/server/worker/background-queue-consumer.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ),
  );

// Read identity bytes rather than importing the runtime module: config imports
// are denied by the Cloudflare Vite plugin's Worker loader.
const workerIdentity: typeof import("./worker-identity.json") = JSON.parse(
  readFileSync(new URL("./worker-identity.json", import.meta.url), "utf8"),
);
const identityName = <T extends object>(record: T) => {
  const names = Object.keys(record);
  const name = names[0];
  if (names.length !== 1 || name === undefined)
    throw new Error("Worker identity must contain exactly one name");
  return name;
};
const workerQueueNames = {
  background: identityName(workerIdentity.queues.background),
  backgroundDlq: identityName(workerIdentity.queues.backgroundDlq),
  telemetry: identityName(workerIdentity.queues.telemetry),
};
const workerCronSchedules = {
  mailCheck: identityName(workerIdentity.crons.mailCheck),
};
const mediaBucketName = "cubby-media";
const secretsStoreId = "8cda2c64bc934e8089ef63b295c9a945";
const webWorkerName = "cubby";
const backgroundWorkerName = "cubby-background";

// Runtime settings shared by the public web Worker (`cubby`) and the placed
// background/MCP Worker (`cubby-background`), both built from the same bundle.
const sharedWorkerRuntime = {
  compatibilityDate: "2026-09-19",
  compatibilityFlags: [
    "nodejs_compat",
    "enable_request_signal",
    // A client that disconnects also cancels the MCP request forwarded for it.
    "request_signal_passthrough",
  ],
  entrypoint: "src/server/worker/cf-server.ts",
  // The custom domain on `cubby` is the only production origin.
  workersDev: false,
  previewUrls: false,
  // Sequential Hyperdrive reads run near the database; Smart Placement regressed them.
  placement: {
    region: "aws:us-west-2",
  },
  limits: {
    cpuMs: 45000,
    subrequests: 4_000_000,
  },
  observability: {
    enabled: true,
    headSamplingRate: 1,
    logs: {
      enabled: true,
      headSamplingRate: 1,
      persist: true,
      invocationLogs: true,
      destinations: ["grafana-logs"],
    },
    traces: {
      enabled: true,
      persist: true,
      headSamplingRate: 0.05,
      destinations: ["grafana-traces"],
    },
    issues: {
      enabled: true,
    },
  },
} satisfies Partial<WorkerConfig>;

// Shared Secrets Store bindings, release identity secrets, plain vars, and data
// bindings across both Workers. All Durable Objects stay hosted on `cubby`.
const sharedWorkerEnv = {
  // Account-level values any Cubby Worker can bind; `store-secrets.ts` reads them.
  AUTH_SECRET: bindings.secretsStoreSecret({
    storeId: secretsStoreId,
    secretName: "cubby_auth_secret",
  }),
  // Runs AI Gateway and Workers AI, and queries Analytics Engine.
  CLOUDFLARE_TOKEN: bindings.secretsStoreSecret({
    storeId: secretsStoreId,
    secretName: "cubby_cloudflare_token",
  }),
  GOOGLE_SECRET: bindings.secretsStoreSecret({
    storeId: secretsStoreId,
    secretName: "cubby_google_client_secret",
  }),
  APNS_KEY: bindings.secretsStoreSecret({
    storeId: secretsStoreId,
    secretName: "cubby_apns_key_id",
  }),
  APNS_TEAM: bindings.secretsStoreSecret({
    storeId: secretsStoreId,
    secretName: "cubby_apns_team_id",
  }),
  APNS_SIGNING_KEY: bindings.secretsStoreSecret({
    storeId: secretsStoreId,
    secretName: "cubby_apns_private_key",
  }),
  // The helper that looks up missing Product manuals.
  MANUAL_RUNNER_TOKEN: bindings.secretsStoreSecret({
    storeId: secretsStoreId,
    secretName: "cubby_public_manual_runner_token",
  }),
  MANUAL_CATALOG_BASE: bindings.secretsStoreSecret({
    storeId: secretsStoreId,
    secretName: "cubby_public_manual_catalog_base",
  }),
  MANUAL_CATALOG_KEY: bindings.secretsStoreSecret({
    storeId: secretsStoreId,
    secretName: "cubby_public_manual_catalog_key",
  }),
  // Release identity: deploy uploads these with each Worker version
  // (`cf deploy --secrets-file`), so the build output stays commit-free.
  CUBBY_SOURCE_COMMIT: bindings.secret(),
  CUBBY_SOURCE_BRANCH: bindings.secret(),
  CUBBY_SOURCE_DATE: bindings.secret(),

  NODE_ENV: bindings.text("production"),
  ALLOW_SIGNUP: bindings.text("false"),
  E2E_AUTH_TEST_MODE: bindings.text("false"),
  APP_ORIGIN: bindings.text("https://cubby.nickysemenza.com"),
  R2_BUCKET_NAME: bindings.text(mediaBucketName),
  R2_PUBLIC_URL: bindings.text("https://cubby-media.nickysemenza.com"),
  R2_KEY_PREFIX: bindings.text("cubby"),
  CAPTURE_CORPUS: bindings.artifacts({ namespace: "cubby-capture-dev" }),
  MEDIA_BUCKET: bindings.r2({
    name: mediaBucketName,
  }),
  GOOGLE_CLIENT_ID: bindings.text(
    "183601884678-9rddrge4anct24rnbvqb5jm5q9fb8oqg.apps.googleusercontent.com",
  ),
  USDA_ACTIVE_RELEASE: bindings.text("2026-04"),
  HYPERDRIVE: bindings.hyperdrive({
    id: "adc9757dfffd45bc94d5c2a66b2ad410",
  }),
  HYPERDRIVE_STRONG_STATEMENT_TIMEOUT_MS: bindings.text("30000"),
  HYPERDRIVE_CACHED: bindings.hyperdrive({
    id: "427dd7a2876c4dccbe056d37fa7374ff",
  }),
  HYPERDRIVE_CACHED_STATEMENT_TIMEOUT_MS: bindings.text("30000"),
  HYPERDRIVE_BACKGROUND: bindings.hyperdrive({
    id: "ae175626356f4317bdfd88f2ce1faa8f",
  }),
  USDA_RELEASES: bindings.r2({
    name: "cubby-usda-releases",
  }),
  VECTORIZE: bindings.vectorize({
    name: "cubby-embeddinggemma-2-512",
  }),
  DOCS_SEARCH: bindings.aiSearch({
    name: "cubby-documents",
  }),
  BACKGROUND_QUEUE: bindings.queue({
    name: workerQueueNames.background,
  }),
  TELEMETRY_QUEUE: bindings.queue({
    name: workerQueueNames.telemetry,
  }),
  TELEMETRY: bindings.analyticsEngineDataset({
    name: "cubby_telemetry",
  }),
  AI_GATEWAY_EGRESS: bindings.durableObject({
    worker: webWorkerName,
    exportName: "AiGatewayEgressDurableObject",
  }),
  DB_FRESHNESS: bindings.durableObject({
    worker: webWorkerName,
    exportName: "DatabaseFreshnessDurableObject",
  }),
  CALENDAR_FEED: bindings.durableObject({
    worker: webWorkerName,
    exportName: "CalendarFeedDurableObject",
  }),
  IMAGE_PROCESSING: bindings.durableObject({
    worker: webWorkerName,
    exportName: "ImageProcessingDurableObject",
  }),
  AI_RESPONSE_CACHE: bindings.durableObject({
    worker: webWorkerName,
    exportName: "AiResponseCacheDurableObject",
  }),
  CHATGPT_PLAN: bindings.durableObject({
    worker: webWorkerName,
    exportName: "ChatGptPlanDurableObject",
  }),
  EXTERNAL_ACCOUNT: bindings.durableObject({
    worker: webWorkerName,
    exportName: "ExternalAccountDurableObject",
  }),
  PURCHASE_IMPORT_RUN: bindings.durableObject({
    worker: webWorkerName,
    exportName: "PurchaseImportRunAgent",
  }),
  USDA_RELEASE: bindings.durableObject({
    worker: webWorkerName,
    exportName: "UsdaReleaseDurableObject",
  }),
  CRON_GATE: bindings.durableObject({
    worker: webWorkerName,
    exportName: "CronGateDurableObject",
  }),
  WEB_FETCH_EGRESS: bindings.durableObject({
    worker: webWorkerName,
    exportName: "WebFetchEgressDurableObject",
  }),

  AI: bindings.ai({}),
  IMAGES: bindings.images({}),
  BROWSER: bindings.browser({}),
  LOADER: bindings.workerLoader(),
  OTLP: bindings.otlp(),
  CF_VERSION_METADATA: bindings.versionMetadata(),
};

// Existing names and lifecycle tombstones preserve stored Durable Object namespaces.
export const productionWorker = defineWorker({
  ...sharedWorkerRuntime,
  name: webWorkerName,
  assets: {
    htmlHandling: "none",
  },
  domains: ["cubby.nickysemenza.com"],
  // Background delivery wakes durable Jobs; other queues own their payloads.
  // The hourly tick checks for an owed daytime mail check or maintenance launch.
  triggers: [
    triggers.scheduled({
      schedule: workerCronSchedules.mailCheck,
    }),

    triggers.queue({
      ...backgroundQueueConsumer,
      name: workerQueueNames.background,
      deadLetterQueue: workerQueueNames.backgroundDlq,
    }),
    triggers.queue({
      maxBatchSize: 10,
      maxBatchTimeout: 0,
      maxConcurrency: 1,
      maxRetries: 1,
      name: workerQueueNames.backgroundDlq,
    }),
    triggers.queue({
      maxBatchSize: 100,
      maxBatchTimeout: 5,
      maxConcurrency: 1,
      maxRetries: 3,
      name: workerQueueNames.telemetry,
    }),
  ],
  env: {
    ...sharedWorkerEnv,
    CUBBY_WORKER_NAME: bindings.text(webWorkerName),
    // Set to "false" to serve `/api/mcp` on `cubby` instead.
    FORWARD_MCP_TO_BACKGROUND: bindings.text("true"),
    // Placed background events and MCP requests run on `cubby-background`.
    BACKGROUND_WORKER: bindings.worker({ worker: backgroundWorkerName }),
  },
  exports: {
    DurableObjectSql: exports.worker(),
    // Runs a coordinator's Cubby calls outside its Durable Object (ctx.exports).
    PurchaseRunServices: exports.worker(),
    // Retired: its storage held only wake deadlines and event history.
    JobSchedulerDurableObject: exports.durableObject({ state: "deleted" }),
    AiGatewayEgressDurableObject: exports.durableObject({
      storage: "sqlite",
    }),
    UsdaReleaseDurableObject: exports.durableObject({
      storage: "sqlite",
    }),
    DatabaseFreshnessDurableObject: exports.durableObject({
      storage: "sqlite",
    }),
    CalendarFeedDurableObject: exports.durableObject({
      storage: "sqlite",
    }),
    ImageProcessingDurableObject: exports.durableObject({
      storage: "sqlite",
    }),
    AiResponseCacheDurableObject: exports.durableObject({
      storage: "sqlite",
    }),
    WebFetchEgressDurableObject: exports.durableObject({
      storage: "sqlite",
    }),
    ChatGptPlanDurableObject: exports.durableObject({
      storage: "sqlite",
    }),
    // Retired: Shop accounts moved to ExternalAccountDurableObject
    // (`shop:<ledgerPartyId>`); members connect Shop once more.
    ShopAccountDurableObject: exports.durableObject({ state: "deleted" }),
    ExternalAccountDurableObject: exports.durableObject({
      storage: "sqlite",
    }),
    PurchaseImportRunAgent: exports.durableObject({
      storage: "sqlite",
    }),
    HouseholdMachineryDurableObject: exports.durableObject({
      state: "deleted",
    }),
    ProviderGateDurableObject: exports.durableObject({
      state: "deleted",
    }),
    RunDurableObject: exports.durableObject({
      state: "deleted",
    }),
    CronGateDurableObject: exports.durableObject({
      storage: "sqlite",
    }),
    CoordinatorGateDurableObject: exports.durableObject({ state: "deleted" }),
  },
});

// Internal Worker for placed background events (`/__internal/background`) and
// forwarded MCP requests (`/api/mcp`). Reuses the compiled `cubby` bundle,
// owns zero Durable Objects or migrations, and omits `BACKGROUND_WORKER` so
// requests reaching it always terminate here.
export const backgroundWorker = defineWorker({
  ...sharedWorkerRuntime,
  name: backgroundWorkerName,
  env: {
    ...sharedWorkerEnv,
    CUBBY_WORKER_NAME: bindings.text(backgroundWorkerName),
    FORWARD_MCP_TO_BACKGROUND: bindings.text("false"),
  },
  exports: {
    // Runs a coordinator's Cubby calls outside its Durable Object (ctx.exports).
    PurchaseRunServices: exports.worker(),
  },
});

export default defineConfig(({ mode }) => ({
  // Nicky Main; every cf command in this package targets it.
  accountId: "9f10f078d35d86c78dedece2300a6b88",
  worker:
    mode === "development" || process.env.CUBBY_DEV_PREVIEW_BUILD === "true"
      ? localWorker(
          productionWorker,
          resolveDevProfile(fileURLToPath(new URL("../..", import.meta.url))),
        )
      : productionWorker,
}));
