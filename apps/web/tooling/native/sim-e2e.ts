import { DEV_DB_ADDRESS } from "./sim-db-guard.ts";
import { registerSeedWasm } from "../scenarios/seed-wasm";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { createPostgresPool } from "../db/postgres-pool";
import { execFileSync, spawn } from "node:child_process";
import { pollUntil, retryWithBackoff } from "../../src/lib/retry.ts";
import { nativeSourceFingerprint } from "./native-source-fingerprint.ts";
import { holdLock, NATIVE_DEVICE_LOCK } from "../dev-services/harness-lock.ts";
import { sharedDeviceCommand } from "./shared-device-command";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { request } from "@playwright/test";
import { z } from "zod";

import { writeE2ERunBundle } from "../e2e/e2e-run-bundle";
import { simulatorInventorySchema } from "./simulator-inventory-schema";
import {
  iosSimulatorDeviceType,
  selectIOSSimulator,
} from "cubby/tooling/apple-simulator-selection";
import { operationCall } from "../../tests/e2e/support/operation";
import type { WorkerdRuntime } from "../workerd/workerd-runtime";
import { createNativeE2ERun, repoRoot, webRoot } from "./native-e2e-runtime";
import {
  SIM_PRODUCT_NAME,
  SIM_PRODUCT_UPDATED_NAME,
} from "../scenarios/simulator-product-fixture";

const kitRoot = path.join(repoRoot, "apps/apple/CubbyKit");
const appleRoot = path.join(repoRoot, "apps/apple");
// `pnpm test:e2e:sim -- <flags>` may forward the separator itself.
const rawFlags = process.argv.slice(2).filter((argument) => argument !== "--");
if (rawFlags.includes("--help") || rawFlags.includes("-h")) {
  console.log(`pnpm test:e2e:sim -- [mode] [modifiers]

Each run creates a fresh cubby_sim_<hex> database on ${DEV_DB_ADDRESS}, builds
the web Worker through the task cache (a hit when current), and drops the database
after.

Modes (one per run; no mode = search/detail smoke in the iOS simulator):
  --headless                 Swift CubbyKit CLI against the Worker, no simulator
    --photo [--purchase]     synthetic photo-inventory (+ wardrobe purchase) run
  --extended-journey         full native edit, view-switch and filter journey
  --video                    selected journey plus MP4 and contact sheet
  --product-clarity [--video]  focused synthetic Product journey (Maestro)
  --input-journey            PhotosPicker input acceptance
  --qa [--hold] [--video] [--journey qa-a,qa-b]
                             seeded synthetic household QA pass; --hold keeps it
                             up; --journey replays only the named scripts

Environment:
  CUBBY_SIM_DEVICE           simulator name or UDID to prefer
  CUBBY_E2E_AGENT_DEVICE     JSON {command,targetArgs} returned by T3 device_open
  R2_*, BETTER_AUTH_SECRET and DATABASE_URL are set to local simulation values.

Artifacts: artifacts/<lane>/<cubby_sim_hex>/ (run-manifest.json, logs, video).`);
  process.exit(0);
}
const journeyFlag = rawFlags.indexOf("--journey");
const journeyList = journeyFlag < 0 ? undefined : rawFlags[journeyFlag + 1];
if (journeyFlag >= 0 && (!journeyList || journeyList.startsWith("-")))
  throw new Error("--journey needs a comma-separated id list");
const selectedJourneys = journeyList?.split(",") ?? [];
const flags = new Set(
  rawFlags.filter(
    (_, index) =>
      journeyFlag < 0 || (index !== journeyFlag && index !== journeyFlag + 1),
  ),
);
const headless = flags.delete("--headless");
const photo = flags.delete("--photo");
const purchase = flags.delete("--purchase");
const inputJourney = flags.delete("--input-journey");
const video = flags.delete("--video");
const extendedJourney = flags.delete("--extended-journey");
const productClarity = flags.delete("--product-clarity");
const qa = flags.delete("--qa");
const qaHold = flags.delete("--hold");
if (
  flags.size ||
  [headless, inputJourney, extendedJourney, productClarity, qa].filter(Boolean)
    .length > 1 ||
  ((qaHold || selectedJourneys.length > 0) && !qa) ||
  (headless && video) ||
  (inputJourney && video) ||
  (photo && !headless) ||
  (purchase && !photo)
)
  throw new Error(
    "Invalid simulator arguments. See pnpm test:e2e:sim -- --help.",
  );

if (process.env.CUBBY_E2E_AGENT_DEVICE) {
  const driver = sharedDeviceCommand("pnpm", [
    "exec",
    "agent-device",
    "snapshot",
  ]);
  if (!driver) throw new Error("Shared device launcher is unavailable");
  const udid = driver.args[driver.args.indexOf("--udid") + 1]!;
  if (process.env.CUBBY_SIM_DEVICE && process.env.CUBBY_SIM_DEVICE !== udid)
    throw new Error("Shared driver targets a different device");
  process.env.CUBBY_SIM_DEVICE = udid;
}
const lane = qa
  ? "sim-qa-e2e"
  : inputJourney
    ? "sim-input-journey-e2e"
    : productClarity
      ? "sim-product-clarity-e2e"
      : purchase
        ? "headless-wardrobe-e2e"
        : photo
          ? "headless-photo-e2e"
          : headless
            ? "headless-e2e"
            : "sim-e2e";
const {
  databaseName: simName,
  databaseURL,
  artifacts,
  run,
  signal,
  startRuntime,
} = createNativeE2ERun(lane, "offline");
const runStartedAt = performance.now();
const phases: Array<{ name: string; durationMs: number }> = [];
let phase = "setup";
let nativeBuildBinary: string | undefined;
let nativeBuildSourceVersion: string | undefined;
const scenarioEvidence: string[] = [];
let xcodebuildVersion: string | undefined;
let simulatorName: string | undefined;
let simulatorRuntime: string | undefined;
async function assertNativeEdit(productId: string): Promise<void> {
  const pool = createPostgresPool({ connectionString: databaseURL });
  try {
    await pollUntil(
      async () => {
        const { rows } = await pool.query<{ name: string }>(
          'SELECT name FROM "Product" WHERE shortcode = $1',
          [productId],
        );
        return rows[0]?.name === SIM_PRODUCT_UPDATED_NAME ? true : undefined;
      },
      { label: `native edit of ${productId}`, timeoutMs: 15_000 },
    );
  } finally {
    await pool.end();
  }
}

