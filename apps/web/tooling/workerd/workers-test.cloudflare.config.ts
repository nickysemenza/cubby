import { bindings, defineConfig, defineWorker } from "cf/config";

const testWorker = defineWorker({
  name: "cubby-calendar-test",
  entrypoint: "./calendar-test-worker.ts",
  compatibilityDate: "2026-09-19",
  compatibilityFlags: ["nodejs_compat", "new_module_registry"],
  env: {
    BACKGROUND_QUEUE: bindings.queue({ name: "cubby-scheduler-test" }),
    // Hermetic Durable Object failures must not become production issues.
    SENTRY_ENVIRONMENT: bindings.text("test"),
    IMAGE_PROCESSING: bindings.durableObject({
      worker: "cubby-calendar-test",
      exportName: "ImageProcessingDurableObject",
    }),
    AI_GATEWAY_EGRESS: bindings.durableObject({
      worker: "cubby-calendar-test",
      exportName: "AiGatewayEgressDurableObject",
    }),
    DB_FRESHNESS: bindings.durableObject({
      worker: "cubby-calendar-test",
      exportName: "DatabaseFreshnessDurableObject",
    }),
    CALENDAR_FEED: bindings.durableObject({
      worker: "cubby-calendar-test",
      exportName: "CalendarFeedDurableObject",
    }),
    AI_RESPONSE_CACHE: bindings.durableObject({
      worker: "cubby-calendar-test",
      exportName: "AiResponseCacheDurableObject",
    }),
    CHATGPT_PLAN: bindings.durableObject({
      worker: "cubby-calendar-test",
      exportName: "ChatGptPlanDurableObject",
    }),
    EXTERNAL_ACCOUNT: bindings.durableObject({
      worker: "cubby-calendar-test",
      exportName: "ExternalAccountDurableObject",
    }),
    USDA_RELEASE: bindings.durableObject({
      worker: "cubby-calendar-test",
      exportName: "UsdaReleaseDurableObject",
    }),
    USDA_RELEASES: bindings.r2({ name: "cubby-usda-releases-test" }),
    MEDIA_BUCKET: bindings.r2({ name: "cubby-media-test" }),
    ARCHIVE_BUCKET: bindings.r2({ name: "cubby-archive-test" }),
    // The agent host's import graph reaches the app's process-env schema,
    // whose R2 and auth secrets this hermetic worker never uses.
    SKIP_ENV_VALIDATION: bindings.text("1"),
    // The test module runner initializes the Node database adapter lazily.
    DATABASE_URL: bindings.text("postgres://unused@127.0.0.1:1/unused"),
    // Repair module initialization only needs a syntactically valid origin.
    R2_PUBLIC_URL: bindings.text("https://media.example.test"),
    PURCHASE_IMPORT_RUN: bindings.durableObject({
      worker: "cubby-calendar-test",
      exportName: "PurchaseImportRunAgent",
    }),
    CRON_GATE: bindings.durableObject({
      worker: "cubby-calendar-test",
      exportName: "CronGateDurableObject",
    }),
    WEB_FETCH_EGRESS: bindings.durableObject({
      worker: "cubby-calendar-test",
      exportName: "WebFetchEgressDurableObject",
    }),
    LOADER: bindings.workerLoader(),
  },
  exports: {
    ImageProcessingDurableObject: { type: "durable-object", storage: "sqlite" },
    AiGatewayEgressDurableObject: { type: "durable-object", storage: "sqlite" },
    DatabaseFreshnessDurableObject: {
      type: "durable-object",
      storage: "sqlite",
    },
    CalendarFeedDurableObject: { type: "durable-object", storage: "sqlite" },
    AiResponseCacheDurableObject: { type: "durable-object", storage: "sqlite" },
    ChatGptPlanDurableObject: { type: "durable-object", storage: "sqlite" },
    ExternalAccountDurableObject: {
      type: "durable-object",
      storage: "sqlite",
    },
    UsdaReleaseDurableObject: { type: "durable-object", storage: "sqlite" },
    PurchaseImportRunAgent: { type: "durable-object", storage: "sqlite" },
    CronGateDurableObject: { type: "durable-object", storage: "sqlite" },
    WebFetchEgressDurableObject: {
      type: "durable-object",
      storage: "sqlite",
    },
  },
});

export default defineConfig({ worker: testWorker });
