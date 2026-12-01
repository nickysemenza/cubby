import { createLogger } from "@cubby/worker-tracing";
import { scrubErrorMessage } from "@cubby/worker-tracing/scrub-error-message";
import { WorkerEntrypoint } from "cloudflare:workers";

import {
  durableSqlTarget,
  durableSqlOperation,
  type DurableSqlTarget,
  type DurableSqlOperation,
  type DurableSqlResult,
} from "./durable-sql-rpc";

const log = createLogger("durable-object-sql");

export class DurableObjectSql extends WorkerEntrypoint<Env> {
  async execute(
    target: DurableSqlTarget,
    operation: DurableSqlOperation,
  ): Promise<DurableSqlResult> {
    const parsedTarget = durableSqlTarget.safeParse(target);
    const parsedOperation = durableSqlOperation.safeParse(operation);
    if (!parsedTarget.success || !parsedOperation.success)
      return { ok: false, error: "Invalid SQL target or operation." };

    const { binding, id } = parsedTarget.data;
    const op = parsedOperation.data;
    const start = Date.now();
    let result: DurableSqlResult;
    try {
      const namespace = this.env[binding];
      using response = await namespace
        .get(namespace.idFromString(id))
        .operatorSql(op);
      result = { ...response };
    } catch (error) {
      const cause = scrubErrorMessage(
        error instanceof Error ? error.message : String(error),
      );
      result = {
        ok: false,
        error: `Durable Object RPC failed. Check the object before retrying a write. ${cause}`,
      };
    }
    log.info("execute", {
      binding,
      objectId: id,
      operation: op.kind === "query" && op.write ? "write" : op.kind,
      outcome: result.ok ? "success" : "error",
      durationMs: Date.now() - start,
      rowsRead: result.ok ? result.rowsRead : null,
      rowsWritten: result.ok ? result.rowsWritten : null,
    });
    return result;
  }
}
