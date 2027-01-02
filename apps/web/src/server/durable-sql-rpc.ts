import { sha256HexSchema } from "@cubby/schemas/identifier-fields";
import { z } from "zod";

export const durableSqlBinding = z.enum([
  "AI_GATEWAY_EGRESS",
  "AI_RESPONSE_CACHE",
  // CALENDAR_FEED stays out: its SQLite holds the plaintext feed bearer token.
  "CHATGPT_PLAN",
  "CRON_GATE",
  "DB_FRESHNESS",
  // EXTERNAL_ACCOUNT stays out: its SQLite holds provider credentials.
  "IMAGE_PROCESSING",
  "PURCHASE_IMPORT_RUN",
  "USDA_RELEASE",
  "WEB_FETCH_EGRESS",
]);

export const durableSqlTarget = z.union([
  z.strictObject({
    binding: durableSqlBinding,
    id: sha256HexSchema,
  }),
  z.strictObject({
    binding: durableSqlBinding,
    name: z.string().min(1).max(200),
  }),
]);

export const durableSqlOperation = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("schema") }),
  z.strictObject({
    kind: z.literal("query"),
    sql: z.string().min(1).max(100_000),
    params: z.array(z.union([z.string(), z.number(), z.null()])).max(100),
    write: z.boolean(),
  }),
]);

export type DurableSqlOperation = z.infer<typeof durableSqlOperation>;
export type DurableSqlTarget = z.infer<typeof durableSqlTarget>;
export type DurableSqlCell = string | number | null | { base64: string };
export type DurableSqlResult =
  | {
      ok: true;
      columns: string[];
      rows: DurableSqlCell[][];
      rowsRead: number;
      rowsWritten: number;
      truncated: boolean;
    }
  | { ok: false; error: string };

export interface DurableSqlRpc {
  operatorSql(operation: DurableSqlOperation): DurableSqlResult;
}

export interface DurableSqlEntrypointRpc {
  execute(
    target: DurableSqlTarget,
    operation: DurableSqlOperation,
  ): Promise<DurableSqlResult>;
}