async function assertNativePhotoImport(
  runID: string,
  objectStorageUrl: string,
  expectedCount: number,
): Promise<string[]> {
  const checkPool = createPostgresPool({ connectionString: databaseURL });
  try {
    const result = await checkPool.query<{
      id: string;
      key: string;
      size: number;
    }>(
      `SELECT i.shortcode AS id, i.key, i.size
       FROM "PhotoRunImage" t
       JOIN "Run" r ON r.id = t."runId"
       JOIN "Image" i ON i.id = t."imageId"
       WHERE r.shortcode = $1 AND r.purpose = 'photo_inventory'
         AND t.state = 'pending'
       ORDER BY t.position`,
      [runID],
    );
    if (result.rows.length !== expectedCount)
      throw new Error(
        `Native photo import created ${result.rows.length} pending targets, expected ${expectedCount}`,
      );
    for (const row of result.rows) {
      const response = await fetch(
        `${objectStorageUrl}/e2e-bucket/${encodeURIComponent(row.key)}`,
      );
      if (
        !response.ok ||
        (await response.arrayBuffer()).byteLength !== row.size
      )
        throw new Error(
          `Native uploaded photo bytes are unavailable for ${runID}`,
        );
    }
    const processorPolicy =
      await import("~/domains/image-processing/server/repo/processor-policy");
    const expectedJobs = [
      `describe_image:${processorPolicy.IMAGE_DESCRIPTION_PROCESSOR_REVISION}`,
      `describe_image:${processorPolicy.IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION}`,
      `identify_image:${processorPolicy.IMAGE_IDENTIFICATION_PROCESSOR_REVISION}`,
      `subject_lift:${processorPolicy.IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION}`,
    ].sort();
    const jobs = await checkPool.query<{
      imageId: string;
      kind: string;
      processorRevision: number;
    }>(
      `SELECT i.shortcode AS "imageId", j.kind, j."processorRevision"
       FROM "ImageProcessingJob" j
       JOIN "Image" i ON i.id = j."imageId"
       JOIN "PhotoRunImage" t ON t."imageId" = i.id
       JOIN "Run" r ON r.id = t."runId"
       WHERE r.shortcode = $1`,
      [runID],
    );
    for (const row of result.rows) {
      const scheduledJobs = jobs.rows
        .filter((job) => job.imageId === row.id)
        .map((job) => `${job.kind}:${job.processorRevision}`)
        .sort();
      if (scheduledJobs.join(",") !== expectedJobs.join(","))
        throw new Error(
          `Native photo ${row.id} scheduled ${scheduledJobs.join(",")}, expected ${expectedJobs.join(",")}`,
        );
    }
    console.log(
      `[${lane}] ${expectedCount} native photo uploads and ${jobs.rows.length} processing jobs verified in ${simName}`,
    );
    return result.rows.map((row) => row.id);
  } finally {
    await checkPool.end();
  }
}

async function exercisePhotoProcessingJobs(imageIDs: string[]): Promise<void> {
  const pool = createPostgresPool({ connectionString: databaseURL });
  try {
    const [scenario, processing, processorPolicy, dispatch, schemas] =
      await Promise.all([
        import("../scenarios/context"),
        import("~/domains/image-processing/server/repo/image-processing"),
        import("~/domains/image-processing/server/repo/processor-policy"),
        import("~/domains/image-processing/server/service/dispatch"),
        import("@cubby/schemas/image-processing"),
      ]);
    const db = scenario.buildScenarioDatabase(pool);
    const result = await pool.query<{
      imageId: string;
      jobId: string;
      kind: "describe_image" | "subject_lift";
    }>(
      `SELECT i.shortcode AS "imageId", j.id AS "jobId", j.kind
       FROM "ImageProcessingJob" j
       JOIN "Image" i ON i.id = j."imageId"
       WHERE i.shortcode = ANY($1::text[])
         AND (j.kind <> 'describe_image' OR j."processorRevision" = $2)`,
      [imageIDs, processorPolicy.IMAGE_DESCRIPTION_PROCESSOR_REVISION],
    );
    const jobs = result.rows.map((row) => ({
      ...row,
      jobId: parseEntityId("imageJob", row.jobId),
    }));
    for (const [index, imageID] of imageIDs.entries()) {
      const job = jobs.find(
        (row) => row.imageId === imageID && row.kind === "describe_image",
      );
      if (!job) throw new Error(`Missing description job for ${imageID}`);
      const lease = await processing.claimImageProcessingJob(db, {
        jobId: job.jobId,
        kinds: ["describe_image"],
        leaseMs: 60_000,
      });
      if (!lease) {
        const state = await pool.query(
          `SELECT j.state, j."nextAttemptAt", now() AS now, i.status,
                  j."sourceContentHash" = i.sha256 AS "sourceMatches"
           FROM "ImageProcessingJob" j JOIN "Image" i ON i.id = j."imageId"
           WHERE j.id = $1`,
          [job.jobId],
        );
        throw new Error(
          `Could not claim description job ${job.jobId}: ${JSON.stringify({
            job: state.rows[0],
          })}`,
        );
      }
      const completed = await processing.completeImageProcessingJob(db, {
        result: {
          jobId: job.jobId,
          attemptId: lease.attemptId,
          completedAt: new Date().toISOString(),
          outcome: {
            kind: "describe_image",
            status: "completed",
            description: {
              description:
                [
                  "Synthetic gray crew shirt",
                  "Synthetic clothing label",
                  "Synthetic brown boots",
                ][index] ?? "Synthetic wardrobe item",
              claims: [],
              cutoutEligibility: index === 1 ? "ineligible" : "eligible",
            },
            runtime: { platform: "cloud", model: "synthetic-test" },
          },
        },
        cloudAnalysis: {
          provider: "synthetic-test",
          model: "synthetic-test",
          promptRevision: schemas.IMAGE_DESCRIPTION_PROMPT_REVISION,
          resultSchemaRevision:
            schemas.IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
          inputFingerprint: `synthetic-${imageID}`,
        },
      });
      if (!completed.adopted)
        throw new Error(`Description result was not adopted for ${imageID}`);
    }
    for (const row of jobs.filter((job) => job.kind === "subject_lift"))
      await dispatch.dispatchImageProcessingWakeup(db, row.jobId);
    const states = await pool.query<{
      imageId: string;
      kind: string;
      state: string;
    }>(
      `SELECT i.shortcode AS "imageId", j.kind, j.state
       FROM "ImageProcessingJob" j
       JOIN "Image" i ON i.id = j."imageId"
       WHERE i.shortcode = ANY($1::text[])
         AND (j.kind <> 'describe_image' OR j."processorRevision" = $2)`,
      [imageIDs, processorPolicy.IMAGE_DESCRIPTION_PROCESSOR_REVISION],
    );
    for (const imageID of imageIDs) {
      const state = (kind: string) =>
        states.rows.find((row) => row.imageId === imageID && row.kind === kind)
          ?.state;
      if (state("describe_image") !== "ready")
        throw new Error(`Description job not ready for ${imageID}`);
      // Apple decides whether a subject exists, independently of cloud eligibility.
      if (state("subject_lift") !== "waiting_for_device")
        throw new Error(
          `Cutout job state for ${imageID}: ${state("subject_lift")}`,
        );
    }
    console.log(
      `[${lane}] Synthetic descriptions adopted; all cutouts waiting for a device independently of cloud eligibility`,
    );
  } finally {
    await pool.end();
  }
}

