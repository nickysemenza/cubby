/**
 * CPU of the first request a fresh isolate serves, per route, with real
 * authentication, a real database and the unmodified built Worker.
 *
 *   pnpm --dir apps/web bench:cold
 *   ... bench:cold --runs 5 --routes discover,home --bundle <workers/default>
 *
 * CPU is the whole workerd process, read from `ps` in 10 ms steps. Startup
 * subtracts an empty Worker. Compare builds: production takes about 1.6 to 2
 * times as long.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Miniflare } from "miniflare";
import { z } from "zod";

import { createPostgresPool } from "#web/tooling/db/postgres-pool.ts";
import { prepareTemplate } from "#web/tooling/test/test-database-lease.ts";
import { installBuildConstants } from "#web/tests/e2e/support/build-constants.ts";

const webRoot = path.resolve(import.meta.dirname, "../..");
const SECRET = "cold-request-bench-synthetic";
// The built Worker verifies tokens against its production identifiers.
const ISSUER = "https://cubby.nickysemenza.com/api/auth";
const RESOURCE = "https://cubby.nickysemenza.com/api/mcp";
const PROTOCOL = "2026-07-28";

/** Bindings local workerd cannot answer, or whose absence selects plain values. */
const UNSUPPORTED = new Set([
  "secrets-store-secret",
  "secret",
  "artifacts",
  "vectorize",
  "ai-search",
  "ai",
  "images",
  "browser",
  "otlp",
  "worker",
]);

const workerConfig = z.looseObject({
  compatibilityDate: z.string(),
  compatibilityFlags: z.array(z.string()),
  env: z.record(z.string(), z.looseObject({ type: z.string() })),
  exports: z.record(z.string(), z.looseObject({ type: z.string() })),
  manifest: z.looseObject({
    mainModule: z.string(),
    modules: z.record(z.string(), z.looseObject({ type: z.string() })),
  }),
});

type MiniflareOptions = ConstructorParameters<typeof Miniflare>[0];

function loadBundle(directory: string) {
  const { manifest, ...config } = workerConfig.parse(
    JSON.parse(
      readFileSync(path.join(directory, "worker.config.json"), "utf8"),
    ),
  );
  const modules = Object.fromEntries(
    Object.entries(manifest.modules).map(([file, module]) => {
      const bytes = readFileSync(path.join(directory, "bundle", file));
      return [
        file,
        {
          type: module.type,
          contents:
            module.type === "esm"
              ? bytes.toString("utf8")
              : new Uint8Array(bytes),
        },
      ];
    }),
  );
  return { config, mainModule: manifest.mainModule, modules };
}
type Bundle = ReturnType<typeof loadBundle>;

const textVar = (value: string) => ({ type: "text", value });

function startWorker(
  bundle: Bundle,
  databaseUrl: string,
  mainModule = bundle.mainModule,
) {
  const env = Object.fromEntries(
    Object.entries(bundle.config.env)
      .filter(([, binding]) => !UNSUPPORTED.has(binding.type))
      .map(([name, binding]) => [
        name,
        binding.type === "hyperdrive"
          ? { ...binding, dev: { connectionString: databaseUrl } }
          : binding,
      ]),
  );
  const options = {
    cf: false,
    host: "127.0.0.1",
    port: 0,
    workers: [
      {
        config: {
          name: "cubby",
          compatibilityDate: bundle.config.compatibilityDate,
          compatibilityFlags: bundle.config.compatibilityFlags,
          manifest: { mainModule, modules: bundle.modules },
          env: {
            ...env,
            ALLOW_SIGNUP: textVar("true"),
            INSECURE_AUTH_COOKIES: textVar("true"),
            E2E_AUTH_TEST_MODE: textVar("true"),
            DATABASE_URL: textVar(databaseUrl),
            BETTER_AUTH_SECRET: textVar(SECRET),
            AI_GATEWAY_API_KEY: textVar(""),
            LEXICAL_SEARCH_INDEX: textVar(""),
            UPC_UPSTREAM_DISABLED: textVar("true"),
            CUBBY_SOURCE_COMMIT: textVar("0".repeat(40)),
            CUBBY_SOURCE_BRANCH: textVar("bench"),
            CUBBY_SOURCE_DATE: textVar("2026-01-01T00:00:00Z"),
          },
          exports: Object.fromEntries(
            Object.entries(bundle.config.exports).filter(
              ([, value]) => value.state !== "deleted",
            ),
          ),
        },
        dev: {
          outboundService: {
            type: "fetcher",
            handler: () => new Response("blocked", { status: 403 }),
          },
        },
      },
    ],
  };
  // SAFETY: the build output's own Worker config shape, which Miniflare
  // validates again when it starts.
  return new Miniflare(options as unknown as MiniflareOptions);
}

