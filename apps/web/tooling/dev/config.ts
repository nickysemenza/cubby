import { bindings, defineWorker, triggers, type WorkerConfig } from "cf/config";
import { readFileSync } from "node:fs";
import type { DevProfile } from "../dev-services/dev-profile.ts";

/** Reuse binding declarations, with checkout-local targets and no production triggers. */
export function localWorker(production: WorkerConfig, profile: DevProfile) {
  // Read bytes so runtime metadata stays outside the config dependency denylist.
  const identity: typeof import("../../worker-identity.json") = JSON.parse(
    readFileSync(
      new URL("../../worker-identity.json", import.meta.url),
      "utf8",
    ),
  );
  const queueIdentities = identity.queues;
  const name = `cubby-dev-${profile.id}`;
  const localQueueNames = new Map<string, string>();
  const localQueue = (identity: Record<string, string>) => {
    const entries = Object.entries(identity);
    const entry = entries[0];
    if (entries.length !== 1 || !entry)
      throw new Error("Worker queue identity must contain exactly one name");
    const localName = `${name}-${entry[1]}`;
    localQueueNames.set(entry[0], localName);
    return localName;
  };
  const queues = {
    background: localQueue(queueIdentities.background),
    backgroundDlq: localQueue(queueIdentities.backgroundDlq),
    telemetry: localQueue(queueIdentities.telemetry),
  };
  const env = { ...production.env };
  for (const key of [
    "AI",
    "IMAGES",
    "BROWSER",
    "VECTORIZE",
    "OTLP",
    "HYPERDRIVE",
    "HYPERDRIVE_CACHED",
    "HYPERDRIVE_BACKGROUND",
    "BACKGROUND_WORKER",
  ])
    delete env[key];
  for (const [key, value] of Object.entries(env)) {
    if (
      value &&
      (value.type === "secret" || value.type === "secrets-store-secret")
    )
      delete env[key];
    if (value && value.type === "durable-object")
      env[key] = bindings.durableObject({ ...value, worker: name });
  }
  return defineWorker({
    ...production,
    name,
    entrypoint: "tooling/dev/worker.ts",
    domains: [],
    placement: undefined,
    observability: { enabled: true },
    exports: {
      ...production.exports,
    },
    triggers: (production.triggers ?? []).flatMap((trigger) => {
      if (trigger.type !== "queue") return [];
      const localName = localQueueNames.get(trigger.name);
      if (!localName) return [];
      const localDeadLetterQueue = trigger.deadLetterQueue
        ? localQueueNames.get(trigger.deadLetterQueue)
        : undefined;
      return [
        triggers.queue({
          ...trigger,
          name: localName,
          ...(localDeadLetterQueue
            ? { deadLetterQueue: localDeadLetterQueue }
            : {}),
          maxConcurrency: 1,
        }),
      ];
    }),
    env: {
      ...env,
      CUBBY_WORKER_NAME: bindings.text(name),
      // Local dev runs a single Worker without `cubby-background`.
      FORWARD_MCP_TO_BACKGROUND: bindings.text("false"),
      // Values come from the launching process (devProcessEnvironment), so a
      // preview build holds no origin, port, migration, release or auth value
      // and serves any port without recompiling.
      ...Object.fromEntries(
        Object.keys(profile.vars).map((key) => [key, bindings.secret()]),
      ),
      HYPERDRIVE: bindings.hyperdrive({
        id: "00000000000000000000000000000000",
        dev: { connectionString: profile.databaseUrl },
      }),
      HYPERDRIVE_STRONG_STATEMENT_TIMEOUT_MS: bindings.text("0"),
      HYPERDRIVE_CACHED: bindings.hyperdrive({
        id: "00000000000000000000000000000000",
        dev: { connectionString: profile.databaseUrl },
      }),
      HYPERDRIVE_CACHED_STATEMENT_TIMEOUT_MS: bindings.text("0"),
      HYPERDRIVE_BACKGROUND: bindings.hyperdrive({
        id: "00000000000000000000000000000000",
        dev: { connectionString: profile.databaseUrl },
      }),
      MEDIA_BUCKET: bindings.r2({ name: `${name}-storage` }),
      USDA_RELEASES: bindings.r2({ name: `${name}-usda-releases` }),
      BACKGROUND_QUEUE: bindings.queue({ name: queues.background }),
      TELEMETRY_QUEUE: bindings.queue({ name: queues.telemetry }),
      TELEMETRY: bindings.analyticsEngineDataset({
        name: `cubby_telemetry_dev_${profile.id}`,
      }),

      ...(profile.integration && {
        AI: bindings.ai({ dev: { remote: true } }),
        BROWSER: bindings.browser({ dev: { remote: true } }),
        VECTORIZE: bindings.vectorize({
          name: profile.integration.vectorizeIndex,
          dev: { remote: true },
        }),
      }),
    },
  });
}