async function simulator(
  allowCreate = true,
): Promise<NonNullable<ReturnType<typeof selectIOSSimulator>>> {
  const raw = execFileSync(
    "xcrun",
    ["simctl", "list", "devices", "available", "-j"],
    {
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  const parsed = simulatorInventorySchema.parse(JSON.parse(raw));
  const preferred = process.env.CUBBY_SIM_DEVICE;
  const selected = selectIOSSimulator(parsed, preferred, {
    allowAnyPreferredPhone: Boolean(process.env.CUBBY_E2E_AGENT_DEVICE),
  });
  if (!selected && !preferred && allowCreate) {
    await run("xcrun", [
      "simctl",
      "create",
      "cubby-e2e-iPhone17",
      iosSimulatorDeviceType,
    ]);
    return simulator(false);
  }
  if (!selected) {
    const runtimes = Object.entries(parsed.devices)
      .map(([runtime, devices]) => `${runtime} (${devices.length})`)
      .join(", ");
    throw new Error(
      `No supported iPhone simulator found${preferred ? ` matching ${preferred}` : ""}; available runtimes: ${runtimes || "none"}`,
    );
  }
  return selected;
}

async function recordSimulatorVideo(
  deviceID: string,
): Promise<() => Promise<void>> {
  const output = path.join(artifacts, "run.mp4");
  appendFileSync(
    path.join(artifacts, "commands.log"),
    `xcrun simctl io ${deviceID} recordVideo --codec=h264 ${output}\n`,
  );
  const recorder = spawn(
    "xcrun",
    ["simctl", "io", deviceID, "recordVideo", "--codec=h264", output],
    { cwd: repoRoot, stdio: ["ignore", "ignore", "pipe"] },
  );
  const log = path.join(artifacts, "runner.log");
  const closed = new Promise<void>((resolve, reject) => {
    recorder.once("error", reject);
    recorder.once("close", (code, signal) => {
      if (code === 0 || signal === "SIGINT") resolve();
      else reject(new Error(`simctl recordVideo exited ${code ?? signal}`));
    });
  });
  void closed.catch(() => {});
  let started = false;
  try {
    await new Promise<void>((resolve, reject) => {
      let outputText = "";
      const timeout = setTimeout(
        () =>
          reject(
            new Error("Simulator recording did not start within 30 seconds"),
          ),
        30_000,
      );
      const finish = (error?: Error) => {
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      };
      recorder.stderr.on("data", (chunk: Buffer) => {
        appendFileSync(log, chunk);
        outputText += chunk.toString();
        if (outputText.includes("Recording started")) finish();
      });
      recorder.once("error", (error) => finish(error));
      recorder.once("close", () =>
        finish(new Error("Simulator recording stopped before its first frame")),
      );
    });
    started = true;
  } finally {
    if (!started) {
      recorder.kill("SIGINT");
      await closed.catch(() => {});
    }
  }
  console.log(`[${lane}] Recording simulator video to ${output}`);
  return async () => {
    if (recorder.exitCode === null) recorder.kill("SIGINT");
    await closed;
    if (!existsSync(output) || statSync(output).size === 0)
      throw new Error(`Simulator video was not saved at ${output}`);
    console.log(`[${lane}] Video saved: ${output}`);
    const contactSheet = path.join(artifacts, "contact-sheet.png");
    await run("pnpm", [
      "exec",
      "agent-device",
      "record",
      "contact-sheet",
      output,
      "--out",
      contactSheet,
    ]);
    console.log(`[${lane}] Contact sheet saved: ${contactSheet}`);
  };
}

async function runHeadlessPhotoScenario(
  url: URL,
  objectStorageUrl: string,
): Promise<void> {
  const scenarioStarted = performance.now();
  const imagePaths = ["shirt", "label", "boots"].map((label) =>
    path.join(webRoot, "tests/e2e/fixtures", `synthetic-wardrobe-${label}.png`),
  );
  const nativeOutput = path.join(artifacts, "native-photo-output.txt");
  nativeBuildSourceVersion = nativeSourceFingerprint({ includeApp: false });
  await run(
    "pnpm",
    [
      "apple",
      "cli",
      "headless-photo-import",
      "--base-url",
      url.origin,
      ...imagePaths,
    ],
    { stdoutFile: nativeOutput },
  );
  nativeBuildBinary = path.join(kitRoot, ".build/debug/cubby");
  const match = readFileSync(nativeOutput, "utf8").match(
    /Headless native photo import verified: (RUN-[A-Z0-9]+)/u,
  );
  const runID = match?.[1];
  if (!runID)
    throw new Error("Native photo importer did not report its run id");
  const imageIDs = await assertNativePhotoImport(
    runID,
    objectStorageUrl,
    imagePaths.length,
  );
  const nativeReady = performance.now();
  const context = await request.newContext({
    baseURL: url.origin,
    extraHTTPHeaders: { Origin: url.origin },
  });
  try {
    const login = await context.post("/api/auth/sign-in/email", {
      data: { email: "sim@cubby.localhost", password: "cubby-sim-local-only" },
    });
    if (!login.ok())
      throw new Error(`Review sign-in failed: ${await login.text()}`);
    const groups = [
      {
        groupKey: "synthetic-shirt",
        images: [
          { id: imageIDs[0], purpose: "item" },
          { id: imageIDs[1], purpose: "label" },
        ],
        product: {
          kind: "create",
          create: { name: "Synthetic Gray Crew Shirt" },
        },
      },
      {
        groupKey: "synthetic-boots",
        images: [{ id: imageIDs[2], purpose: "item" }],
        product: {
          kind: "create",
          create: { name: "Synthetic Brown Boots" },
        },
      },
    ];
    const proposalPool = createPostgresPool({ connectionString: databaseURL });
    try {
      const proposed = await operationCall(context, "photoImport.saveGroups", {
        runId: runID,
        groups,
      });
      if (!proposed.ok())
        throw new Error(`Photo proposal failed: ${await proposed.text()}`);
      const beforeApproval = await proposalPool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM "Product"
         WHERE name IN ('Synthetic Gray Crew Shirt', 'Synthetic Brown Boots')
           AND "deletedAt" IS NULL`,
      );
      if (beforeApproval.rows[0]?.count !== "0")
        throw new Error("Photo proposals created Products before review");
    } finally {
      await proposalPool.end();
    }
    const proposedAt = performance.now();
    await exercisePhotoProcessingJobs(imageIDs);
    // Group decisions are web's (`run/<id>#photo-batch`), so approval uses the web operation.
    const approved = await operationCall(context, "photoImport.approveGroups", {
      runId: runID,
      groupKeys: ["synthetic-shirt", "synthetic-boots"],
    });
    if (!approved.ok())
      throw new Error(`Photo approval failed: ${await approved.text()}`);
    const reviewedAt = performance.now();
    const pool = createPostgresPool({ connectionString: databaseURL });
    try {
      const result = await pool.query<{ status: string; completed: string }>(
        `SELECT r.status, count(*) FILTER (WHERE t.state = 'completed')::text AS completed
         FROM "Run" r
         JOIN "PhotoRunImage" t ON t."runId" = r.id
         WHERE r.shortcode = $1
         GROUP BY r.id`,
        [runID],
      );
      if (
        result.rows[0]?.status !== "completed" ||
        result.rows[0]?.completed !== String(imagePaths.length)
      )
        throw new Error(
          `Photo approval left run unsettled: ${JSON.stringify(result.rows)}`,
        );
      const products = await pool.query<{ name: string }>(
        `SELECT name FROM "Product"
         WHERE name IN ('Synthetic Gray Crew Shirt', 'Synthetic Brown Boots')
           AND "deletedAt" IS NULL
         ORDER BY name`,
      );
      const productNames = products.rows.map((row) => row.name);
      if (
        productNames.length !== 2 ||
        productNames[0] !== "Synthetic Brown Boots" ||
        productNames[1] !== "Synthetic Gray Crew Shirt"
      )
        throw new Error(
          `Photo approval did not create both distinct Products: ${JSON.stringify(productNames)}`,
        );
      const attachments = await pool.query<{
        id: string;
        productName: string;
        purpose: string | null;
      }>(
        `SELECT i.shortcode AS id, p.name AS "productName", a.purpose
         FROM "EntityAttachment" a
         JOIN "Image" i ON i.id = a."imageId"
         JOIN "Product" p ON p.id = a."entityId"
         WHERE i.shortcode = ANY($1::text[]) AND a."deletedAt" IS NULL
         ORDER BY i.shortcode, p.name, a.purpose`,
        [imageIDs],
      );
      const expectedAttachments = [
        {
          id: imageIDs[0]!,
          productName: "Synthetic Gray Crew Shirt",
          purpose: "item",
        },
        {
          id: imageIDs[1]!,
          productName: "Synthetic Gray Crew Shirt",
          purpose: "label",
        },
        {
          id: imageIDs[2]!,
          productName: "Synthetic Brown Boots",
          purpose: "item",
        },
      ].sort((a, b) =>
        `${a.id}\0${a.productName}\0${a.purpose}`.localeCompare(
          `${b.id}\0${b.productName}\0${b.purpose}`,
        ),
      );
      if (
        JSON.stringify(attachments.rows) !== JSON.stringify(expectedAttachments)
      )
        throw new Error(
          `Photo approval attachment mismatch: expected ${JSON.stringify(expectedAttachments)}, got ${JSON.stringify(attachments.rows)}`,
        );
    } finally {
      await pool.end();
    }
    console.log(
      `[${lane}] Photo stages: native upload ${(nativeReady - scenarioStarted).toFixed(0)}ms; backend proposal ${(proposedAt - nativeReady).toFixed(0)}ms; processing and approval ${(reviewedAt - proposedAt).toFixed(0)}ms; final checks ${(performance.now() - reviewedAt).toFixed(0)}ms`,
    );
    console.log(`[${lane}] Proposal submission and reviewer approval verified`);
  } finally {
    await context.dispose();
  }
}

async function runHeadlessProductScenario(
  url: URL,
  productId: string,
): Promise<void> {
  const started = performance.now();
  const args = [
    "headless-product-edit",
    "--base-url",
    url.origin,
    "--product-id",
    productId,
    "--original-name",
    SIM_PRODUCT_NAME,
    "--updated-name",
    SIM_PRODUCT_UPDATED_NAME,
  ];
  nativeBuildSourceVersion = nativeSourceFingerprint({ includeApp: false });
  await run("pnpm", ["apple", "cli", ...args]);
  nativeBuildBinary = path.join(kitRoot, ".build/debug/cubby");
  await assertNativeEdit(productId);
  console.log(
    `[${lane}] Native scenario ${(performance.now() - started).toFixed(0)}ms`,
  );
}

function nativeBuildMetadata() {
  const fingerprint =
    nativeBuildBinary && existsSync(nativeBuildBinary)
      ? createHash("sha256")
          .update(readFileSync(nativeBuildBinary))
          .digest("hex")
      : null;
  const nativeFresh =
    fingerprint !== null &&
    nativeBuildSourceVersion !== undefined &&
    nativeSourceFingerprint({ includeApp: !headless }) ===
      nativeBuildSourceVersion;
  const runtime = {
    mode: headless ? "headless-cli" : "ios-simulator",
    ...(xcodebuildVersion && { xcodebuildVersion }),
    ...(simulatorName && { simulatorName }),
    ...(simulatorRuntime && { simulatorRuntime }),
    ...(fingerprint && {
      [headless ? "cliBinarySha256" : "appBinarySha256"]: fingerprint,
    }),
  };
  return {
    build: {
      fingerprint,
      // The Worker comes from the recorded checkout.
      sourceFresh: nativeFresh,
      matchesSource: nativeFresh,
    },
    runtime,
  };
}

function retainRunDiagnostics(failure: Error | undefined): string[] {
  const evidenceFiles: string[] = [];
  if (failure) {
    const driverRoot = path.resolve(
      process.env.AGENT_DEVICE_STATE_DIR ??
        path.join(homedir(), ".agent-device"),
    );
    const log = path.join(artifacts, "runner.log");
    const diagnosticPaths = existsSync(log)
      ? [...readFileSync(log, "utf8").matchAll(/Diagnostics Log: ([^\r\n]+)/gu)]
      : [];
    for (const [index, match] of diagnosticPaths.entries()) {
      const diagnosticPath = match[1];
      if (!diagnosticPath) continue;
      const source = path.resolve(diagnosticPath.trim());
      const relative = path.relative(driverRoot, source);
      if (
        relative.startsWith("..") ||
        path.isAbsolute(relative) ||
        !existsSync(source) ||
        statSync(source).size > 2 * 1024 * 1024
      )
        continue;
      const diagnostic = path.join(artifacts, `driver-diagnostic-${index}.log`);
      writeFileSync(
        diagnostic,
        readFileSync(source, "utf8").split("\n").join("\n"),
      );
      evidenceFiles.push(diagnostic);
    }
  }
  for (const name of [
    "failure.txt",
    "failure-ui-tree.ndjson",
    "diagnostic-error.txt",
    "fixture-app-settings.json",
    "input-photo.xml",
    "input-photo.json",
    "input-driver-close.json",
  ]) {
    const evidence = path.join(artifacts, name);
    if (!existsSync(evidence)) continue;
    writeFileSync(
      evidence,
      readFileSync(evidence, "utf8").split("\n").join("\n"),
    );
    evidenceFiles.push(evidence);
  }
  return [
    ...evidenceFiles,
    ...["failure.png", "junit.xml", "contact-sheet.png"]
      .map((name) => path.join(artifacts, name))
      .filter((file) => existsSync(file)),
  ];
}

function finishE2ERun(failure: Error | undefined): Error | undefined {
  try {
    const { build, runtime } = nativeBuildMetadata();
    const status = failure === undefined ? "passed" : "failed";
    const durationMs = Math.round(performance.now() - runStartedAt);
    const resultsPath = path.join(artifacts, "run-results.json");
    scenarioEvidence.push(...retainRunDiagnostics(failure));
    writeFileSync(
      resultsPath,
      `${JSON.stringify({ schemaVersion: 1, status, scenario: lane, durationMs }, null, 2)}\n`,
    );
    const manifest = writeE2ERunBundle({
      repoRoot,
      outputDir: artifacts,
      evidence: [resultsPath, ...scenarioEvidence],
      status,
      command: ["pnpm", "test:e2e:sim", "--", ...rawFlags],
      cases: [{ name: lane, status, durationMs }],
      profile: "worker",
      scenario: lane,
      fixture: productClarity
        ? "synthetic-product-evidence"
        : photo
          ? "synthetic-wardrobe"
          : "synthetic-product",
      fixtureVersion: 1,
      phase,
      phases,
      runtime,
      build,
    });
    console.log(`[${lane}] E2E artifact: ${manifest}`);
    if (failure)
      console.log(
        `[${lane}] Replay: pnpm test:e2e:sim -- ${rawFlags.join(" ")}\n[${lane}] Evidence: ${manifest}`,
      );
    return failure;
  } catch (artifactError) {
    return new AggregateError(
      failure === undefined ? [artifactError] : [failure, artifactError],
      `${lane} could not save its E2E artifact`,
    );
  }
}

let qaIds: Record<string, string> = {};
let qaUserId = "";

async function seedNativeScenario(
  userId: string,
  objectStorageUrl: string,
): Promise<{
  productId: string;
  purchaseId?: string;
}> {
  const hooks = registerSeedWasm();
  const seedPool = createPostgresPool({ connectionString: databaseURL });
  try {
    const {
      seedSimulatorPhotoActor,
      seedSimulatorScenario,
      seedSimulatorProductClarity,
    } = await import("../scenarios/simulator");
    await seedSimulatorPhotoActor(seedPool, userId);
    if (qa) {
      const { seedCorpus } = await import("../scenarios/corpus");
      await seedCorpus(seedPool, userId, {
        storageOrigin: objectStorageUrl,
        bucket: "e2e-bucket",
        keyPrefix: "e2e",
      });
      const { seedNativeQa } = await import("../scenarios/native-qa");
      qaIds = await seedNativeQa(seedPool, userId);
      qaUserId = userId;
      return { productId: qaIds.PRODUCT_ID ?? "" };
    }
    if (productClarity)
      return await seedSimulatorProductClarity(seedPool, userId);
    return {
      productId:
        photo || inputJourney
          ? ""
          : await seedSimulatorScenario(seedPool, userId),
    };
  } finally {
    hooks.deregister();
    await seedPool.end();
  }
}

/** Reads the database back after the QA journeys: each native write must have landed exactly once. */
async function assertQaOutcomes(): Promise<void> {
  const checkPool = createPostgresPool({ connectionString: databaseURL });
  const rows = async <T extends object>(text: string, values: unknown[] = []) =>
    (await checkPool.query<T>(text, values)).rows;
  try {
    const identifiers = await rows<{ externalId: string; isPrimary: boolean }>(
      `SELECT e."externalId", e."isPrimary" FROM "EntityExternalId" e
       JOIN "Product" p ON p.id = e."entityId"
       WHERE p.shortcode = $1 AND e.source = 'gtin' AND e.kind = 'gtin_14'
       ORDER BY e."externalId"`,
      [qaIds.PRODUCT_ID],
    );
    if (
      JSON.stringify(identifiers) !==
      JSON.stringify([
        { externalId: "00012345678905", isPrimary: true },
        { externalId: "00088888888880", isPrimary: false },
      ])
    )
      throw new Error(
        `Native identifier promotion must preserve both barcodes: ${JSON.stringify(identifiers)}`,
      );
    const stock = await rows<{ code: string; amount: number }>(
      `SELECT e.shortcode AS code, e."amountValue" AS amount
       FROM "InventoryEntry" e WHERE e.shortcode = ANY($1)`,
      [[qaIds.INVENTORY_ID, qaIds.SHELF_INVENTORY_ID]],
    );
    const amountOf = (code: string | undefined) =>
      stock.find((row) => row.code === code)?.amount;
    if (
      amountOf(qaIds.INVENTORY_ID) !== 6 ||
      amountOf(qaIds.SHELF_INVENTORY_ID) !== 2
    )
      throw new Error(
        `Discard with a shelf choice must take one unit from the chosen shelf only: ${JSON.stringify(stock)}`,
      );
    const discards = await rows(
      `SELECT 1 FROM "Expense" WHERE name = 'Discarded — Synthetic Flour Bag' AND "productQuantity" = -1`,
    );
    if (discards.length !== 1)
      throw new Error(`Expected one discard line, found ${discards.length}`);
    const mappings = await rows<{ bValue: number }>(
      `SELECT "bValue" FROM "ProductUnitMapping" WHERE "aUnit" = 'cup' AND "deletedAt" IS NULL`,
    );
    if (mappings.length !== 1 || mappings[0]?.bValue !== 125)
      throw new Error(
        `Unit mapping edit must update the one cup row in place: ${JSON.stringify(mappings)}`,
      );
    const entryLocations = await rows<{ shortcode: string }>(
      `SELECT l.shortcode FROM "GardenEntry" e JOIN "Location" l ON l.id = e."locationId"
       WHERE e.shortcode = $1`,
      [qaIds.GARDEN_ENTRY_ID],
    );
    const entryPlantings = await rows<{ shortcode: string }>(
      `SELECT p.shortcode FROM "GardenEntry" e
       JOIN "EntityLink" link ON link."fromEntityId" = e.id
         AND link.kind = 'gardenEntryPlanting' AND link."deletedAt" IS NULL
       JOIN "Planting" p ON p.id = link."toEntityId"
       WHERE e.shortcode = $1`,
      [qaIds.GARDEN_ENTRY_ID],
    );
    if (
      entryLocations[0]?.shortcode !== qaIds.SOUTH_BED_ID ||
      entryPlantings
        .map((row) => row.shortcode)
        .sort()
        .join() !==
        [qaIds.PAGE_ONE_PLANTING_ID, qaIds.PAGE_TWO_PLANTING_ID]
          .sort((a, b) => String(a).localeCompare(String(b)))
          .join()
    )
      throw new Error(
        `The scoped planting picker must save the south bed and its two picked plantings: ${JSON.stringify({ entryLocations, entryPlantings })}`,
      );
    console.log(`[${lane}] Native QA writes verified in ${simName}`);
  } finally {
    await checkPool.end();
  }
}

async function withStoppedRecording(
  stopRecording: (() => Promise<void>) | undefined,
  runJourney: () => Promise<void>,
  label: string,
): Promise<void> {
  const toError = (error: unknown): Error =>
    error instanceof Error ? error : new Error(String(error), { cause: error });
  let journeyError: Error | undefined;
  try {
    await runJourney();
  } catch (error) {
    journeyError = toError(error);
  }
  let stopError: Error | undefined;
  try {
    await stopRecording?.();
  } catch (error) {
    stopError = toError(error);
  }
  if (journeyError !== undefined && stopError !== undefined) {
    throw new AggregateError(
      [journeyError, stopError],
      `${label} and video teardown both failed`,
      { cause: journeyError },
    );
  }
  if (journeyError !== undefined) throw journeyError;
  if (stopError !== undefined) throw stopError;
}

/**
 * Replays every `apps/apple/e2e/qa-*.ad` journey against the seeded QA world. Each attempt starts
 * from a relaunched app: a journey's `open` only foregrounds it, so a sheet a previous journey or
 * failed attempt left open (an Edit Product editor) hid the next journey's first screen.
 */
async function runQaJourneys(
  common: string[],
  relaunch: () => Promise<void>,
): Promise<void> {
  writeFileSync(
    path.join(artifacts, "qa-ids.json"),
    `${JSON.stringify({ database: simName, ids: qaIds }, null, 2)}\n`,
  );
  if (qaHold) {
    const stop = path.join(artifacts, "qa.stop");
    console.log(
      `[${lane}] HOLD ${databaseURL} ids=${path.join(artifacts, "qa-ids.json")}; touch ${stop} to finish`,
    );
    const stopped = () => existsSync(stop) || signal.aborted;
    while (!stopped())
      await new Promise((resolve) => setTimeout(resolve, 2000));
    return;
  }
  const discoveredJourneys = readdirSync(path.join(appleRoot, "e2e"))
    .filter((file) => /^qa-.*\.(ad|yaml)$/u.test(file))
    .sort();
  if (selectedJourneys.length > 0) {
    const discoveredNames = new Set(
      discoveredJourneys.map((file) => file.replace(/\.(ad|yaml)$/u, "")),
    );
    const unknownJourneys = selectedJourneys.filter(
      (id) => !discoveredNames.has(id),
    );
    if (unknownJourneys.length > 0)
      throw new Error(
        `--journey named unknown qa script(s): ${unknownJourneys.join(", ")}`,
      );
  }
  const journeys = discoveredJourneys.filter(
    (file) =>
      selectedJourneys.length === 0 ||
      selectedJourneys.includes(file.replace(/\.(ad|yaml)$/u, "")),
  );
  if (journeys.length === 0)
    throw new Error(
      `--journey matched no qa script: ${selectedJourneys.join(", ")}`,
    );
  const stopRecording = video
    ? await recordSimulatorVideo(common[3] ?? "")
    : undefined;
  const flaky: string[] = [];
  const replay = (
    journey: string,
    attempt: number,
    variables: Record<string, string>,
  ) =>
    run("pnpm", [
      "exec",
      "agent-device",
      "test",
      `apps/apple/e2e/${journey}`,
      ...common,
      "--retries",
      "0",
      "--artifacts-dir",
      artifacts,
      "--reporter",
      "default",
      "--reporter",
      // Per attempt, so a retried pass keeps the failed attempt's report beside it.
      `junit:${path.join(artifacts, `junit-${journey}-attempt-${attempt}.xml`)}`,
      ...Object.entries(variables).flatMap(([key, value]) => [
        "-e",
        `${key}=${value}`,
      ]),
    ]);
  // A scroll can land short while a detail page is still laying out; a journey only
  // writes after its last scroll, so one retry from a relaunched app is a clean replay.
  const withRetry = <T>(name: string, play: (attempt: number) => Promise<T>) =>
    retryWithBackoff(
      async (index) => {
        await relaunch();
        return play(index + 1);
      },
      {
        delayFor: (outcome, index) => {
          if (outcome.ok) return null;
          flaky.push(name);
          if (index >= 1 || signal.aborted) return null;
          console.log(
            `[${lane}] ${name} attempt ${index + 1} failed; retrying`,
          );
          return 0;
        },
      },
    );
  try {
    await withStoppedRecording(
      stopRecording,
      async () => {
        for (const journey of journeys)
          await withRetry(journey, (attempt) =>
            replay(journey, attempt, qaIds),
          );
        // The scripted scenarios belong to the full lane; `--journey` replays only
        // the named qa scripts.
        if (selectedJourneys.length === 0) {
          // The stop guard's two phases share one open screen, so only the first relaunches; a
          // retry seeds a fresh running Run.
          const { runNativeRunStopJourney } =
            await import("../scenarios/native-run-stop");
          const stopPool = createPostgresPool({
            connectionString: databaseURL,
          });
          try {
            scenarioEvidence.push(
              await withRetry("run-stop", (attempt) =>
                runNativeRunStopJourney({
                  pool: stopPool,
                  userId: qaUserId,
                  artifacts,
                  replay: (journey, variables) =>
                    replay(journey, attempt, variables),
                }),
              ),
            );
          } finally {
            await stopPool.end();
          }
        }
      },
      "QA journey",
    );
  } finally {
    if (flaky.length > 0)
      console.log(
        `[${lane}] Failed an attempt: ${[...new Set(flaky)].join(", ")}`,
      );
  }
  // The outcome checks read back every journey's writes; a focused replay
  // runs only some journeys, so it leaves them to the full lane.
  if (selectedJourneys.length > 0)
    console.log(
      `[${lane}] Skipped the full-lane outcome checks for --journey ${selectedJourneys.join(",")}`,
    );
  else await assertQaOutcomes();
}

async function runNativeJourney(
  deviceID: string,
  common: string[],
  productId: string,
  purchaseId?: string,
): Promise<void> {
  // CLI replay owns a separate daemon. Release the prepare daemon so it
  // cannot retain the runner lease; this hosted daemon belongs to this job.
  if (process.env.GITHUB_ACTIONS === "true")
    await run("pnpm", ["exec", "agent-device", "daemon", "stop"]);
  const stopRecording = video
    ? await recordSimulatorVideo(deviceID)
    : undefined;
  await withStoppedRecording(
    stopRecording,
    () =>
      run("pnpm", [
        "exec",
        "agent-device",
        "test",
        productClarity
          ? "apps/apple/e2e/product-clarity.yaml"
          : extendedJourney
            ? "apps/apple/e2e/product-edit.ad"
            : "apps/apple/e2e/product-browse.ad",
        ...common,
        ...(productClarity ? ["--maestro"] : []),
        "--artifacts-dir",
        artifacts,
        "--reporter",
        "default",
        "--reporter",
        `junit:${path.join(artifacts, "junit.xml")}`,
        "-e",
        `PRODUCT_ID=${productId}`,
        ...(purchaseId ? ["-e", `PURCHASE_ID=${purchaseId}`] : []),
      ]),
    "Native journey",
  );
  if (extendedJourney) await assertNativeEdit(productId);
}

async function main(): Promise<void> {
  let runtime: WorkerdRuntime | undefined;
  let releaseDevice: (() => Promise<void>) | undefined;
  let disposableSimulatorID: string | undefined;
  let inputDriverSessionArgs: string[] | undefined;
  let failure: Error | undefined;
  const closeInputDriver = async (): Promise<Error[]> => {
    if (!inputDriverSessionArgs) return [];
    const report = path.join(artifacts, "input-driver-close.json");
    try {
      await run(
        "pnpm",
        ["exec", "agent-device", "close", ...inputDriverSessionArgs, "--json"],
        { stdoutFile: report, allowInterrupted: true },
      );
      return [];
    } catch (error) {
      // A failed one-shot replay can already have closed its owned session.
      let alreadyClosed = false;
      try {
        alreadyClosed = z
          .object({
            success: z.literal(false),
            error: z.object({ code: z.literal("SESSION_NOT_FOUND") }),
          })
          .safeParse(JSON.parse(readFileSync(report, "utf8"))).success;
      } catch {
        // Missing or malformed output preserves the original cleanup failure.
      }
      return alreadyClosed
        ? []
        : [error instanceof Error ? error : new Error(String(error))];
    }
  };
  const cleanup = async (): Promise<Error[]> => {
    const errors = await closeInputDriver();
    try {
      await runtime?.close();
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error(String(error)));
    }
    if (disposableSimulatorID) {
      await run("xcrun", ["simctl", "shutdown", disposableSimulatorID], {
        allowInterrupted: true,
      }).catch(() => {});
      try {
        await run("xcrun", ["simctl", "delete", disposableSimulatorID], {
          allowInterrupted: true,
        });
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
    return errors;
  };
  try {
    const startBackend = async () => {
      let backendPhase: "setup" | "web-build" | "database" | "worker-startup" =
        "setup";
      let phaseStarted = performance.now();
      const opened = await startRuntime({
        memberName: "Simulator Test User",
        phase: (next) => {
          if (backendPhase !== "setup")
            phases.push({
              name: backendPhase,
              durationMs: Math.round(performance.now() - phaseStarted),
            });
          backendPhase = next;
          if (headless) phase = next;
          phaseStarted = performance.now();
        },
      });
      runtime = opened.runtime;
      const { url, objectStorageUrl, userId } = opened.prepared;
      const { productId, purchaseId } = await seedNativeScenario(
        userId,
        objectStorageUrl,
      );
      console.log(
        `[${lane}] Workerd at ${url.origin}${productId ? `; seeded product ${productId}` : ""}`,
      );
      phases.push({
        name: "worker-startup",
        durationMs: Math.round(performance.now() - phaseStarted),
      });
      return { url, objectStorageUrl, userId, productId, purchaseId };
    };

    if (headless) {
      const { url, objectStorageUrl, userId, productId } = await startBackend();
      phase = "native-scenario";
      const scenarioStarted = performance.now();
      if (photo) {
        await runHeadlessPhotoScenario(url, objectStorageUrl);
        if (purchase) {
          const { runWardrobeConvergenceScenario } =
            await import("../scenarios/wardrobe-convergence");
          const convergenceStarted = performance.now();
          await runWardrobeConvergenceScenario({
            databaseURL,
            origin: url.origin,
            artifacts,
            userId,
          });
          console.log(
            `[${lane}] Purchase and Product convergence ${(performance.now() - convergenceStarted).toFixed(0)}ms`,
          );
        }
      } else await runHeadlessProductScenario(url, productId);
      phases.push({
        name: "native-scenario",
        durationMs: Math.round(performance.now() - scenarioStarted),
      });
    } else {
      // Every worktree drives the same simulators; build the app first so Swift
      // compilation keeps full CPU, then overlap backend startup with simulator
      // boot, app install, and XCTest driver preparation.
      releaseDevice = await holdLock(NATIVE_DEVICE_LOCK);
      let device = await simulator();
      if (inputJourney && !process.env.CUBBY_E2E_AGENT_DEVICE) {
        const creation = path.join(artifacts, "disposable-simulator.txt");
        const name = `Synthetic Input ${simName}`;
        await run(
          "xcrun",
          [
            "simctl",
            "create",
            name,
            device.deviceTypeIdentifier,
            device.runtime,
          ],
          { stdoutFile: creation },
        );
        disposableSimulatorID = z
          .uuid()
          .parse(readFileSync(creation, "utf8").trim());
        device = {
          ...device,
          udid: disposableSimulatorID,
          name,
          state: "Shutdown",
        };
      }
      const nativeToolchain = execFileSync("xcodebuild", ["-version"], {
        cwd: repoRoot,
        encoding: "utf8",
      }).trim();
      xcodebuildVersion = nativeToolchain.replaceAll("\n", "; ");
      simulatorName = device.name;
      simulatorRuntime = device.runtime;
      const appPath = path.join(
        repoRoot,
        "apps/apple/DerivedData/Build/Products/Debug-iphonesimulator/Cubby.app",
      );
      const common = [
        "--platform",
        "ios",
        "--udid",
        device.udid,
        ...(process.env.GITHUB_ACTIONS === "true" ? ["--debug"] : []),
      ];
      const sharedInputDriver =
        inputJourney && process.env.CUBBY_E2E_AGENT_DEVICE
          ? sharedDeviceCommand("pnpm", ["exec", "agent-device", "snapshot"])
          : undefined;
      const session = sharedInputDriver
        ? sharedInputDriver.args[
            sharedInputDriver.args.indexOf("--session") + 1
          ]!
        : `cubby-sim-${simName}`;
      let driverPrepared = false;
      const buildNativeApp = async () => {
        const buildStarted = performance.now();
        // The journey workflow prepares Swift, Safari and CubbyFFI before launching this runner.
        if (process.env.GITHUB_ACTIONS !== "true")
          await run("pnpm", ["apple", "gen"]);
        nativeBuildSourceVersion = nativeSourceFingerprint({
          includeApp: true,
        });
        await run("bash", [
          path.join(repoRoot, "apps/apple/tooling/apple-check.sh"),
          "app",
        ]);
        nativeBuildBinary = path.join(appPath, "Cubby");
        phases.push({
          name: "native-build",
          durationMs: Math.round(performance.now() - buildStarted),
        });
      };
      const bootAndPrepareSimulator = async () => {
        // Simulator startup runs after Swift compilation finishes so it never
        // competes with Xcode's compiler workers on hosted runners.
        const bootStarted = performance.now();
        if (device.state !== "Booted")
          await run("xcrun", ["simctl", "boot", device.udid]);
        await run("xcrun", ["simctl", "bootstatus", device.udid, "-b"]);
        phases.push({
          name: "simulator-boot",
          durationMs: Math.round(performance.now() - bootStarted),
        });
        const installStarted = performance.now();
        const plist = path.join(appPath, "Info.plist");
        const originalPlist = inputJourney ? readFileSync(plist) : undefined;
        try {
          if (inputJourney) {
            await run("python3", [
              "-c",
              "import plistlib,sys; p=sys.argv[1]; d=plistlib.load(open(p,'rb')); d.update(UIFileSharingEnabled=True,LSSupportsOpeningDocumentsInPlace=True); plistlib.dump(d,open(p,'wb'))",
              plist,
            ]);
            writeFileSync(
              path.join(artifacts, "fixture-app-settings.json"),
              JSON.stringify(
                {
                  UIFileSharingEnabled: true,
                  LSSupportsOpeningDocumentsInPlace: true,
                  scope: "installed disposable simulator fixture only",
                },
                null,
                2,
              ),
            );
          }
          // App replacement does not need XCTest or an agent-device daemon.
          await run("xcrun", [
            "simctl",
            "uninstall",
            device.udid,
            "com.nickysemenza.cubby",
          ]);
          await run("xcrun", ["simctl", "install", device.udid, appPath]);
        } finally {
          if (originalPlist) writeFileSync(plist, originalPlist);
        }
        phases.push({
          name: "native-install",
          durationMs: Math.round(performance.now() - installStarted),
        });
        const driverStarted = performance.now();
        if (inputJourney)
          inputDriverSessionArgs = sharedInputDriver
            ? sharedInputDriver.args.slice(1)
            : [
                ...common,
                "--session",
                session,
                "--state-dir",
                path.join(artifacts, "agent-device-state"),
              ];
        try {
          await run("pnpm", [
            "exec",
            "agent-device",
            "prepare",
            "ios-runner",
            "--debug",
            ...(inputDriverSessionArgs ?? common),
            "--timeout",
            "240000",
          ]);
        } finally {
          phases.push({
            name: "native-driver-prepare",
            durationMs: Math.round(performance.now() - driverStarted),
          });
        }
        driverPrepared = true;
      };
      phase = "native-scenario";
      const scenarioStarted = performance.now();
      try {
        await buildNativeApp();
        const [backendResult, simulatorResult] = await Promise.allSettled([
          startBackend(),
          bootAndPrepareSimulator(),
        ]);
        const prepErrors: unknown[] = [];
        if (simulatorResult.status === "rejected")
          prepErrors.push(simulatorResult.reason);
        if (backendResult.status === "rejected")
          prepErrors.push(backendResult.reason);
        if (prepErrors.length === 1) throw prepErrors[0];
        if (prepErrors.length > 1)
          throw new AggregateError(
            prepErrors,
            `${lane} failed during parallel backend and simulator preparation`,
          );
        if (backendResult.status !== "fulfilled")
          throw new Error(`${lane} backend startup did not complete`);
        const { url, userId, productId, purchaseId } = backendResult.value;
        const launch = async () => {
          const launchStarted = performance.now();
          try {
            await run("xcrun", [
              "simctl",
              "launch",
              "--terminate-running-process",
              device.udid,
              "com.nickysemenza.cubby",
              "--cubby-e2e-server",
              url.origin,
            ]);
          } finally {
            phases.push({
              name: "native-launch",
              durationMs: Math.round(performance.now() - launchStarted),
            });
          }
        };
        if (inputJourney) {
          const pool = createPostgresPool({ connectionString: databaseURL });
          try {
            const { createSimulatorInputJourney } =
              await import("../scenarios/simulator-input-journey");
            const journey = await createSimulatorInputJourney({
              pool,
              userId,
              repoRoot,
              artifacts,
              deviceID: device.udid,
              session,
              common: inputDriverSessionArgs ?? common,
              agentDeviceCommand: sharedInputDriver?.command,
              run: (command, args, stdoutFile) =>
                run(command, args, { stdoutFile }),
            });
            await journey.installInputs();
            scenarioEvidence.push(...journey.inputs);
            await launch();
            scenarioEvidence.push(await journey.execute());
          } finally {
            await pool.end();
          }
        } else {
          await launch();
          if (qa) await runQaJourneys(common, launch);
          else
            await runNativeJourney(device.udid, common, productId, purchaseId);
        }
      } catch (error) {
        await run("xcrun", [
          "simctl",
          "io",
          device.udid,
          "screenshot",
          path.join(artifacts, "failure.png"),
        ]).catch(console.error);
        // Snapshot would retry the failed XCTest startup and hide its original cost.
        if (!driverPrepared) throw error;
        const diagnosticSession = `cubby-sim-diagnostic-${simName}`;
        const diagnosticArgs = inputDriverSessionArgs ?? [
          ...common,
          "--session",
          diagnosticSession,
        ];
        try {
          await run("pnpm", [
            "exec",
            "agent-device",
            "open",
            "com.nickysemenza.cubby",
            ...diagnosticArgs,
          ]);
          await run(
            "pnpm",
            [
              "exec",
              "agent-device",
              "snapshot",
              "--raw",
              "--json",
              ...diagnosticArgs,
            ],
            { stdoutFile: path.join(artifacts, "failure-ui-tree.ndjson") },
          );
        } catch (diagnosticError) {
          appendFileSync(
            path.join(artifacts, "diagnostic-error.txt"),
            String(diagnosticError),
          );
        } finally {
          await run(
            "pnpm",
            ["exec", "agent-device", "close", ...diagnosticArgs],
            { allowInterrupted: true },
          ).catch(console.error);
        }
        throw error;
      }
      phases.push({
        name: "native-scenario",
        durationMs: Math.round(performance.now() - scenarioStarted),
      });
    }
    signal.throwIfAborted();
    phase = "completed";
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
    writeFileSync(path.join(artifacts, "failure.txt"), String(error));
    console.error(`[${lane}] Failure artifacts: ${artifacts}`);
  } finally {
    const cleanupErrors = await cleanup();
    await releaseDevice?.().catch((error: unknown) => {
      cleanupErrors.push(
        error instanceof Error ? error : new Error(String(error)),
      );
    });
    if (cleanupErrors.length > 0) {
      phase = "cleanup";
      failure = new AggregateError(
        failure === undefined ? cleanupErrors : [failure, ...cleanupErrors],
        `${lane} failed with cleanup errors for ${simName}`,
      );
    }
  }
  failure = finishE2ERun(failure ?? signal.reason);
  if (failure !== undefined) throw failure;
}

await main();