function parsePsCpuSeconds(raw: string): number {
  const dashIndex = raw.indexOf("-");
  const days = dashIndex === -1 ? 0 : Number(raw.slice(0, dashIndex));
  const timePart = dashIndex === -1 ? raw : raw.slice(dashIndex + 1);
  const timeSeconds = timePart
    .split(":")
    .map(Number)
    .reduce((total, part) => total * 60 + part, 0);
  return days * 86_400 + timeSeconds;
}

/** CPU milliseconds used so far by the workerd processes this process started. */
function workerdCpu(): number {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,cputime=,comm="], {
    encoding: "utf8",
  })
    .split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .filter((row) => row.length > 3);
  const own = new Set([String(process.pid)]);
  for (let size = 0; size !== own.size;) {
    size = own.size;
    for (const [pid, parent] of rows) if (own.has(parent!)) own.add(pid!);
  }
  const seconds = rows
    .filter((row) => own.has(row[0]!) && row[3]!.includes("workerd"))
    .map((row) => parsePsCpuSeconds(row[2]!))
    .reduce((total, value) => total + value, 0);
  return Math.round(seconds * 1000);
}

const settle = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

const STARTUP_MAIN = "startup-probe.js";
const ANSWER = `export default { fetch: () => new Response("ok") };`;
const EMPTY: Bundle = {
  config: {
    compatibilityDate: "2026-09-19",
    compatibilityFlags: ["nodejs_compat"],
    env: {},
    exports: {},
  },
  mainModule: STARTUP_MAIN,
  modules: { [STARTUP_MAIN]: { type: "esm", contents: ANSWER } },
};

/** Process CPU to start a Worker whose own handler never runs. */
async function startupCpu(bundle: Bundle, databaseUrl: string) {
  const probe =
    bundle === EMPTY
      ? bundle
      : {
          ...bundle,
          modules: {
            ...bundle.modules,
            [STARTUP_MAIN]: {
              type: "esm",
              // A local default export wins over the entry's.
              contents: `export * from "./${bundle.mainModule}";\n${ANSWER}`,
            },
          },
        };
  const before = workerdCpu();
  const mf = startWorker(probe, databaseUrl, STARTUP_MAIN);
  try {
    await mf.ready;
    await mf.dispatchFetch("http://localhost/");
    return workerdCpu() - before;
  } finally {
    await mf.dispose();
  }
}

const jsonErrorEnvelope = z.object({
  ok: z.boolean().optional(),
  isError: z.boolean().optional(),
  error: z.record(z.string(), z.unknown()).optional(),
  result: z.object({ isError: z.boolean().optional() }).optional(),
});

function hasJsonErrorEnvelope(body: string): boolean {
  const trimmed = body.trimStart();
  if (!trimmed.startsWith("{")) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // SILENT: non-JSON text is checked via response.ok alone.
    return false;
  }
  const envelope = jsonErrorEnvelope.safeParse(parsed);
  if (!envelope.success) return false;
  return (
    envelope.data.ok === false ||
    envelope.data.isError === true ||
    envelope.data.error !== undefined ||
    envelope.data.result?.isError === true
  );
}

/** The body, once it is known to be a success: JSON-RPC errors answer 200. */
async function answered(response: Response): Promise<string> {
  const body = await response.text();
  if (!response.ok || hasJsonErrorEnvelope(body))
    throw new Error(`Request failed: ${response.status} ${body.slice(0, 500)}`);
  return body;
}

/** Process CPU of one request to a Worker that has only started. */
async function firstRequestCpu(
  bundle: Bundle,
  databaseUrl: string,
  request: Send,
) {
  const mf = startWorker(bundle, databaseUrl);
  try {
    const { origin } = await mf.ready;
    await settle(700);
    const before = workerdCpu();
    await answered(await request(origin));
    await settle(250);
    return workerdCpu() - before;
  } finally {
    await mf.dispose();
  }
}

type Send = (origin: string) => Promise<Response>;

interface Session {
  cookie: string;
  token: string;
}

/** Call a browser operation as the signed-in member. */
const operation =
  (cookie: string, name: string, input: unknown): Send =>
  (origin) =>
    fetch(`${origin}/api/operations/${name}`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ operation: name, input }),
    });

