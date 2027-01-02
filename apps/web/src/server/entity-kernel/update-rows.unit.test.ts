import { entityKernelFacts } from "@cubby/schemas/entity-manifest";
import { describe, expect, it, vi } from "vite-plus/test";

import { canUpdateColumns } from "~/server/entity-kernel/repo/column-update";
import * as appErrorModule from "~/server/errors/app-error";
import { createAppError } from "~/server/errors/app-error";

import {
  groupIdenticalPatches,
  governsFields,
  isUnsettledWriteFailure,
  planUpdateRoute,
  policyRefusalOf,
  runUpdatePlan,
} from "./update-rows";

const columns = { recordFields: [] };

describe("planUpdateRoute", () => {
  it("patches ordinary columns the update policy releases", () => {
    expect(
      planUpdateRoute({
        entity: "plant",
        patches: [{ latinName: "Synthetic a" }, { latinName: "Synthetic b" }],
        updatePolicy: columns,
        updateMany: false,
      }),
    ).toBe("columns");
  });

  it("routes references, money writers and opaque writers by their writer", () => {
    const reference = { ingredientId: "ING-AAAA" };
    expect(
      planUpdateRoute({
        entity: "plant",
        patches: [reference],
        updatePolicy: columns,
        updateMany: false,
      }),
    ).toBe("rows");
    expect(
      planUpdateRoute({
        entity: "plant",
        patches: [reference],
        updatePolicy: columns,
        updateMany: true,
      }),
    ).toBe("set");
    // No update policy: every field belongs to the domain writer.
    expect(
      planUpdateRoute({
        entity: "purchase",
        patches: [{ notes: "Synthetic" }],
        updatePolicy: undefined,
        updateMany: false,
      }),
    ).toBe("rows");
    expect(
      planUpdateRoute({
        entity: "financialTransaction",
        patches: [{ notes: "Synthetic" }, { status: "posted" }],
        updatePolicy: undefined,
        updateMany: true,
      }),
    ).toBe("set");
  });

  it("keeps governed classification fields off the column patch", () => {
    const patch = { notes: "Synthetic" };
    expect(governsFields("gardenEntry", ["notes"])).toBe(true);
    expect(canUpdateColumns("gardenEntry", patch, columns)).toBe(true);
    expect(
      planUpdateRoute({
        entity: "gardenEntry",
        patches: [patch],
        updatePolicy: columns,
        updateMany: false,
      }),
    ).toBe("rows");
  });

  it("keeps the kernel-owned record emoji out of a set-based write", () => {
    const field = entityKernelFacts.productCategory.recordEmojiField;
    expect(field).toBeTruthy();
    expect(
      planUpdateRoute({
        entity: "productCategory",
        patches: [{ [field!]: "🧪" }],
        updatePolicy: undefined,
        updateMany: true,
      }),
    ).toBe("rows");
  });
});

describe("groupIdenticalPatches", () => {
  it("groups equal patches regardless of key order, in first-seen order", () => {
    expect(
      groupIdenticalPatches([
        { notes: "a", status: "posted" },
        { notes: "b" },
        { status: "posted", notes: "a" },
        { notes: "b" },
        { notes: "c" },
      ]),
    ).toEqual([[0, 2], [1, 3], [4]]);
  });
});

const refusal = (message: string) =>
  createAppError("CLASSIFICATION_POLICY_REFUSED", message);

/** Scopes that record which savepoint each write ran in. */
const tracing = () => {
  const scopes: string[] = [];
  return {
    scopes,
    setScope: async <R>(run: (db: string) => Promise<R>) => {
      scopes.push("set");
      return run("set-savepoint");
    },
    rowScope: async <R>(run: (db: string) => Promise<R>) => {
      scopes.push("row");
      return run("row-savepoint");
    },
  };
};

