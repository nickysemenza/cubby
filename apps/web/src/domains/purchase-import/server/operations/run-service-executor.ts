import { Buffer } from "node:buffer";

import { z } from "zod";

import type { ProductResearchService } from "~/domains/purchase-agent/server/service/product-research";
import { sleep } from "~/lib/retry";
import { toPublicErrorPayload } from "~/server/errors/app-error";
import { unreportedReason } from "~/server/errors/unreported-error";
import {
  currentIsolateId,
  memoryCheckpoint,
  withWorkerInvocation,
} from "~/server/observability/isolate-activity";

import {
  REMOTE_RUN_SERVICES,
  type RunServiceAnswer,
  type RunServiceCaller,
  type RunServiceFailure,
  type RunServiceRpc,
} from "./run-service-rpc";

/** Load the first page's executor modules while the coordinator starts. */
export async function prepareRepairServices(): Promise<void> {
  memoryCheckpoint("service.prepare.start");
  await Promise.all([
    import("./agent-services"),
    import("~/server/http/authenticate"),
    import("~/server/mcp/private-repair-read").then(
      ({ prepareRepairContextRead }) => prepareRepairContextRead(),
    ),
  ]);
  memoryCheckpoint("service.prepare.ready");
}

/** How long the coordinator has to confirm its claim before a call is refused. */
const CLAIM_ANSWER_MS = 5_000;

const turnSchema = z.strictObject({
  runId: z.uuid(),
  token: z.string().min(1),
  generation: z.string().min(1),
  callerIsolateId: z.string(),
});
const requestSchema = z.strictObject({
  url: z.string(),
  method: z.string(),
  headers: z.array(z.tuple([z.string(), z.string()])),
  body: z.instanceof(ArrayBuffer).optional(),
});
const placedCallSchema = z.strictObject({
  turn: turnSchema.extend({ agentId: z.string().min(1) }),
  method: z.enum(REMOTE_RUN_SERVICES),
  args: z.array(z.unknown()),
});
const placedMcpRequestSchema = requestSchema.extend({
  body: z.base64().optional(),
});

/** Executes in the fetch invocation so placement applies to the database work. */
export async function executePlacedRunService(
  request: Request,
  env: Env,
  ctx: { waitUntil(promise: Promise<unknown>): void },
): Promise<Response> {
  const {
    turn: { agentId, ...turn },
    method,
    args,
  } = placedCallSchema.parse(await request.json());
  if (method === "mcpFetch") {
    const { body, ...input } = placedMcpRequestSchema.parse(args[0]);
    args[0] = {
      ...input,
      body:
        body === undefined
          ? undefined
          : Uint8Array.from(Buffer.from(body, "base64")).buffer,
    };
  }
  const canceled =
    Promise.withResolvers<Awaited<ReturnType<RunServiceCaller["canceled"]>>>();
  const { signal } = request;
  const abort = () => {
    const reason = signal.reason;
    const { name, message } =
      reason instanceof Error
        ? reason
        : new DOMException("The call was canceled.", "AbortError");
    canceled.resolve({ name, message });
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    const answer = await executeRunServiceCall(env, ctx, turn, method, args, {
      holds: async () =>
        env.PURCHASE_IMPORT_RUN.getByName(agentId).holdsClaim(
          turn.token,
          turn.generation,
        ),
      canceled: () => canceled.promise,
    });
    if (!answer.ok || !(answer.value instanceof Response))
      return Response.json(answer);
    const { value } = answer;
    return Response.json({
      ok: true,
      value: {
        status: value.status,
        statusText: value.statusText,
        headers: [...value.headers],
        body:
          value.body === null
            ? null
            : Buffer.from(await value.arrayBuffer()).toString("base64"),
      },
    });
  } finally {
    signal.removeEventListener("abort", abort);
    canceled.resolve(null);
  }
}