function routes({ cookie, token }: Session): Record<string, Send> {
  const rpc =
    (
      method: string,
      params: { name?: string; arguments?: unknown } = {},
    ): Send =>
    (origin) =>
      fetch(`${origin}/api/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": PROTOCOL,
          "mcp-method": method,
          ...(params.name && { "mcp-name": params.name }),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": PROTOCOL,
              "io.modelcontextprotocol/clientCapabilities": {},
              "io.modelcontextprotocol/clientInfo": {
                name: "cold-request-bench",
                version: "1",
              },
            },
          },
        }),
      });
  const call = (name: string, action: string, input: unknown) =>
    rpc("tools/call", { name, arguments: { action, input } });
  return {
    discover: rpc("server/discover"),
    "tools-list": rpc("tools/list"),
    "entity-read": call("entity_read", "list", { entity: "product" }),
    search: call("search_read", "global", { query: "synthetic" }),
    "entity-list": operation(cookie, "entity.list", {
      entity: "product",
      filters: {},
    }),
    home: (origin) => fetch(origin, { headers: { cookie } }),
  };
}

/** Sign a member in, seed synthetic records and mint an MCP access token. */
async function seed(bundle: Bundle, databaseUrl: string): Promise<Session> {
  const mf = startWorker(bundle, databaseUrl);
  const pool = createPostgresPool({ connectionString: databaseUrl });
  try {
    const { origin } = await mf.ready;
    const signUp = await fetch(`${origin}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        email: "bench@example.test",
        password: "synthetic-password-1",
        name: "Synthetic Member",
      }),
    });
    // The signed session snapshot expires; keep only the session token.
    const cookie = signUp.headers
      .getSetCookie()
      .map((value) => value.split(";")[0]!)
      .filter((value) => !value.includes("session_data"))
      .join("; ");
    const { user } = z
      .object({ user: z.object({ id: z.string() }) })
      .parse(JSON.parse(await answered(signUp)));
    const create = async (entity: string, data: Record<string, unknown>) =>
      answered(
        await operation(cookie, "entity.mutate", {
          action: "create",
          entity,
          data,
        })(origin),
      );
    // An agent credential acts only for a household party.
    await create("ledgerParty", { name: "Synthetic Member", kind: "member" });
    await pool.query(
      `update "LedgerParty" set "userId" = $1 where "name" = 'Synthetic Member'`,
      [user.id],
    );
    for (let index = 0; index < 40; index++)
      await create("product", { name: `Synthetic product ${index}` });
    const { publicKey, privateKey } = await generateKeyPair("EdDSA", {
      crv: "Ed25519",
      extractable: true,
    });
    const kid = crypto.randomUUID();
    await pool.query(
      `insert into "jwks" ("id","public_key","private_key","created_at","alg","crv") values ($1,$2,'unused',now(),'EdDSA','Ed25519')`,
      [kid, JSON.stringify(await exportJWK(publicKey))],
    );
    const token = await new SignJWT({ azp: "synthetic-client" })
      .setProtectedHeader({ alg: "EdDSA", kid })
      .setSubject(user.id)
      .setIssuer(ISSUER)
      .setAudience(RESOURCE)
      .setIssuedAt()
      .setExpirationTime("6h")
      .sign(privateKey);
    return { cookie, token };
  } finally {
    await pool.end();
    await mf.dispose();
  }
}

const median = (values: readonly number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)]!;
async function main() {
  const { values } = parseArgs({
    options: {
      routes: { type: "string" },
      bundle: {
        type: "string",
        default: path.join(webRoot, ".cloudflare/output/v1/workers/default"),
      },
      runs: { type: "string", default: "3" },
    },
  });
  const bundle = loadBundle(path.resolve(values.bundle));
  installBuildConstants();
  process.env.E2E_TEST_USER_EMAIL ||= "bench@example.test";
  process.env.E2E_TEST_USER_PASSWORD ||= "synthetic-password-1";
  const { createE2EDatabase } =
    await import("#web/tests/e2e/support/e2e-database.ts");
  await prepareTemplate("browser");
  await using cleanup = new AsyncDisposableStack();
  const lease = await createE2EDatabase();
  cleanup.defer(lease.close);
  const available: Record<string, Send> = routes(
    await seed(bundle, lease.databaseUrl),
  );
  const measured: Record<string, () => Promise<number>> = {
    startup: async () =>
      (await startupCpu(bundle, lease.databaseUrl)) -
      (await startupCpu(EMPTY, lease.databaseUrl)),
  };
  for (const name of values.routes?.split(",") ?? Object.keys(available)) {
    const request = available[name];
    if (!request) throw new Error(`Unknown route ${name}`);
    measured[name] = () => firstRequestCpu(bundle, lease.databaseUrl, request);
  }
  process.env.MINIFLARE_WORKERD_V8_FLAGS = "--single-threaded";
  const rows = [];
  for (const [route, measure] of Object.entries(measured)) {
    const runs: number[] = [];
    for (let run = 0; run < Number(values.runs); run++)
      runs.push(await measure());
    rows.push({ route, "median ms": median(runs), runs: runs.join(" ") });
  }
  console.table(rows);
}

await main();
