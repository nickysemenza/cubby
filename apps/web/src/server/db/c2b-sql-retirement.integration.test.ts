import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { rekeyMergedVendorOrders } from "~/domains/purchase-money/server/repo/order-identity";
import { unwrapDb, withTransaction } from "~/server/db/helpers/core";
import {
  guardOwnedWrites,
  withDecisionScopeRekey,
} from "~/server/db/owned-columns";
import { decision, runStep } from "~/server/db/schema";
import { refreshSearchDocument } from "~/server/generic/search/repo/search-document";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

describe("Wave C2b-1 SQL function retirement and SearchDocument prefix vector writer", () => {
  const ctx = withTestDb();

  it("retires cubby_move_order_scope_keys while keeping search_name_prefixes live until C2b-2 cutover", async () => {
    const procs = await unwrapDb(ctx.db).execute<{ proname: string }>(
      sql`
        SELECT p.proname
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN ('search_name_prefixes', 'cubby_move_order_scope_keys')
        ORDER BY p.proname
      `,
      "objects",
    );
    expect(procs).toEqual([{ proname: "search_name_prefixes" }]);
  });

  it("maintains SearchDocument.namePrefixVector on writes and heals null/stale rows even when sourceHash is unchanged", async () => {
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic C2b Product",
        aliases: ["Alpha.Prefix.Needle", "Beta.Prefix.Token"],
      }),
      ctx.actor,
    );
    await refreshSearchDocument(ctx.db, "product", product.entityId);

    const entityKind = "product";
    const checkParity = async () => {
      const rows = await unwrapDb(ctx.db).execute<{
        matches: boolean;
        hasVector: boolean;
      }>(
        sql`
          SELECT "namePrefixVector" IS NOT DISTINCT FROM search_name_prefixes(aliases || keywords) AS matches,
                 "namePrefixVector" IS NOT NULL AS "hasVector"
          FROM "SearchDocument"
          WHERE "entityKind" = ${entityKind} AND "entityId" = ${product.entityId}::uuid
        `,
        "objects",
      );
      return rows[0];
    };

    expect(await checkParity()).toEqual({ matches: true, hasVector: true });

    // Simulate a predecessor insert/update leaving namePrefixVector NULL or stale
    // while sourceHash stays unchanged; refreshSearchDocument must heal it.
    await unwrapDb(ctx.db).execute(
      sql`
        UPDATE "SearchDocument"
        SET "namePrefixVector" = NULL
        WHERE "entityKind" = ${entityKind} AND "entityId" = ${product.entityId}::uuid
      `,
    );
    expect(await checkParity()).toEqual({ matches: false, hasVector: false });

    await refreshSearchDocument(ctx.db, "product", product.entityId);
    expect(await checkParity()).toEqual({ matches: true, hasVector: true });

    await unwrapDb(ctx.db).execute(
      sql`
        UPDATE "SearchDocument"
        SET "namePrefixVector" = ''::tsvector
        WHERE "entityKind" = ${entityKind} AND "entityId" = ${product.entityId}::uuid
      `,
    );
    expect(await checkParity()).toEqual({ matches: false, hasVector: true });

    await refreshSearchDocument(ctx.db, "product", product.entityId);
    expect(await checkParity()).toEqual({ matches: true, hasVector: true });
  });

  it("keeps Decision insert-only outside withDecisionScopeRekey and restricts allowed columns inside it", async () => {
    await expect(
      guardOwnedWrites(`UPDATE "Decision" SET subject = 'x' WHERE id = $1`),
    ).rejects.toThrow(/insert-only: Decision/u);

    await expect(
      withDecisionScopeRekey(() =>
        guardOwnedWrites(
          `UPDATE "Decision" SET subject = 'x', actor = 'system' WHERE id = $1`,
        ),
      ),
    ).rejects.toThrow(/insert-only: Decision/u);

    await expect(
      withDecisionScopeRekey(() =>
        guardOwnedWrites(
          `UPDATE "Decision" SET subject = 'x', other = NULL, slot = 's', field = 'f', "proposalHash" = NULL, value = '{}'::jsonb WHERE id = $1`,
        ),
      ),
    ).resolves.toBeUndefined();
  });

  it("rekeys Decision, Run, and RunStep losslessly inside PostgreSQL without altering JSON null, 64-bit integers, or __proto__", async () => {
    const survivorId = randomUUID();
    const retiredId = randomUUID();
    const oldOrderKey = `order:vendor:${retiredId}:SYN-9001`;
    const newOrderKey = `order:vendor:${survivorId}:SYN-9001`;

    await withTransaction(ctx.db, async (tx) => {
      // 1. JSON 'null'::jsonb vs SQL NULL
      const jsonNullId = randomUUID();
      const sqlNullId = randomUUID();
      // 2. Integer beyond JS Number.MAX_SAFE_INTEGER alongside a rekeyed string
      const bigIntId = randomUUID();
      // 3. __proto__ property alongside a rekeyed string
      const protoId = randomUUID();

      await tx.insert(decision).values([
        {
          id: jsonNullId,
          subject: `purchaseEvent:${oldOrderKey}`,
          channel: "assignment",
          slot: "json-null",
          field: "json-null",
          kind: "set",
          value: sql`'null'::jsonb`,
          actorKind: "member",
        },
        {
          id: sqlNullId,
          subject: `purchaseEvent:${oldOrderKey}`,
          channel: "assignment",
          slot: "sql-null",
          field: "sql-null",
          kind: "set",
          value: null,
          actorKind: "member",
        },
        {
          id: bigIntId,
          subject: `purchaseEvent:${oldOrderKey}`,
          channel: "assignment",
          slot: "bigint",
          field: "bigint",
          kind: "set",
          value: sql`${`{"ref":"${oldOrderKey}","big":9007199254740993}`}::jsonb`,
          actorKind: "member",
        },
        {
          id: protoId,
          subject: `purchaseEvent:${oldOrderKey}`,
          channel: "assignment",
          slot: "proto",
          field: "proto",
          kind: "set",
          value: sql`${`{"__proto__":{"keep":1},"ref":"${oldOrderKey}"}`}::jsonb`,
          actorKind: "member",
        },
      ]);

      const createdRun = await insertWithShortcode(tx, "run", {
        purpose: "sweep",
        status: "running",
        actorUserId: ctx.actor.userId,
        actorEmail: "synthetic@example.test",
        actorName: "Synthetic Sweep",
        trigger: "manual",
        input: {
          kind: "sweep",
          families: [
            {
              family: "reconciliation",
              scope: {
                scopes: [
                  { kind: "purchaseEvent", key: "order:vendor:keep:1" },
                  { kind: "purchaseEvent", key: oldOrderKey },
                ],
              },
            },
          ],
        },
      });
      const runId = createdRun.id;
      await tx.insert(runStep).values({
        runId,
        key: "reconcile_records",
        label: "Reconcile records",
        position: 0,
        state: "running",
        cursor: { visited: [oldOrderKey], index: 1 },
      });

      await rekeyMergedVendorOrders(tx, survivorId, [retiredId]);

      const checked = await unwrapDb(tx).execute<{
        id: string;
        subject: string;
        isSqlNull: boolean;
        valType: string | null;
        ref: string | null;
        bigText: string | null;
        hasProto: boolean | null;
        protoKeep: string | null;
      }>(
        sql`
          SELECT id, subject,
            value IS NULL AS "isSqlNull",
            jsonb_typeof(value) AS "valType",
            CASE WHEN jsonb_typeof(value) = 'object' THEN value->>'ref' END AS ref,
            CASE WHEN jsonb_typeof(value) = 'object' THEN value->>'big' END AS "bigText",
            CASE WHEN jsonb_typeof(value) = 'object' THEN value ? '__proto__' END AS "hasProto",
            CASE WHEN jsonb_typeof(value) = 'object' THEN value->'__proto__'->>'keep' END AS "protoKeep"
          FROM "Decision"
          WHERE id IN (${jsonNullId}::uuid, ${sqlNullId}::uuid, ${bigIntId}::uuid, ${protoId}::uuid)
        `,
        "objects",
      );
      const byId = new Map(checked.map((row) => [row.id, row]));

      expect(byId.get(jsonNullId)).toMatchObject({
        subject: `purchaseEvent:${newOrderKey}`,
        isSqlNull: false,
        valType: "null",
      });
      expect(byId.get(sqlNullId)).toMatchObject({
        subject: `purchaseEvent:${newOrderKey}`,
        isSqlNull: true,
        valType: null,
      });
      expect(byId.get(bigIntId)).toMatchObject({
        subject: `purchaseEvent:${newOrderKey}`,
        ref: newOrderKey,
        bigText: "9007199254740993",
      });
      expect(byId.get(protoId)).toMatchObject({
        subject: `purchaseEvent:${newOrderKey}`,
        ref: newOrderKey,
        hasProto: true,
        protoKeep: "1",
      });

      const runs = await unwrapDb(tx).execute<{
        input: {
          kind: string;
          families: Array<{
            family: string;
            scope: { scopes: Array<{ kind: string; key: string }> };
          }>;
        };
      }>(sql`SELECT input FROM "Run" WHERE id = ${runId}::uuid`, "objects");
      expect(runs[0]?.input).toEqual({
        kind: "sweep",
        families: [
          {
            family: "reconciliation",
            scope: {
              scopes: [
                { kind: "purchaseEvent", key: "order:vendor:keep:1" },
                { kind: "purchaseEvent", key: newOrderKey },
              ],
            },
          },
        ],
      });

      const steps = await unwrapDb(tx).execute<{
        cursor: { visited: string[]; index: number };
      }>(
        sql`SELECT cursor FROM "RunStep" WHERE "runId" = ${runId}::uuid AND key = 'reconcile_records'`,
        "objects",
      );
      expect(steps[0]?.cursor).toEqual({
        visited: [newOrderKey],
        index: 1,
      });
    });
  });
});
