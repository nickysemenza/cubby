import { Buffer } from "node:buffer";

import type {
  SqlStorageCursor,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import { createLogger } from "@cubby/worker-tracing";
import { scrubErrorMessage } from "@cubby/worker-tracing/scrub-error-message";
import { DurableObject } from "cloudflare:workers";

const sqlDoLog = createLogger("durable-sql-object");

import {
  durableSqlOperation,
  type DurableSqlCell,
  type DurableSqlOperation,
  type DurableSqlResult,
} from "./durable-sql-rpc";

const ROW_LIMIT = 100;
const BYTE_LIMIT = 1024 * 1024;
const encoder = new TextEncoder();

// SQLite accepts string-quoted table names as well as quoted identifiers.
const reservedName =
  /^(?:sqlite_|pragma_|_+cf_|__miniflare|__drizzle_migrations$|dbstat$)/iu;
const catalog = `SELECT type, name, tbl_name, sql FROM sqlite_schema
  WHERE lower(tbl_name) NOT GLOB 'sqlite_*' AND lower(tbl_name) NOT GLOB '_cf_*'
    AND lower(tbl_name) NOT GLOB '__cf_*' AND lower(tbl_name) NOT GLOB '__miniflare*'
    AND lower(tbl_name) != '__drizzle_migrations' AND sql IS NOT NULL
  ORDER BY tbl_name, type DESC, name LIMIT ${ROW_LIMIT + 1}`;

function admitStatement(
  input: Extract<DurableSqlOperation, { kind: "query" }>,
) {
  // Reject NUL before SQLite can interpret it as end-of-input.
  const tokens =
    /--[^\n]*|\/\*[\s\S]*?\*\/|\/\*|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[a-zA-Z0-9_]+|[\t\n\r\f ]+|[\s\S]/gu;
  if (input.sql.includes("\0")) throw new Error("Invalid SQL text.");
  let depth = 0;
  let ended = false;
  let first: string | undefined;
  let sql = "";
  for (const [token] of input.sql.matchAll(tokens)) {
    if (token === "/*") throw new Error("Unterminated SQL comment.");
    if (
      token.startsWith("--") ||
      token.startsWith("/*") ||
      /^[\t\n\r\f ]/u.test(token)
    ) {
      sql += " ";
      continue;
    }
    if (ended) throw new Error("Provide one SQL statement.");
    if (token === ";") {
      ended = true;
      continue;
    }
    if (token === "(") depth++;
    if (token === ")") depth--;
    if (depth < 0 || /^['"`[@:$]$/u.test(token) || token.charCodeAt(0) > 127)
      throw new Error(
        "Unsupported SQL syntax. Use balanced quotes, parentheses and positional bindings.",
      );
    if (
      reservedName.test(token.replace(/^['"`[]/u, "").replace(/['"`\]]$/u, ""))
    )
      throw new Error("Only application tables are available.");
    first ??= token.toUpperCase();
    sql += token;
  }
  if (depth !== 0) throw new Error("Unbalanced SQL parentheses.");
  if (input.write) {
    if (first !== "INSERT" && first !== "UPDATE" && first !== "DELETE")
      throw new Error("Write mode requires one INSERT, UPDATE or DELETE.");
    return sql;
  }
  if (first !== "SELECT" && first !== "WITH")
    throw new Error(
      "Read mode requires SELECT. Use --write for a data change.",
    );
  return `SELECT * FROM (\n${sql}\n) LIMIT ${ROW_LIMIT + 1}`;
}

function readResult(
  cursor: SqlStorageCursor<Record<string, SqlStorageValue>>,
  write: boolean,
): DurableSqlResult {
  const columns = cursor.columnNames;
  let bytes = encoder.encode(JSON.stringify(columns)).length;
  const rows: DurableSqlCell[][] = [];
  let truncated = false;
  for (const values of cursor.raw()) {
    if (!truncated && rows.length < ROW_LIMIT) {
      const row = values.map((value) =>
        value instanceof ArrayBuffer
          ? { base64: Buffer.from(value).toString("base64") }
          : value,
      );
      bytes += encoder.encode(JSON.stringify(row)).length + 1;
      if (bytes <= BYTE_LIMIT) {
        rows.push(row);
        continue;
      }
    }
    truncated = true;
    // Drain RETURNING to collect final write counts before the transaction commits.
    if (!write) break;
  }
  return {
    ok: true,
    columns,
    rows,
    rowsRead: cursor.rowsRead,
    rowsWritten: cursor.rowsWritten,
    truncated,
  };
}

export abstract class SqlDurableObject extends DurableObject<Env> {
  /** Override in alarm-driven DOs to rearm alarms after an operator `--write` SQL mutation. */
  protected onOperatorWrite?(): void | Promise<void>;

  operatorSql(input: DurableSqlOperation): DurableSqlResult {
    const operation = durableSqlOperation.safeParse(input);
    if (!operation.success)
      return { ok: false, error: "Invalid SQL operation." };
    try {
      const op = operation.data;
      const sql = op.kind === "schema" ? catalog : admitStatement(op);
      const isWrite = op.kind === "query" && op.write;
      const run = () =>
        readResult(
          this.ctx.storage.sql.exec(
            sql,
            ...(op.kind === "query" ? op.params : []),
          ),
          isWrite,
        );
      const result = isWrite ? this.ctx.storage.transactionSync(run) : run();
      if (isWrite && result.ok && this.onOperatorWrite) {
        const hook = this.onOperatorWrite.bind(this);
        this.ctx.waitUntil(
          Promise.resolve()
            .then(() => hook())
            .catch((error: unknown) => {
              sqlDoLog.warn("operator_write_hook_failed", {
                error: scrubErrorMessage(
                  error instanceof Error ? error.message : String(error),
                ),
              });
            }),
        );
      }
      return result;
    } catch (error) {
      return {
        ok: false,
        error: scrubErrorMessage(
          error instanceof Error ? error.message : String(error),
        ),
      };
    }
  }
}