describe("runUpdatePlan", () => {
  it("writes the whole set once and reports every row in order", async () => {
    const trace = tracing();
    const sets: string[][] = [];
    const outcomes = await runUpdatePlan({
      rows: ["A", "B", "C"],
      route: "set",
      ...trace,
      writeSet: async (db, rows) => {
        expect(db).toBe("set-savepoint");
        sets.push([...rows]);
        return rows.map((row) => `saved-${row}`);
      },
      writeRow: async () => {
        throw new Error("A successful set never replays");
      },
      replay: () => true,
      isolate: () => true,
    });
    expect(sets).toEqual([["A", "B", "C"]]);
    expect(trace.scopes).toEqual(["set"]);
    expect(outcomes).toEqual([
      { ok: true, value: "saved-A" },
      { ok: true, value: "saved-B" },
      { ok: true, value: "saved-C" },
    ]);
  });

  it("replays a refused set row by row and skips only the refused row", async () => {
    const trace = tracing();
    const written: string[] = [];
    const outcomes = await runUpdatePlan({
      rows: ["A", "B", "C"],
      route: "set",
      ...trace,
      writeSet: async () => {
        throw refusal("Synthetic refusal for B");
      },
      writeRow: async (db, row, index) => {
        expect(db).toBe("row-savepoint");
        if (row === "B") throw refusal("Synthetic refusal for B");
        written.push(`${index}:${row}`);
        return `saved-${row}`;
      },
      replay: (error) => !isUnsettledWriteFailure(error),
      isolate: (error) => policyRefusalOf(error) !== null,
    });
    expect(trace.scopes).toEqual(["set", "row", "row", "row"]);
    expect(written).toEqual(["0:A", "2:C"]);
    expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, false, true]);
    expect(outcomes[1]).toMatchObject({
      ok: false,
      error: { message: "Synthetic refusal for B" },
    });
  });

  it("aborts on a row failure it may not isolate", async () => {
    const trace = tracing();
    await expect(
      runUpdatePlan({
        rows: ["A", "B"],
        route: "rows",
        ...trace,
        writeSet: async () => [],
        writeRow: async (_db, row) => {
          if (row === "A") throw new Error("Synthetic constraint failure");
          return row;
        },
        replay: () => true,
        isolate: (error) => policyRefusalOf(error) !== null,
      }),
    ).rejects.toThrow("Synthetic constraint failure");
    expect(trace.scopes).toEqual(["row"]);
  });

  it("never replays an unsettled write failure", async () => {
    const busy = Object.assign(new Error("Synthetic lock wait"), {
      code: "55P03",
      severity: "ERROR",
    });
    expect(isUnsettledWriteFailure(busy)).toBe(true);
    const trace = tracing();
    await expect(
      runUpdatePlan({
        rows: ["A"],
        route: "columns",
        ...trace,
        writeSet: async () => {
          throw busy;
        },
        writeRow: async (_db, row) => row,
        replay: (error) => !isUnsettledWriteFailure(error),
        isolate: () => true,
      }),
    ).rejects.toBe(busy);
    expect(trace.scopes).toEqual(["set"]);
  });

  it("replays a set that reports the wrong number of rows", async () => {
    const outcomes = await runUpdatePlan({
      rows: ["A", "B"],
      route: "set",
      ...tracing(),
      writeSet: async () => ["only-one"],
      writeRow: async (_db, row) => `row-${row}`,
      replay: () => true,
      isolate: () => false,
    });
    expect(outcomes).toEqual([
      { ok: true, value: "row-A" },
      { ok: true, value: "row-B" },
    ]);
  });
});

describe("error probe helpers", () => {
  it("classifies unsettled write failures and policy refusals without logging or span error annotations", () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const createAppErrorSpy = vi.spyOn(appErrorModule, "createAppError");
    try {
      const statementTimeout = Object.assign(
        new Error("canceling statement due to statement timeout"),
        { code: "57014" },
      );
      const lockWait = Object.assign(new Error("canceling lock wait"), {
        code: "55P03",
      });
      const policyCheck = Object.assign(new Error("policy failed"), {
        code: "23514",
        table: "Expense",
        constraint: "Expense_classification_trade_check",
      });

      expect(isUnsettledWriteFailure(statementTimeout)).toBe(true);
      expect(isUnsettledWriteFailure(lockWait)).toBe(true);
      expect(isUnsettledWriteFailure(policyCheck)).toBe(false);

      expect(policyRefusalOf(statementTimeout)).toBeNull();
      expect(policyRefusalOf(lockWait)).toBeNull();
      expect(policyRefusalOf(policyCheck)).toMatchObject({
        reason: "CLASSIFICATION_POLICY_REFUSED",
        message:
          "This expense fails a classification policy (Expense_classification_trade_check).",
      });

      expect(errorLog).not.toHaveBeenCalled();
      expect(createAppErrorSpy).not.toHaveBeenCalled();
    } finally {
      errorLog.mockRestore();
      createAppErrorSpy.mockRestore();
    }
  });
});
