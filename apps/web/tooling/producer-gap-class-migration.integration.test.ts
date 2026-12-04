import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";

import { withMigrationDatabase } from "./test-database-lease";

const gap = (fields: Record<string, unknown>) => ({
  since: "2030-01-01T00:00:00.000Z",
  until: null,
  inputHash: null,
  actions: [],
  ...fields,
});

it("stores each gap's class, roster and cause and restates the row", async () => {
  await withMigrationDatabase(async (client) => {
    await client.query(`
      CREATE TABLE "ScopeState" (
        "scopeKind" text, "scopeKey" text, rules text, stage text,
        "nextActor" text, "firstGap" text, gaps jsonb,
        PRIMARY KEY ("scopeKind", "scopeKey")
      );
      CREATE TABLE "Drift" ("scopeKind" text, "scopeKey" text, difference jsonb);
    `);
    const identity = (field: string) => ({
      channel: "identity",
      kind: "distinct",
      subject: "financialTransaction:synthetic-a",
      field,
      label: "Different",
    });
    const rows: [string, string, string, string, unknown[]][] = [
      [
        "bankEvent",
        "held",
        "v1",
        "needs_you",
        [
          gap({
            kind: "decision",
            input: "approval of the change to accepted records",
            actor: "you",
            actions: [
              {
                channel: "assignment",
                kind: "set",
                subject: "drift:x",
                field: "approval",
                value: {},
                label: "Approve",
              },
            ],
          }),
        ],
      ],
      [
        "purchaseEvent",
        "order:synthetic",
        "v1",
        "waiting",
        [
          gap({
            kind: "evidence",
            input: "priced order lines that conserve the accepted total",
            actor: "agent",
          }),
        ],
      ],
      [
        "purchaseEvent",
        "payment:synthetic",
        "v1",
        "needs_you",
        [
          gap({
            kind: "decision",
            input: "which bank charge pays this order",
            actor: "you",
            workClass: "member_hold",
            holdKind: "settlement_conflict",
            actions: [identity("financialTransaction:synthetic-b")],
          }),
        ],
      ],
      [
        "emailState",
        "synthetic",
        "v1",
        "needs_you",
        [
          gap({
            kind: "decision",
            input: "who bought this",
            actor: "you",
            workClass: "member_hold",
            holdKind: "identity_ambiguity",
            actions: [
              {
                channel: "assignment",
                kind: "set",
                subject: "email:x",
                field: "groupAnswer",
                value: {},
                label: "Use",
              },
            ],
          }),
          gap({ kind: "evidence", input: "a synthetic receipt", actor: "you" }),
        ],
      ],
      [
        "fields",
        "product:synthetic",
        "v1",
        "needs_you",
        [
          gap({
            kind: "decision",
            input: "a hidden field offer",
            actor: "you",
            actions: [
              {
                channel: "assignment",
                kind: "set",
                subject: "product:x",
                field: "name",
                value: null,
                label: "Clear",
              },
            ],
          }),
        ],
      ],
      [
        "preparedImport",
        "retired",
        "work-publication",
        "waiting",
        [
          gap({
            kind: "decision",
            input: "x",
            actor: "agent",
            workClass: "agent_work",
          }),
        ],
      ],
      ["bankEvent", "settled", "v1", "done", []],
    ];
    for (const [kind, key, rules, stage, gaps] of rows)
      await client.query(
        `INSERT INTO "ScopeState" VALUES ($1, $2, $3, $4, NULL, NULL, $5)`,
        [kind, key, rules, stage, JSON.stringify(gaps)],
      );
    await client.query(`INSERT INTO "Drift" VALUES ('bankEvent', 'held', $1)`, [
      JSON.stringify({
        updates: [{ table: "FinancialTransaction", to: { amountMinor: 1 } }],
      }),
    ]);
    const migration = await readFile(
      new URL(
        "../drizzle/20261204085120_producer_gap_class/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    await client.query("BEGIN");
    await client.query(migration);
    await client.query("COMMIT");

    const { rows: stored } = await client.query<{
      key: string;
      stage: string;
      nextActor: string | null;
      gaps: Record<string, unknown>[];
    }>(
      `SELECT "scopeKey" AS key, stage, "nextActor", gaps FROM "ScopeState" ORDER BY "scopeKind", "scopeKey"`,
    );
    const classes = stored.map(({ key, stage, nextActor, gaps }) => ({
      key,
      stage,
      nextActor,
      gaps: gaps.map(({ workClass, holdKind, actor, roster, cause }) => ({
        workClass,
        holdKind,
        actor,
        roster,
        cause,
      })),
    }));
    expect(classes).toEqual([
      {
        key: "held",
        stage: "needs_you",
        nextActor: "you",
        gaps: [
          {
            workClass: "member_hold",
            holdKind: "settlement_conflict",
            actor: "you",
            roster: "stable",
            cause: "kernel.held-baseline",
          },
        ],
      },
      { key: "settled", stage: "done", nextActor: null, gaps: [] },
      {
        key: "synthetic",
        stage: "needs_you",
        nextActor: "you",
        gaps: [
          {
            workClass: "member_hold",
            holdKind: "identity_ambiguity",
            actor: "you",
            roster: "standing",
            cause: "emailState.decision",
          },
          {
            workClass: "evidence_wait",
            holdKind: null,
            actor: "cubby",
            roster: "stable",
            cause: "emailState.evidence",
          },
        ],
      },
      {
        key: "product:synthetic",
        stage: "waiting",
        nextActor: "agent",
        gaps: [
          {
            workClass: "agent_work",
            holdKind: null,
            actor: "agent",
            roster: "stable",
            cause: "fields.decision",
          },
        ],
      },
      {
        key: "order:synthetic",
        stage: "waiting",
        nextActor: "agent",
        gaps: [
          {
            workClass: "evidence_wait",
            holdKind: null,
            actor: "agent",
            roster: "stable",
            cause: "purchaseEvent.evidence",
          },
        ],
      },
      {
        key: "payment:synthetic",
        stage: "needs_you",
        nextActor: "you",
        gaps: [
          {
            workClass: "member_hold",
            holdKind: "identity_ambiguity",
            actor: "you",
            roster: "candidates",
            cause: "purchaseEvent.decision",
          },
        ],
      },
    ]);
  });
});
