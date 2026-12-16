import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pollUntil } from "../../src/lib/retry.ts";
import { z } from "zod";
import { APPLE_APP_IDENTITIES } from "@cubby/schemas/values/apple-app-identity";
import {
  acquireAppleBuildLock,
  appleBuildArguments,
} from "../../../apple/tooling/apple-build-check.ts";
import { withKitPackageResolution } from "./apple-package-resolution";
import { localTestEnvironment } from "../e2e/e2e-process-env";
import { writeE2ERunBundle } from "../e2e/e2e-run-bundle";
import {
  acquireMacFixtureLease,
  assertMacFixturesIdle,
  macFixtureBundleID as bundleID,
  macFixturePaths,
  macFixtureSigningIdentity,
  prepareMacFixtureApp,
} from "./mac-fixture-identity";
import { MacImportDriver } from "./mac-import-driver";
import {
  stopOwnedMacProcess,
  waitForOwnedMacProcess,
} from "./mac-owned-process";
import { createNativeE2ERun, repoRoot } from "./native-e2e-runtime";
import { nativeSourceFingerprint } from "./native-source-fingerprint";
import { createPostgresPool } from "../db/postgres-pool";
import type { WorkerdRuntime } from "../workerd/workerd-runtime";

const command = [
  "pnpm",
  "--dir",
  "apps/web",
  "exec",
  "vpx",
  "tooling/native/mac-import-e2e.ts",
];
if (
  process.argv.slice(2).some((arg) => arg !== "--") ||
  process.platform !== "darwin"
)
  throw new Error(`Usage on macOS: ${command.join(" ")}`);

const lane = "mac-import-e2e";
const { artifacts, databaseURL, nonce, run, signal, startRuntime } =
  createNativeE2ERun(lane, "native-import");
const { root: fixtureRoot, app: appPath } = macFixturePaths();
const derivedData = path.join(
  repoRoot,
  "apps/apple/DerivedData/mac-import-e2e",
);
const driver = new MacImportDriver(repoRoot, artifacts, appPath, signal);
const started = performance.now();
const fixtureSourceFingerprint = () =>
  nativeSourceFingerprint({
    includeApp: true,
    seed: "fixture-build:ENABLE_DEBUG_DYLIB=NO",
  });
let phase = "fixture-identity-preflight";

function evidence(name: string, value: unknown): void {
  const file = path.join(artifacts, `${name}.json`);
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  driver.evidence.push(file);
}