function failure(thrown: unknown): RunServiceFailure {
  const error = thrown instanceof Error ? thrown : new Error(String(thrown));
  const why = unreportedReason(error);
  const { code, reason } = toPublicErrorPayload(error);
  return {
    // `unreportedReason` knows a superseded claim by this name alone.
    name: why === "superseded" ? "ClaimLapsedError" : error.name,
    message: error.message,
    ...(code !== undefined && { code }),
    ...(reason !== undefined && { reason }),
    retryable: why === "retryable" || why === "deferred",
  };
}

/**
 * Executes one Run's Cubby call outside its coordinator Durable Object, in an
 * isolate without Pi's heap. Only this Worker's own bindings reach it. The
 * caller names a Run and its turn; every authority check of `runServicesFor`
 * (grant, owner, status, scope, generation) reads Postgres here, behind the
 * coordinator fence, which this side cannot omit.
 */
export async function executeRunServiceCall(
  env: Env,
  ctx: { waitUntil(promise: Promise<unknown>): void },
  ...[rawTurn, rawMethod, args, caller]: Parameters<RunServiceRpc["call"]>
): Promise<RunServiceAnswer> {
  const turn = turnSchema.safeParse(rawTurn);
  const method = z.enum(REMOTE_RUN_SERVICES).safeParse(rawMethod);
  const execute = async () => {
    memoryCheckpoint("service.start", {
      sameIsolate: Number(turn.data?.callerIsolateId === currentIsolateId()),
    });
    if (!turn.success || !method.success)
      throw new Error("Invalid Run service call.");
    const { runId, token, generation } = turn.data;
    const { runServicesFor, fenceDispatchOnDb } =
      await import("./agent-services");
    const abort = new AbortController();
    void caller.canceled().then(
      (reason) =>
        reason && abort.abort(new DOMException(reason.message, reason.name)),
      (error: unknown) => abort.abort(error),
    );
    const services = runServicesFor(env, ctx, runId, {
      fence: async (db) => {
        // Postgres knows the dispatch, only the coordinator its claim.
        const probe = new AbortController();
        const held = await Promise.race([
          caller.holds().catch(() => false),
          sleep(
            CLAIM_ANSWER_MS,
            AbortSignal.any([abort.signal, probe.signal]),
          ).then(() => false),
        ]).finally(() => probe.abort());
        if (!held) throw new Error("Coordinator has no Pass claim");
        abort.signal.throwIfAborted();
        await fenceDispatchOnDb(db, runId, token, generation);
      },
      claimToken: () => token,
    });
    const [input, model] = args;
    switch (method.data) {
      case "productResearchReserve":
      case "productResearchVerify": {
        const research = services.productResearch;
        if (!research) throw new Error("Product research is unavailable.");
        // SAFETY: the client sends the corresponding ProductResearchService input.
        return method.data === "productResearchReserve"
          ? research.reserve(
              input as Parameters<ProductResearchService["reserve"]>[0],
            )
          : research.verify(
              input as Parameters<ProductResearchService["verify"]>[0],
            );
      }
      case "mcpFetch": {
        const { url, ...init } = requestSchema.parse(input);
        return services.mcpFetch(
          new Request(url, init),
          z.string().parse(model),
        );
      }
      case "readRepair":
      case "writeRepair":
      case "receiptWork":
        return (
          services[method.data] as (
            input: unknown,
            model: string,
            signal: AbortSignal,
          ) => Promise<unknown>
        )(input, z.string().parse(model), abort.signal);
      default:
        // SAFETY: each of these services parses its one argument itself.
        return (services[method.data] as (input: unknown) => Promise<unknown>)(
          input,
        );
    }
  };
  try {
    const value = await withWorkerInvocation(
      `run-service.${method.data ?? "invalid"}`,
      execute,
      {
        "cubby.workload": "rpc",
        ...(turn.success && { "cubby.run.id": turn.data.runId }),
      },
    );
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: failure(error) };
  }
}
