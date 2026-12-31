import { EventEmitter } from "node:events";

import { fromPartial } from "@total-typescript/shoehorn";
import type pg from "pg";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { tracePool } from "~/server/db/db-pg-tracing";
import { derivedCaptureTables } from "~/server/db/derived-capture";
import { entityStoredDerivedDeclarations } from "~/server/db/derived-declarations";
import { generatedDerivedCaptureTables } from "~/server/generated/derived-capture-tables.gen";
import { captureBackgroundQueue } from "~/server/testing/background-queue";

const queryResult = (): pg.QueryResult => ({
  command: "OK",
  rowCount: 1,
  oid: 0,
  fields: [],
  rows: [],
});

describe("derived capture", () => {
  let queue: ReturnType<typeof captureBackgroundQueue>;

  beforeEach(() => {
    queue = captureBackgroundQueue();
  });

  afterEach(() => {
    queue.restore();
  });

  it("wakes the drain for a write after a rollback restores capture", async () => {
    let txStatus: "I" | "T" | "E" = "I";
    const emitter = new EventEmitter();
    const client = Object.assign(
      emitter,
      fromPartial<pg.PoolClient>({
        getTransactionStatus: () => txStatus,
        release: vi.fn(),
        query: vi.fn(async (sqlText: string | pg.QueryConfig) => {
          const text = typeof sqlText === "string" ? sqlText : sqlText.text;
          if (/^\s*BEGIN\b/iu.test(text)) txStatus = "T";
          else if (/^\s*(?:COMMIT|ROLLBACK(?!\s+TO))\b/iu.test(text))
            txStatus = "I";
          return queryResult();
        }),
      }),
    );
    const pool = tracePool(
      fromPartial<pg.Pool>({
        query: vi.fn(async () => queryResult()),
        connect: vi.fn(async () => client),
      }),
      "strong",
    );

    const conn = await pool.connect();
    await conn.query("BEGIN");
    await conn.query("SAVEPOINT sp1");
    await conn.query("SELECT set_config('cubby.derived_capture', 'off', true)");
    // Publish throws inside savepoint -> savepoint rolls back Postgres GUC to 'on'
    await conn.query("ROLLBACK TO SAVEPOINT sp1");
    // Subsequent write in the same outer transaction (proxy/Hyperdrive drops NOTICE)
    await conn.query(`UPDATE "Project" SET name = 'after' WHERE id = $1`, [
      "00000000-0000-0000-0000-000000000001",
    ]);
    await conn.query("COMMIT");

    // A committed write to captured table "Project" must enqueue derived_drain.
    expect(queue.messages).toContainEqual(
      expect.objectContaining({ kind: "derived_drain" }),
    );
  });

  it("wakes the drain for exactly the tables the trigger captures", () => {
    expect([...derivedCaptureTables().keys()]).toEqual(
      generatedDerivedCaptureTables,
    );
  });

  it("watches the columns that pick a narrow input's rows", () => {
    const tables = derivedCaptureTables();
    expect(tables.get("MealFoodEntry")?.watched).toEqual(
      expect.arrayContaining(["deletedAt", "mealId", "productId"]),
    );
    expect(tables.get("PhotoGroupProposal")?.watched).toEqual(
      expect.arrayContaining(["productId", "state"]),
    );
  });

  it("keeps link-table and path traversals on dependsOn", () => {
    const byTarget = new Map(
      entityStoredDerivedDeclarations().map((entry) => [entry.target, entry]),
    );
    expect(byTarget.get("product.price")?.dependsOn).toEqual([
      expect.objectContaining({
        through: expect.objectContaining({ table: "EntityLink" }),
      }),
    ]);
    const recipeTotalsDependsOn = byTarget.get("recipe.totals")?.dependsOn;
    expect(recipeTotalsDependsOn).toBeDefined();
    expect(recipeTotalsDependsOn!.length).toBeGreaterThan(0);
    expect(
      recipeTotalsDependsOn!.every((dependency) => dependency.path?.length),
    ).toBe(true);
  });

  it("targets ImportSourceClaim and SourceOrderObservation and narrows FinancialAccount without changing capture triggers", () => {
    const byTarget = new Map(
      entityStoredDerivedDeclarations().map((entry) => [entry.target, entry]),
    );
    for (const target of [
      "expense.beneficiaryResult",
      "expense.contributions",
    ]) {
      const declaration = byTarget.get(target);
      expect(declaration).toBeDefined();
      const claimInputs = declaration!.inputs.filter(
        (input) => input.table === "ImportSourceClaim",
      );
      expect(claimInputs).toHaveLength(2);
      expect(claimInputs.map((input) => input.match)).toEqual([
        { id: "id" },
        { canonicalClaimId: "id" },
      ]);
      for (const input of claimInputs) {
        expect(input.path?.map((step) => step.table)).toEqual([
          "ImportSourceClaim",
          "ImportSourceClaim",
          "ImportSourceOrder",
          "Entity",
          "Entity",
          "Expense",
        ]);
      }

      const observationInputs = declaration!.inputs.filter(
        (input) => input.table === "SourceOrderObservation",
      );
      expect(observationInputs).toEqual([
        expect.objectContaining({
          table: "SourceOrderObservation",
          match: { purchaseId: "id" },
          columns: ["purchaseId", "emailId", "ledgerPartyId"],
        }),
        expect.objectContaining({
          table: "SourceOrderObservation",
          match: { id: "id" },
          columns: ["purchaseId", "emailId", "ledgerPartyId"],
          path: expect.arrayContaining([
            expect.objectContaining({
              table: "Decision",
              fromJsonKey: "observationId",
              jsonKey: "purchaseId",
            }),
          ]),
        }),
      ]);

      const decisionInputs = declaration!.inputs.filter(
        (input) => input.table === "Decision",
      );
      expect(decisionInputs).toHaveLength(1);
      expect(decisionInputs[0]!.path?.map((step) => step.table)).toEqual([
        "Entity",
        "Entity",
        "Expense",
      ]);

      const accountInputs = declaration!.inputs.filter(
        (input) => input.table === "FinancialAccount",
      );
      expect(accountInputs).toHaveLength(1);
      expect(accountInputs[0]!.columns).toEqual([
        "ledgerPartyId",
        "fundingPeriods",
        "authorizedUsers",
        "cardNumbers",
        "providerVendorId",
        "primaryCardholderId",
        "primaryCardholderMode",
        "identity",
        "deletedAt",
      ]);
      expect(accountInputs[0]!.columns).not.toContain("name");
      expect(accountInputs[0]!.columns).not.toContain("notes");
    }

    // Contributions also declare effective-project dependencies shared with expense.shares.
    const contributions = byTarget.get("expense.contributions")!;
    expect(
      contributions.inputs.find((input) => input.table === "Product"),
    ).toEqual(
      expect.objectContaining({
        table: "Product",
        match: { id: "productId" },
        columns: ["categoryId", "deletedAt"],
      }),
    );
    expect(
      contributions.inputs.find((input) => input.table === "ProductCategory"),
    ).toEqual(
      expect.objectContaining({
        table: "ProductCategory",
        match: { id: "id" },
        columns: ["parentId", "feature", "deletedAt"],
      }),
    );
    expect(
      contributions.inputs.find((input) => input.table === "Project"),
    ).toEqual(
      expect.objectContaining({
        table: "Project",
        match: { id: "id" },
        targetWhere: { deletedAt: null },
        columns: ["deletedAt"],
      }),
    );

    const tables = derivedCaptureTables();
    expect(tables.get("ImportSourceClaim")).toEqual({
      watched: ["canonicalClaimId", "externalKey", "kind", "ledgerPartyId"],
      ignored: [],
      previous: [],
    });
    expect(tables.get("FinancialAccount")).toEqual({
      watched: null,
      ignored: [],
      previous: ["ledgerPartyId", "providerVendorId"],
    });
    expect(tables.get("SourceOrderObservation")).toEqual({
      watched: null,
      ignored: [],
      previous: ["emailId", "purchaseId"],
    });
    expect(tables.get("Decision")).toEqual({
      watched: null,
      ignored: [],
      previous: [
        "subject",
        "value.emailId",
        "value.eventId",
        "value.originalId",
        "value.purchaseId",
      ],
    });
    expect(tables.get("LedgerSourceClaim")).toEqual({
      watched: ["deletedAt", "expenseId", "normalizedEvidence"],
      ignored: [],
      previous: ["expenseId"],
    });
    expect(tables.get("Project")).toEqual({
      watched: null,
      ignored: [],
      previous: ["parentProjectId"],
    });
    expect(tables.get("Product")).toEqual({
      watched: null,
      ignored: [],
      previous: ["brandId", "categoryId", "growsPlantId", "ingredientId"],
    });
    expect(tables.get("ProductCategory")).toEqual({
      watched: null,
      ignored: [],
      previous: [],
    });
    expect(tables.get("Purchase")).toEqual({
      watched: null,
      ignored: [],
      previous: ["defaultProjectId", "vendorId"],
    });
    expect(tables.get("ImportSourceOrder")).toEqual({
      watched: null,
      ignored: [],
      previous: ["purchaseId"],
    });
    // Email.importAttempts drives reconcile-email's unresolved_exhausted state and must capture.
    expect(tables.get("Email")?.ignored).not.toContain("importAttempts");
  });
});