async function runNativeScenario(productFixture: {
  productId: string;
  purchaseId: string;
}): Promise<void> {
  phase = "product-clarity-presentation";
  const { productId, purchaseId } = productFixture;
  driver.openEntity(productId);
  await driver.wait("id=detail.product.edit");
  await driver.scrollTo(
    `id=field.explanation.product.${productId}.price label="About Valuation price"`,
    "detail.product",
  );
  driver.click(
    `id=field.explanation.product.${productId}.price label="About Valuation price"`,
    "detail.product",
  );
  await driver.wait("id=field.explanation.popover");
  await driver.scrollTo(
    'id=field.explanation.effective-value text="$40.00"',
    "field.explanation.popover",
  );
  await driver.scrollTo(
    'text="Overrides inherited"',
    "field.explanation.popover",
  );
  await driver.scrollTo(
    'id=field.explanation.fallback-value text="$25.00"',
    "field.explanation.popover",
  );
  driver.screenshot("valuation-explanation");
  await driver.scrollTo(
    "id=field.explanation.close",
    "field.explanation.popover",
    "up",
  );
  driver.click("id=field.explanation.close", "field.explanation.popover");
  await driver.wait("id=field.explanation.popover", false);
  async function relationEvidence(target: "product" | "purchase", id: string) {
    for (const suffix of [
      "movement.acquired",
      "movement.adjusted",
      "planned",
      "linked",
    ]) {
      await driver.scrollTo(
        `id=relation.evidence.${target}.${id}.${suffix}`,
        `detail.${target === "purchase" ? "product" : "purchase"}`,
      );
    }
  }
  await relationEvidence("purchase", purchaseId);
  driver.screenshot("product-purchase-evidence");
  driver.click(`id=relation.row.purchase.${purchaseId}`, "detail.product");
  await driver.wait("id=detail.purchase.edit");
  await relationEvidence("product", productId);
  driver.screenshot("purchase-product-evidence");
  phase = "entity-table-presentation";
  driver.openEntity(productId);
  await driver.wait("id=detail.product.edit");
  driver.click("role=popupbutton id=browse.product.view.list");
  driver.click("id=browse.product.view.table");
  await driver.wait("role=outline");
  driver.click("label=Name");
  async function waitForFirstTableProduct(expected: string) {
    await pollUntil(
      async () => {
        const snapshot = driver.snapshot();
        const first = snapshot.match(
          /\[statictext\] "(Synthetic table product \d+)"/,
        );
        return first?.[1] === expected ? true : undefined;
      },
      { label: `native table first product ${expected}`, timeoutMs: 30000 },
    );
  }
  await waitForFirstTableProduct("Synthetic table product 00");
  driver.click("label=Name");
  await waitForFirstTableProduct("Synthetic table product 15");
  await driver.scrollTo(
    'label="Synthetic table product 01"',
    "browse.product.list",
  );
  const reusedRowId = z
    .string()
    .min(1)
    .parse(
      driver
        .snapshot()
        .match(
          /\[statictext\] "Synthetic table product 05" id=browse\.product\.table\.row\.(\S+)/,
        )?.[1],
    );
  driver.click(
    `id=field.explanation.product.${reusedRowId}.dataQuality label="Quality: About Quality"`,
  );
  await driver.wait("id=field.explanation.popover");
  await driver.wait('contains="Score calculation"');
  driver.screenshot("table-explanation");
  driver.click("id=field.explanation.close", "field.explanation.popover");
  await driver.wait("id=field.explanation.popover", false);
  const manufacturerCount = (snapshot: string) =>
    [...snapshot.matchAll(/\[statictext\] "Synthetic Works"/g)].length;
  const hiddenManufacturerCount = manufacturerCount(driver.snapshot());
  driver.click('label="Show or hide table columns"');
  driver.click("id=browse.product.column.brandName");
  await driver.wait("role=button label=Manufacturer");
  await pollUntil(
    async () =>
      manufacturerCount(driver.snapshot()) > hiddenManufacturerCount
        ? true
        : undefined,
    { label: "native table brandName values rendered", timeoutMs: 30000 },
  );
  driver.screenshot("entity-table");
  driver.click('label="Show or hide table columns"');
  driver.click("id=browse.product.column.brandName");
  await driver.wait("role=button label=Manufacturer", false);
  await pollUntil(
    async () =>
      manufacturerCount(driver.snapshot()) === hiddenManufacturerCount
        ? true
        : undefined,
    { label: "native table brandName values hidden", timeoutMs: 30000 },
  );
  for (const field of ["dataQuality", "acquisitionOrigin"]) {
    driver.click('label="Show or hide table columns"');
    driver.click(`id=browse.product.column.${field}`);
  }
  driver.click(`id=browse.product.table.reference.${reusedRowId}.categoryId`);
  await driver.wait("id=detail.productCategory.edit");
  driver.click("role=popupbutton id=browse.product.view.table");
  driver.click("id=browse.product.view.list");
  await driver.wait("role=popupbutton id=browse.product.view.list");
}

