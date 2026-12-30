import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { typeChecker } from "cubby/tooling/type-checker";
import { parseSync } from "oxc-parser";
import { isServerModule } from "../web-paths.ts";
import { backgroundWorker, productionWorker } from "../../cloudflare.config.ts";
import { localWorker } from "./config.ts";
import { durableSqlBinding } from "../../src/server/durable-sql-rpc.ts";
import { test } from "vite-plus/test";
import { cloudflare } from "@cloudflare/vite-plugin";
import { DevEnvironment, isFileLoadingAllowed, resolveConfig } from "vite";

// Repository programs deliberately omit worker-environment.d.ts. Even a
// type-only import of list hydration would pull Env consumers into that graph.
test("repository list tracing stays independent of Worker Env consumers", () => {
  const root = path.resolve(import.meta.dirname, "../..");
  // `artifacts/` is ignored and absent on a fresh CI checkout.
  mkdirSync(path.join(root, "artifacts"), { recursive: true });
  const directory = mkdtempSync(path.join(root, "artifacts/list-types-"));
  try {
    const config = path.join(directory, "tsconfig.json");
    writeFileSync(
      config,
      JSON.stringify({
        extends: path.join(root, "tsconfig.json"),
        files: [
          path.join(root, "src/server/observability/list-read-tracing.ts"),
        ],
        include: [],
        compilerOptions: { incremental: false },
      }),
    );
    const files = execFileSync(
      process.execPath,
      [typeChecker, "--listFilesOnly", "-p", config],
      { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
    ).split("\n");
    const src = path.join(root, "src/");
    const contracts = new Set([
      "observability/list-read-tracing.ts",
      "observability/tracing.ts",
      "observability/span.ts",
      "generic/list/repo/list-contracts.ts",
      "generic/derived/repo/read-context.ts",
    ]);
    const leaks = files
      .filter((file) => file.startsWith(src))
      .map((file) => file.slice(src.length))
      .filter(isServerModule)
      .map((file) => file.replace(/^server\//u, ""))
      .filter((file) => !contracts.has(file));
    assert.deepEqual(
      leaks.slice(0, 10),
      [],
      "repository tracing must import list contracts without server composition",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// Config imports become denied runtime modules. Startup must still be able to
// load the shared Job page limits and Worker identity without exposing
// deployment configuration.
test("Cloudflare config keeps the runtime Job limits and identity loadable", async () => {
  const root = path.resolve(import.meta.dirname, "../..");
  // Deny derivation is independent of the app's environment/persistence options.
  // Keep this real plugin boundary cheap instead of preparing a dev database.
  const config = await resolveConfig(
    {
      root,
      configFile: false,
      plugins: [cloudflare({ types: { generate: false } })],
    },
    "serve",
  );
  const environmentConfig = new DevEnvironment("ssr", config, { hot: false })
    .config;
  for (const denied of config.server.fs.deny) {
    for (const runtimeRoot of [
      path.join(root, "src"),
      path.resolve(root, "../../packages"),
    ]) {
      assert.equal(
        denied.startsWith(`${runtimeRoot}/`),
        false,
        `config must not deny runtime source: ${denied}`,
      );
    }
  }
  for (const file of [
    "src/server/worker/queue.ts",
    "src/server/worker/background-queue-consumer.json",
  ]) {
    assert.equal(
      isFileLoadingAllowed(environmentConfig, path.resolve(root, file)),
      true,
      `${file} must remain loadable by the Job runtime`,
    );
  }
  for (const file of [
    "worker-identity.json",
    "src/server/worker-identity.ts",
  ]) {
    assert.equal(
      isFileLoadingAllowed(environmentConfig, path.join(root, file)),
      true,
      `${file} must remain loadable by the Worker runtime`,
    );
  }
  assert.equal(
    isFileLoadingAllowed(
      environmentConfig,
      path.join(root, "cloudflare.config.ts"),
    ),
    false,
    "deployment configuration must remain denied",
  );
});

// Inspect the thin entry's static named re-exports without executing its server
// graph in Node or pulling implementations into the ambient Env compiler graph.
test("configured live exports match the actual Worker re-exports", () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const cfServerPath = path.join(root, "src/server/worker/cf-server.ts");
  const source = readFileSync(cfServerPath, "utf8");
  const parsed = parseSync(cfServerPath, source);
  assert.deepEqual(
    parsed.errors,
    [],
    "cf-server.ts must parse cleanly without syntax errors",
  );
  const actual: string[] = [];
  for (const statement of parsed.program.body) {
    if (
      statement.type !== "ExportNamedDeclaration" ||
      statement.exportKind === "type" ||
      !statement.source
    )
      continue;
    for (const specifier of statement.specifiers) {
      if (specifier.exportKind === "type") continue;
      const exported = specifier.exported;
      actual.push(
        exported.type === "Identifier" ? exported.name : String(exported.value),
      );
    }
  }
  const live = Object.entries(productionWorker.exports)
    .filter(
      ([, declaration]) =>
        !["deleted", "renamed", "transferred"].includes(
          "state" in declaration ? (declaration.state ?? "") : "",
        ),
    )
    .map(([name]) => name);
  assert.deepEqual(actual.sort(), live.sort());
});

test("productionWorker preserves safety invariants, connection budget, and DO SQLite parity", () => {
  assert.equal(productionWorker.workersDev, false);
  assert.equal(productionWorker.previewUrls, false);
  assert.deepEqual(productionWorker.env.ALLOW_SIGNUP, {
    type: "text",
    value: "false",
  });
  assert.deepEqual(productionWorker.env.E2E_AUTH_TEST_MODE, {
    type: "text",
    value: "false",
  });
  assert.deepEqual(
    productionWorker.env.HYPERDRIVE_STRONG_STATEMENT_TIMEOUT_MS,
    {
      type: "text",
      value: "30000",
    },
  );
  assert.deepEqual(
    productionWorker.env.HYPERDRIVE_CACHED_STATEMENT_TIMEOUT_MS,
    {
      type: "text",
      value: "30000",
    },
  );

  // Secrets must never be declared as plaintext text bindings.
  for (const [name, binding] of Object.entries(productionWorker.env)) {
    if (
      binding.type === "text" &&
      /(?:SECRET|ACCESS_KEY|API_KEY|PASSWORD|TOKEN|PRIVATE_KEY)/u.test(name)
    ) {
      assert.fail(`Secret-shaped env var ${name} must not use bindings.text`);
    }
  }

  // Background consumer dead-letters exhausted jobs to a consumed DLQ.
  const queueTriggers = (productionWorker.triggers ?? []).filter(
    (trigger) => trigger.type === "queue",
  );
  const backgroundTrigger = queueTriggers.find(
    (trigger) => trigger.name === "cubby-background",
  );
  assert.equal(backgroundTrigger?.deadLetterQueue, "cubby-background-dlq");
  assert.ok(
    queueTriggers.some((trigger) => trigger.name === "cubby-background-dlq"),
    "cubby-background-dlq must have a consumer trigger",
  );

  // Queue concurrency budget keeps pooled background connections <= 48
  // (the HYPERDRIVE_BACKGROUND origin_connection_limit).
  const queueConcurrency = queueTriggers.reduce(
    (sum, trigger) => sum + (trigger.maxConcurrency ?? 1),
    0,
  );
  assert.ok(
    2 * (queueConcurrency + 1 + 4) <= 48,
    `Queue concurrency (${queueConcurrency}) exceeds Hyperdrive origin budget`,
  );

  // `durableSqlBinding` covers every live SQLite Durable Object binding
  // except credential-bearing account stores intentionally kept off the
  // general-purpose operator SQL surface.
  const excludedCredentialBindings = new Set(["EXTERNAL_ACCOUNT"]);
  const liveSqliteExports = new Set(
    Object.entries(productionWorker.exports)
      .filter(
        ([, decl]) =>
          decl.type === "durable-object" &&
          "storage" in decl &&
          decl.storage === "sqlite",
      )
      .map(([name]) => name),
  );
  const sqliteBindings = Object.entries(productionWorker.env)
    .filter(
      ([, binding]) =>
        binding.type === "durable-object" &&
        liveSqliteExports.has(binding.exportName),
    )
    .map(([name]) => name)
    .sort();
  for (const excluded of excludedCredentialBindings) {
    assert.ok(
      sqliteBindings.includes(excluded),
      `Excluded credential DO binding ${excluded} no longer exists`,
    );
  }
  assert.deepEqual(
    [...durableSqlBinding.options].sort(),
    sqliteBindings.filter((name) => !excludedCredentialBindings.has(name)),
  );
});

test("backgroundWorker shares secrets/vars, hosts zero DOs, and cannot recurse", () => {
  assert.equal(backgroundWorker.name, "cubby-background");
  assert.equal(backgroundWorker.workersDev, false);
  assert.equal(backgroundWorker.previewUrls, false);
  assert.deepEqual(backgroundWorker.placement, productionWorker.placement);
  assert.equal(
    backgroundWorker.compatibilityDate,
    productionWorker.compatibilityDate,
  );
  assert.deepEqual(
    backgroundWorker.compatibilityFlags,
    productionWorker.compatibilityFlags,
  );
  assert.deepEqual(backgroundWorker.limits, productionWorker.limits);
  assert.deepEqual(
    backgroundWorker.observability,
    productionWorker.observability,
  );
  assert.equal("domains" in backgroundWorker, false);
  assert.equal("routes" in backgroundWorker, false);
  // MCP reaches it by route; it owns no cron or queue.
  assert.deepEqual(
    backgroundWorker.triggers.map((trigger) => trigger.type),
    ["fetch"],
  );
  assert.equal("assets" in backgroundWorker, false);

  // Zero Durable Object declarations or migrations on cubby-background; only
  // PurchaseRunServices is exported for ctx.exports.
  assert.deepEqual(backgroundWorker.exports, {
    PurchaseRunServices: { type: "worker" },
  });

  // All DO bindings stay hosted on `cubby` and match productionWorker's bindings.
  const prodDoBindings = Object.entries(productionWorker.env).filter(
    ([, binding]) => binding.type === "durable-object",
  );
  const bgDoBindings = Object.entries(backgroundWorker.env).filter(
    ([, binding]) => binding.type === "durable-object",
  );
  assert.deepEqual(bgDoBindings, prodDoBindings);
  for (const [name, binding] of bgDoBindings) {
    assert.equal(binding.type, "durable-object");
    assert.equal(
      binding.worker,
      "cubby",
      `${name} on cubby-background must point to cubby`,
    );
  }

  // Shared Secrets Store bindings, release identity secrets, and shared plain vars match.
  const workerSpecificEnvKeys = new Set([
    "CUBBY_WORKER_NAME",
    "BACKGROUND_WORKER",
  ]);
  for (const [key, binding] of Object.entries(productionWorker.env)) {
    if (workerSpecificEnvKeys.has(key)) continue;
    assert.deepEqual(
      backgroundWorker.env[key as keyof typeof backgroundWorker.env],
      binding,
      `Shared binding ${key} drifted between cubby and cubby-background`,
    );
  }

  // Worker identity, forwarding switch, and non-recursing service binding layout.
  assert.deepEqual(productionWorker.env.CUBBY_WORKER_NAME, {
    type: "text",
    value: "cubby",
  });
  assert.deepEqual(backgroundWorker.env.CUBBY_WORKER_NAME, {
    type: "text",
    value: "cubby-background",
  });
  assert.deepEqual(productionWorker.env.BACKGROUND_WORKER, {
    type: "worker",
    worker: "cubby-background",
  });
  assert.equal("BACKGROUND_WORKER" in backgroundWorker.env, false);

  // Single-worker local dev disables MCP forwarding and omits BACKGROUND_WORKER.
  const dev = localWorker(productionWorker, {
    id: "synthetic",
    databaseUrl: "postgres://synthetic:synthetic@127.0.0.1:5432/cubby",
    vars: {},
  } as Parameters<typeof localWorker>[1]);
  assert.equal("BACKGROUND_WORKER" in dev.env, false);
  assert.deepEqual(dev.env.CUBBY_WORKER_NAME, {
    type: "text",
    value: "cubby-dev-synthetic",
  });
});
