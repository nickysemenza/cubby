import type { SqlStorage } from "@cloudflare/workers-types";
import { z } from "zod";

import { redactAgentValue } from "./transcript-value";

const MAX_BYTES = 16 * 1024 * 1024;

// Private to this Run. Never place the body in a streaming snapshot or prompt.
export function saveCallDetail(sql: SqlStorage, ref: string, value: unknown) {
  const body = JSON.stringify(redactAgentValue(z.json().parse(value)));
  const bytes = new TextEncoder().encode(body).byteLength;
  sql.exec(
    "CREATE TABLE IF NOT EXISTS cubby_call_detail (ref TEXT PRIMARY KEY, bytes INTEGER NOT NULL, body TEXT NOT NULL)",
  );
  sql.exec(
    "INSERT INTO cubby_call_detail(ref,bytes,body) SELECT ?,?,? WHERE (SELECT coalesce(sum(bytes),0) FROM cubby_call_detail) + ? <= ? ON CONFLICT(ref) DO NOTHING",
    ref,
    bytes,
    body,
    bytes,
    MAX_BYTES,
  );
  return (
    sql.exec("SELECT 1 FROM cubby_call_detail WHERE ref=?", ref).toArray()
      .length > 0
  );
}

export function storedCallDetail(sql: SqlStorage, ref: string) {
  const present = sql
    .exec(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='cubby_call_detail'",
    )
    .toArray().length;
  const row = present
    ? sql
        .exec<{ body: string }>(
          "SELECT body FROM cubby_call_detail WHERE ref=?",
          ref,
        )
        .toArray()[0]
    : undefined;
  return new Response(row?.body ?? '{"error":"Call details unavailable"}', {
    status: row ? 200 : 404,
    headers: {
      "content-type": "application/json",
      "cache-control": "private, no-store",
    },
  });
}