async function seedScenario(userId: string) {
  const {
    seedSimulatorPhotoActor,
    seedSimulatorProductClarity,
    seedSimulatorScenario,
  } = await import("../scenarios/simulator");
  const pool = createPostgresPool({ connectionString: databaseURL });
  try {
    await seedSimulatorPhotoActor(pool, userId);
    const productFixture = await seedSimulatorProductClarity(pool, userId);
    for (let index = 0; index < 16; index++) {
      await seedSimulatorScenario(
        pool,
        userId,
        `Synthetic table product ${String(index).padStart(2, "0")}`,
        40,
      );
    }
    return productFixture;
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  let fixtureLease: ReturnType<typeof acquireMacFixtureLease> | undefined;
  let runtime: WorkerdRuntime | undefined;
  let expectedProcess: Parameters<typeof waitForOwnedMacProcess>[0] | undefined;
  let ownedProcess:
    | Awaited<ReturnType<typeof waitForOwnedMacProcess>>
    | undefined;
  let fixtureUIReady = false;
  let failure: unknown;
  let scenarioPassed = false;
  let sourceFingerprint: string | undefined;
  let appBuild: ReturnType<typeof prepareMacFixtureApp> | undefined;
  const runtimeVersions: Record<string, string> = {
    uiBackend: "agent-device-native-macos",
  };
  const cleanupFailures: Array<{ stage: string; message: string }> = [];
  async function cleanup(stage: string, release: () => void | Promise<void>) {
    try {
      await release();
      return true;
    } catch (error) {
      cleanupFailures.push({
        stage,
        message: String(error),
      });
      failure ??= error;
      return false;
    }
  }

  try {
    fixtureLease = acquireMacFixtureLease(fixtureRoot, nonce);
    assertMacFixturesIdle();
    const identity = macFixtureSigningIdentity();

    const opened = await startRuntime({
      memberName: "Synthetic Mac Member",
      phase: (next) => {
        phase = next;
      },
      seedDatabase: async (databaseUrl) => {
        const { seedBaseWorld } = await import("../factories/base-world");
        const { drizzle } = await import("drizzle-orm/node-postgres");
        const pool = createPostgresPool({ connectionString: databaseUrl });
        try {
          await seedBaseWorld(drizzle({ client: pool, paramsInErrors: true }));
        } finally {
          await pool.end();
        }
      },
    });
    runtime = opened.runtime;
    const { url, userId, objectStorageUrl } = opened.prepared;
    Object.assign(
      process.env,
      localTestEnvironment({
        NODE_ENV: "test",
        R2_PUBLIC_URL: objectStorageUrl,
        R2_KEY_PREFIX: "e2e",
        AI_GATEWAY_API_KEY: "",
      }),
    );
    phase = "scenario-seed";
    const productFixture = await seedScenario(userId);

    phase = "native-build";
    await run("pnpm", ["apple", "gen"]);
    sourceFingerprint = fixtureSourceFingerprint();
    runtimeVersions.xcode = execFileSync("xcodebuild", ["-version"], {
      encoding: "utf8",
    })
      .trim()
      .replaceAll("\n", "; ");
    await withKitPackageResolution(repoRoot, async () => {
      const releaseBuildLock = acquireAppleBuildLock("mac-import-e2e");
      try {
        await run("xcodebuild", [
          "-project",
          "apps/apple/Cubby.xcodeproj",
          "-scheme",
          "Cubby-macOS",
          "-configuration",
          "Debug",
          "-destination",
          "platform=macOS",
          ...appleBuildArguments(
            path.join(repoRoot, "apps/apple"),
            derivedData,
          ),
          "-skipPackagePluginValidation",
          "CODE_SIGNING_ALLOWED=NO",
          "ENABLE_DEBUG_DYLIB=NO",
          `CUBBY_APP_PRODUCT_NAME=${APPLE_APP_IDENTITIES.production.productName}`,
          `CUBBY_CALLBACK_SCHEME=${APPLE_APP_IDENTITIES.production.callbackScheme}`,
          `PRODUCT_BUNDLE_IDENTIFIER=${bundleID}`,
          "build",
        ]);
      } finally {
        releaseBuildLock();
      }
    });
    phase = "native-signature";
    const entitlements = path.join(artifacts, "Cubby-e2e.entitlements");
    writeFileSync(
      entitlements,
      readFileSync(
        path.join(repoRoot, "apps/apple/App/macOS/Cubby.entitlements"),
        "utf8",
      ).replace(
        /\s*<key>com\.apple\.developer\.associated-domains<\/key>\s*<array>[\s\S]*?<\/array>/u,
        "",
      ),
    );
    appBuild = prepareMacFixtureApp({
      source: path.join(derivedData, "Build/Products/Debug/Cubby.app"),
      target: appPath,
      bundleID,
      identity,
      entitlements,
    });
    evidence("native-signature", appBuild);

    phase = "native-backend-preparation";
    runtimeVersions.nativeHelperSHA256 = await driver.prepareBackend(identity);
    runtimeVersions.agentDevice = execFileSync(
      "pnpm",
      ["exec", "agent-device", "--version"],
      { cwd: repoRoot, encoding: "utf8" },
    ).trim();

    phase = "native-launch";
    await run(
      "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister",
      ["-f", appPath],
    );
    expectedProcess = {
      executable: path.join(appPath, "Contents/MacOS/Cubby"),
      arguments: ["--cubby-e2e-server", url.origin],
    };
    await run("open", ["-n", appPath, "--args", ...expectedProcess.arguments]);
    ownedProcess = await waitForOwnedMacProcess(expectedProcess);
    driver.open(ownedProcess.pid);
    const after = await waitForOwnedMacProcess(expectedProcess);
    if (
      after.pid !== ownedProcess.pid ||
      after.command !== ownedProcess.command
    )
      throw new Error("Native UI adapter changed the verified fixture process");
    evidence("app-launch", {
      bundleID,
      ownedPID: after.pid,
      launchArgumentsPreserved: true,
    });
    await driver.wait("id=sidebar.destinations");
    fixtureUIReady = true;
    await runNativeScenario(productFixture);
    scenarioPassed = true;
    signal.throwIfAborted();
    phase = "completed";
  } catch (error) {
    failure = error;
    if (fixtureUIReady && !signal.aborted)
      await cleanup("failure screenshot", () => driver.screenshot("failure"));
  } finally {
    const processStopped = await cleanup("native process cleanup", async () => {
      if (expectedProcess)
        evidence(
          "native-process-cleanup",
          await stopOwnedMacProcess(expectedProcess, ownedProcess),
        );
    });
    await cleanup("Worker runtime cleanup", () => runtime?.close());
    await cleanup("fixture lease cleanup", async () => {
      if (!fixtureLease) return;
      if (!processStopped)
        throw new Error(
          "Mac fixture cleanup failed; host lease retained for diagnosis",
        );
      await pollUntil(
        () => {
          try {
            assertMacFixturesIdle();
            return true;
          } catch (error) {
            // The fixture's child processes can outlive the verified app PID.
            if (
              error instanceof Error &&
              error.message.startsWith(
                "Stable Mac fixture app is already running.",
              )
            )
              return undefined;
            throw error;
          }
        },
        {
          label: "Mac fixture processes exited",
          timeoutMs: 10_000,
          intervalMs: 100,
        },
      );
      fixtureLease.release();
    });
  }

  if (signal.aborted) failure ??= signal.reason;
  const status = failure === undefined ? "passed" : "failed";
  const durationMs = Math.round(performance.now() - started);
  evidence("run-results", {
    status,
    phase,
    durationMs,
    failure: failure === undefined ? null : String(failure),
    cleanupFailures,
  });
  const manifest = writeE2ERunBundle({
    repoRoot,
    outputDir: artifacts,
    kind: "native",
    status,
    phase,
    command,
    profile: "native-import",
    scenario:
      "Sandboxed macOS Product explanations, financial relations and native table",
    fixture: "synthetic-product-evidence",
    fixtureVersion: 2,
    cases: [
      {
        name: "Mac valuation explanation, financial relations and sorted native table",
        status: scenarioPassed
          ? "passed"
          : fixtureUIReady
            ? "failed"
            : "not-run",
        durationMs,
      },
    ],
    evidence: [path.join(artifacts, "actions.jsonl"), ...driver.evidence],
    runtime: runtimeVersions,
    build: {
      fingerprint: appBuild?.signedFingerprint ?? null,
      matchesSource: Boolean(
        appBuild && sourceFingerprint === fixtureSourceFingerprint(),
      ),
      details: {
        app: "Cubby.app",
        bundleID,
        sandboxed: true,
        debugDylib: false,
        sourceFingerprint: sourceFingerprint ?? "unbuilt",
      },
    },
  });
  console.log(`[${lane}] E2E artifact: ${manifest}`);
  if (failure !== undefined) throw failure;
}

await main();
