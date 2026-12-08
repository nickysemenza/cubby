import { CF_ACCOUNT_ID } from "@cubby/shared/ai/gateway-metadata";
import { scrubErrorMessage } from "@cubby/worker-tracing/scrub-error-message";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { z } from "zod";

import { productionWorker } from "../../cloudflare.config.ts";
import {
  durableSqlBinding,
  durableSqlOperation,
  durableSqlTarget,
  type DurableSqlEntrypointRpc,
  type DurableSqlOperation,
  type DurableSqlResult,
  type DurableSqlTarget,
} from "../../src/server/durable-sql-rpc.ts";

const help = `Query one production Durable Object with Cloudflare operator credentials.

pnpm do-sql list [--binding BINDING]
pnpm do-sql schema --binding BINDING (--id OBJECT_ID | --name OBJECT_NAME)
pnpm do-sql query --binding BINDING (--id OBJECT_ID | --name OBJECT_NAME) --sql 'SELECT ...' [--params '[...]'] [--write]

Bindings: ${durableSqlBinding.options.join(", ")}
Writes accept one INSERT, UPDATE or DELETE. Parameters are positional strings, numbers or null.`;

function operatorHeaders(): HeadersInit {
  if (process.env.CLOUDFLARE_API_TOKEN)
    return { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` };
  try {
    const credentials = JSON.parse(
      execFileSync("wrangler", ["auth", "token", "--json"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    if (typeof credentials.token === "string")
      return { authorization: `Bearer ${credentials.token}` };
    if (
      typeof credentials.key === "string" &&
      typeof credentials.email === "string"
    )
      return {
        "X-Auth-Key": credentials.key,
        "X-Auth-Email": credentials.email,
      };
  } catch {
    // The child process output may contain the credential.
  }
  throw new Error("Authenticate with Wrangler or set CLOUDFLARE_API_TOKEN.");
}

const namespace = z.object({
  id: z.string(),
  class: z.string().optional(),
  script: z.string().optional(),
  use_sqlite: z.boolean().optional(),
  preview: z.unknown().optional(),
  dispatch_namespace: z.string().nullish(),
});
const listedObject = z.object({
  id: z.string().regex(/^[0-9a-f]{64}$/u),
  hasStoredData: z.boolean().optional(),
});

async function discover(binding: DurableSqlTarget["binding"] | undefined) {
  const headers = operatorHeaders();
  const base = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/workers/durable_objects/namespaces`;
  async function page<T extends z.ZodType>(suffix: string, item: T) {
    const response = await fetch(base + suffix, { headers });
    if (!response.ok)
      throw new Error(`Cloudflare discovery failed (HTTP ${response.status}).`);
    return z
      .object({
        success: z.literal(true),
        result: z.array(item),
        result_info: z
          .object({
            total_pages: z.number().optional(),
            cursor: z.string().nullish(),
            cursors: z.object({ after: z.string().nullish() }).optional(),
          })
          .optional(),
      })
      .parse(await response.json());
  }
  const namespaces: z.infer<typeof namespace>[] = [];
  const perPage = 1000;
  for (let index = 1; ; index++) {
    const batch = await page(`?page=${index}&per_page=${perPage}`, namespace);
    namespaces.push(...batch.result);
    if (
      batch.result_info?.total_pages !== undefined
        ? index >= batch.result_info.total_pages
        : batch.result.length < perPage
    )
      break;
  }
  return Promise.all(
    (binding ? [binding] : durableSqlBinding.options).map(async (name) => {
      const className = productionWorker.env[name].exportName;
      const matches = namespaces.filter(
        (ns) =>
          ns.class === className &&
          ns.script === productionWorker.name &&
          ns.use_sqlite === true &&
          !ns.preview &&
          !ns.dispatch_namespace,
      );
      const [ns] = matches;
      if (!ns || matches.length !== 1)
        throw new Error(
          `Expected one production SQLite namespace for ${name}, found ${matches.length}.`,
        );
      const objects: z.infer<typeof listedObject>[] = [];
      const search = new URLSearchParams({ limit: "1000" });
      const cursors = new Set<string>();
      for (;;) {
        const batch = await page(
          `/${encodeURIComponent(ns.id)}/objects?${search}`,
          listedObject,
        );
        objects.push(...batch.result);
        const next =
          batch.result_info?.cursors?.after ?? batch.result_info?.cursor;
        if (!next) break;
        if (cursors.has(next))
          throw new Error("Cloudflare repeated its object list cursor.");
        cursors.add(next);
        search.set("cursor", next);
      }
      return { binding: name, className, objects };
    }),
  );
}

async function execute(
  target: DurableSqlTarget,
  op: DurableSqlOperation,
): Promise<DurableSqlResult> {
  process.env.WRANGLER_LOG = "error";
  const [{ maybeStartOrUpdateRemoteProxySession }, { Miniflare }] =
    await Promise.all([import("wrangler"), import("miniflare")]);
  const name = "cubby-durable-sql-operator";
  const env = {
    SQL: {
      type: "worker",
      worker: productionWorker.name,
      exportName: "DurableObjectSql",
      dev: { remote: true },
    },
  } as const;
  const remote = await maybeStartOrUpdateRemoteProxySession({
    target: "cf",
    name,
    account_id: CF_ACCOUNT_ID,
    env,
  });
  if (!remote)
    throw new Error("Cloudflare remote binding session unavailable.");
  const proxy = remote.session;
  try {
    const runtime = new Miniflare({
      cf: false,
      host: "127.0.0.1",
      port: 0,
      workers: [
        {
          config: {
            name,
            compatibilityDate: productionWorker.compatibilityDate,
            env,
            manifest: {
              mainModule: "operator.mjs",
              modules: {
                "operator.mjs": { type: "esm", contents: "export default {}" },
              },
            },
          },
          dev: {
            remoteProxyConnectionString: proxy.remoteProxyConnectionString,
          },
        },
      ],
    });
    try {
      const { SQL } = await runtime.getBindings<{
        SQL: DurableSqlEntrypointRpc;
      }>();
      // Materialize the reply while Miniflare can still resolve the RPC stub.
      return JSON.parse(JSON.stringify(await SQL.execute(target, op)));
    } finally {
      await runtime.dispose();
    }
  } finally {
    await proxy.dispose();
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      binding: { type: "string" },
      id: { type: "string" },
      name: { type: "string" },
      sql: { type: "string" },
      params: { type: "string" },
      write: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(help);
    return;
  }
  const [command] = positionals;
  if (
    positionals.length !== 1 ||
    !["list", "schema", "query"].includes(command ?? "")
  )
    throw new Error("Choose list, schema or query. See --help.");
  const binding = durableSqlBinding.optional().safeParse(values.binding);
  if (!binding.success) throw new Error("Unknown binding. See --help.");
  if (
    command !== "query" &&
    (values.sql !== undefined ||
      values.params !== undefined ||
      values.write !== undefined)
  )
    throw new Error("Only query accepts --sql, --params and --write.");
  if (command === "list") {
    if (values.id !== undefined || values.name !== undefined)
      throw new Error("list accepts only --binding.");
    console.log(JSON.stringify(await discover(binding.data)));
    return;
  }
  const target = durableSqlTarget.safeParse(
    values.name !== undefined
      ? { binding: binding.data, name: values.name }
      : { binding: binding.data, id: values.id },
  );
  if (!target.success)
    throw new Error(
      "Provide --binding and either --name or the 64-character --id from list.",
    );
  let params: unknown;
  try {
    params = JSON.parse(values.params ?? "[]");
  } catch {
    throw new Error("--params must be a JSON array.");
  }
  const op = durableSqlOperation.safeParse(
    command === "schema"
      ? { kind: "schema" }
      : {
          kind: "query",
          sql: values.sql,
          params,
          write: values.write === true,
        },
  );
  if (!op.success)
    throw new Error(
      "Provide --sql and an optional array of positional strings, numbers or null.",
    );
  if ("id" in target.data) {
    const targetId = target.data.id;
    const [ns] = await discover(target.data.binding);
    if (!ns?.objects.some((object) => object.id === targetId))
      throw new Error(
        "Object ID was not listed in the selected production namespace.",
      );
  }
  let result;
  try {
    result = await execute(target.data, op.data);
  } catch (cause) {
    throw new Error(
      op.data.kind === "query" && op.data.write
        ? "Cloudflare RPC failed. Verify the object's state before retrying the write."
        : "Cloudflare RPC failed. Check operator permissions and the deployed DurableObjectSql entrypoint.",
      { cause },
    );
  }
  if (!result.ok) throw new Error(result.error);
  console.log(JSON.stringify({ ...target.data, ...result }));
}

main().catch((error: unknown) => {
  console.error(
    scrubErrorMessage(error instanceof Error ? error.message : String(error)),
  );
  if (error instanceof Error && error.cause !== undefined)
    console.error(
      scrubErrorMessage(
        error.cause instanceof Error
          ? error.cause.message
          : String(error.cause),
      ),
    );
  process.exitCode = 1;
});
