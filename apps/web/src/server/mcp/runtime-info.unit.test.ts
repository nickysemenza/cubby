import { runtimeInfoSchema } from "@cubby/schemas/maintenance";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, expect, it } from "vitest";

import { getRuntimeInfo, setCfEnv } from "~/server/cf-env";

import { createMcpServer } from "./server";

// Synthetic deployment values only.
const productionEnv = fromPartial<Env>({
  NODE_ENV: "production",
  APP_ORIGIN: "https://cubby.example.test",
  USDA_ACTIVE_RELEASE: "2026-04",
  CUBBY_SOURCE_COMMIT: "abc1234",
  CUBBY_SOURCE_BRANCH: "main",
  CUBBY_SOURCE_DATE: "2026-12-03T09:30:00-08:00",
  CF_VERSION_METADATA: {
    id: "00000000-0000-4000-8000-000000000001",
    tag: "abc1234def5678abc1234def5678abc1234def56",
    timestamp: "2026-12-03T18:00:00.000Z",
  },
  AI: fromPartial({}),
  VECTORIZE: fromPartial({}),
  MEDIA_BUCKET: fromPartial({}),
});

afterEach(() => setCfEnv(undefined));

it("reads a Cloudflare deployment from the in-memory environment", () => {
  const night = new Date("2026-12-04T08:00:00Z"); // 00:00 Pacific
  const info = runtimeInfoSchema.parse(getRuntimeInfo(productionEnv, night));
  expect(info).toEqual({
    release: {
      commit: "abc1234",
      fullCommit: "abc1234def5678abc1234def5678abc1234def56",
      branch: "main",
      commitDate: "2026-12-03T17:30:00.000Z",
      sentryRelease: "cubby@abc1234",
    },
    worker: {
      runtime: "cloudflare",
      environment: "production",
      versionId: "00000000-0000-4000-8000-000000000001",
      deployedAt: "2026-12-03T18:00:00.000Z",
      appOrigin: "https://cubby.example.test",
      usdaActiveRelease: "2026-04",
    },
    clock: {
      serverTime: "2026-12-04T08:00:00.000Z",
      timezone: "America/Los_Angeles",
      quietHoursActive: true,
      quietHoursUntil: "2026-12-04T15:00:00.000Z",
    },
    bindings: {
      ai: true,
      vectorize: true,
      docsSearch: false,
      browser: false,
      backgroundQueue: false,
      telemetryQueue: false,
      telemetry: false,
      shopAccount: false,
      householdMachinery: false,
      providerGate: false,
      runActor: false,
      usdaRelease: false,
      mediaBucket: true,
      images: false,
    },
  });
});

it("falls back to the Node runtime outside a Worker", () => {
  const noon = new Date("2026-12-04T20:00:00Z");
  const info = runtimeInfoSchema.parse(getRuntimeInfo(undefined, noon));
  expect(info.release).toMatchObject({
    commit: "unknown",
    fullCommit: null,
    commitDate: null,
  });
  expect(info.worker).toMatchObject({
    runtime: "node",
    versionId: null,
    deployedAt: null,
    appOrigin: null,
  });
  expect(info.clock).toMatchObject({
    quietHoursActive: false,
    quietHoursUntil: null,
  });
  expect(Object.values(info.bindings).every((bound) => !bound)).toBe(true);
});

async function serverVersion() {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = createMcpServer();
  const client = new Client({ name: "runtime-info-test", version: "1.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  try {
    return client.getServerVersion()?.version;
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

it("reports the deployed commit in production and marks other environments dev", async () => {
  setCfEnv(productionEnv);
  expect(await serverVersion()).toBe("abc1234");
  setCfEnv(
    fromPartial<Env>({
      NODE_ENV: "development",
      CUBBY_SOURCE_COMMIT: "abc1234",
    }),
  );
  expect(await serverVersion()).toBe("dev-abc1234");
});
