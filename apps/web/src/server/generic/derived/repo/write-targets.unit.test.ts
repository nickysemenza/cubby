import { fromPartial } from "@total-typescript/shoehorn";
import { is } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import type pg from "pg";
import { describe, expect, it } from "vite-plus/test";

import { createDatabase } from "~/server/db/database-runtime";
import { previousKey } from "~/server/db/derived-capture";
import {
  entityStoredDerivedDeclarations,
  storedDerived,
  type EntityStoredDerivedDeclaration,
} from "~/server/db/derived-declarations";
import * as schema from "~/server/db/schema";
import { rebuildDeclarations } from "~/server/generic/derived/repo/rebuild";

import { groupCapturedWrites } from "./write-capture";
import {
  inputReadsWrite,
  matchColumns,
  resolveInputTargets,
  writeReadBy,
  writtenInputs,
} from "./write-targets";

const declaration = (
  inputs: EntityStoredDerivedDeclaration["inputs"],
): EntityStoredDerivedDeclaration => ({
  ...storedDerived("shipment", "eventSummary")!,
  inputs,
});

describe("stored derived inputs", () => {
  it("keeps every manifest input field the targeted refresh resolves through", () => {
    const inputs = entityStoredDerivedDeclarations().flatMap(
      (entry) => entry.inputs,
    );
    const fields = [
      "where",
      "except",
      "path",
      "json",
      "targetWhere",
      "capture",
      "onInsert",
    ] as const;
    expect(
      fields.filter((field) =>
        inputs.every((input) => input[field] === undefined),
      ),
    ).toEqual([]);
    for (const key of ["eventSummary", "dataQuality"])
      expect(storedDerived("shipment", key)?.inputs).toContainEqual(
        expect.objectContaining({
          table: "ShipmentObservation",
          match: { shipmentId: "id" },
        }),
      );
    const emailOrderKeyInput = storedDerived("shipment", "seller")?.inputs.find(
      (input) => input.table === "Email" && "orderKeys" in input.match,
    );
    expect(emailOrderKeyInput).toEqual({
      table: "Email",
      match: { orderKeys: "orderId" },
      columns: [
        "orderKeys",
        "mailKeysChecksum",
        "checksum",
        "ledgerPartyId",
        "sender",
        "deletedAt",
      ],
      json: { elements: true },
    });
    expect(previousKey(emailOrderKeyInput!, "orderKeys")).toBe("orderKeys[*]");
  });

  it("reaches `id` only where it is the primary key, so a limited step needs no DISTINCT", () => {
    const keyed = new Set(
      Object.values(schema)
        .filter((value) => is(value, PgTable))
        .map(getTableConfig)
        .filter((config) =>
          config.columns.some(({ name, primary }) => name === "id" && primary),
        )
        .map(({ name }) => name),
    );
    const steps = entityStoredDerivedDeclarations().flatMap((entry) => [
      ...entry.inputs.flatMap(
        (input) => input.paths?.flat() ?? input.path ?? [],
      ),
      ...entry.dependsOn.flatMap(({ path, through }) =>
        through
          ? [{ table: through.table, to: through.dependent }]
          : (path ?? []),
      ),
    ]);
    const tables = steps
      .filter(({ to }) => to === "id")
      .map(({ table }) => table);
    expect(tables).toContain("Email");
    expect(tables.filter((table) => !keyed.has(table))).toEqual([]);
  });

  it("gives every rebuild input a single match pair or a fixed target set", () => {
    expect(
      rebuildDeclarations().flatMap((entry) =>
        entry.inputs
          .filter(
            (input) =>
              matchColumns(input) === null && input.targetWhere === undefined,
          )
          .map((input) => `${entry.target} <- ${input.table}`),
      ),
    ).toEqual([]);
  });

  it("declares peers or onInsert on every captured whole-table input and names real columns in whenSet", () => {
    const columnsByTable = new Map(
      Object.values(schema)
        .filter((value) => is(value, PgTable))
        .map(getTableConfig)
        .map((config) => [
          config.name,
          new Set(config.columns.map(({ name }) => name)),
        ]),
    );
    const missing: string[] = [];
    const unknownColumns: string[] = [];
    for (const entry of entityStoredDerivedDeclarations()) {
      for (const input of entry.inputs) {
        const isWholeTable = Boolean(
          input.targetWhere && !input.path?.length && !input.paths?.length,
        );
        if (isWholeTable && input.capture !== false && !input.peers) {
          if (input.onInsert === undefined) {
            missing.push(`${entry.target} <- ${input.table}`);
          } else if (typeof input.onInsert === "object") {
            const tableColumns = columnsByTable.get(input.table);
            for (const col of input.onInsert.whenSet) {
              if (!tableColumns?.has(col)) {
                unknownColumns.push(`${entry.target} <- ${input.table}.${col}`);
              }
            }
          }
        }
      }
    }
    expect(missing).toEqual([]);
    expect(unknownColumns).toEqual([]);
  });
});

describe("peers inputs", () => {
  it("share one targetWhere per declaration, since one lookup serves them all", () => {
    const declared = entityStoredDerivedDeclarations().flatMap((entry) => {
      const peers = entry.inputs.filter((input) => input.peers);
      return peers.length
        ? [new Set(peers.map((input) => JSON.stringify(input.targetWhere)))]
        : [];
    });
    expect(declared).toHaveLength(1);
    for (const targets of declared) {
      expect(targets.size).toBe(1);
      expect(targets).not.toContain(undefined);
    }
  });
});

describe("writtenInputs", () => {
  const observation = {
    table: "ShipmentObservation",
    match: { shipmentId: "id" },
  };
  const scoped = {
    table: "ShipmentObservation",
    match: { shipmentId: "id" },
    columns: ["event"],
  };
  const excepting = {
    table: "ShipmentObservation",
    match: { id: "id" },
    except: ["searchText"],
  };
  const paused = {
    table: "ShipmentObservation",
    match: { id: "id" },
    capture: false as const,
    targetWhere: { deletedAt: null },
  };
  const other = { table: "Shipment", match: { id: "id" } };
  const entry = declaration([observation, scoped, excepting, paused, other]);

  it("skips inputs that no longer capture writes, even on create", () => {
    expect(inputReadsWrite(paused, { columns: ["event"], created: true })).toBe(
      false,
    );
    expect(
      writtenInputs(entry, {
        table: "ShipmentObservation",
        columns: [],
        created: true,
      }),
    ).toEqual([observation, scoped, excepting]);
  });

  it("respects declared and excepted columns", () => {
    expect(
      writtenInputs(entry, {
        table: "ShipmentObservation",
        columns: ["searchText"],
      }),
    ).toEqual([observation]);
    expect(
      writtenInputs(entry, {
        table: "ShipmentObservation",
        columns: ["supersededById"],
      }),
    ).toEqual([observation, excepting]);
    expect(
      writtenInputs(entry, {
        table: "ShipmentObservation",
        columns: ["event"],
      }),
    ).toEqual([observation, scoped, excepting]);
    expect(
      writtenInputs(entry, { table: "Purchase", columns: ["event"] }),
    ).toEqual([]);
  });
});

function recordingMockDb(
  respond: (sqlText: string, params: unknown[]) => { value: string }[],
) {
  const queries: { text: string; params: unknown[] }[] = [];
  const db = createDatabase(() => {
    const pgClient = fromPartial<pg.Client>({
      query: async (config: string | pg.QueryConfig, values?: unknown[]) => {
        const text = typeof config === "string" ? config : config.text;
        const params =
          typeof config === "string"
            ? (values ?? [])
            : (config.values ?? values ?? []);
        queries.push({ text, params });
        const rows = respond(text, params);
        return {
          rows,
          rowCount: rows.length,
          command: "SELECT",
          oid: 0,
          fields: [],
        };
      },
    });
    const client = drizzle({ client: pgClient });
    return { client, withConnection: (fn) => fn(client) };
  });
  return { db, queries };
}

describe("resolveInputTargets path + targetWhere scoping", () => {
  const emailProjection = storedDerived("email", "emailProjection")!;
  const purchaseInput = emailProjection.inputs.find(
    (input) => input.table === "Purchase",
  )!;
  const PURCHASE_ID = "00000000-0000-4000-8000-000000000001";
  const EMAIL_A = "00000000-0000-4000-8000-000000000010";
  const EMAIL_B = "00000000-0000-4000-8000-000000000011";

  it("follows path through EmailPurchaseLink instead of scanning Email when both path and targetWhere are set", async () => {
    const { db, queries } = recordingMockDb((text) => {
      if (text.includes('"EmailPurchaseLink"')) {
        return [{ value: EMAIL_A }, { value: EMAIL_B }];
      }
      if (text.includes('FROM "Email"')) {
        return [{ value: EMAIL_A }, { value: EMAIL_B }];
      }
      throw new Error(`Unexpected query: ${text}`);
    });

    const ids = await resolveInputTargets(
      db,
      emailProjection,
      purchaseInput,
      { table: "Purchase", ids: [PURCHASE_ID], columns: ["vendorId"] },
      250,
    );

    expect(ids).toEqual([EMAIL_A, EMAIL_B]);
    expect(queries).toHaveLength(2);
    expect(queries[0]!.text).toContain('FROM "EmailPurchaseLink"');
    expect(queries[1]!.text).toContain('FROM "Email"');
    expect(queries[1]!.text).toContain('"target"."id" = ANY(');
    expect(queries[1]!.text).toContain('"target"."deletedAt" IS NULL');
  });

  it("returns empty without scanning Email when a written Purchase has no linked emails", async () => {
    const { db, queries } = recordingMockDb((text) => {
      if (text.includes('"EmailPurchaseLink"')) return [];
      throw new Error(
        `Should not query Email when path yields 0 rows: ${text}`,
      );
    });

    const ids = await resolveInputTargets(
      db,
      emailProjection,
      purchaseInput,
      { table: "Purchase", ids: [PURCHASE_ID], columns: ["orderId"] },
      250,
    );

    expect(ids).toEqual([]);
    expect(queries).toHaveLength(1);
    expect(queries[0]!.text).toContain('FROM "EmailPurchaseLink"');
  });

  it("still uses targetWhere directly when an input declares targetWhere without a path", async () => {
    const projectRollups = storedDerived("project", "rollups")!;
    const targetOnlyInput = projectRollups.inputs.find(
      (input) => input.targetWhere && !input.path && !input.paths,
    )!;
    const HOUSEHOLD_PROJECT_ID = "00000000-0000-4000-8000-000000000099";
    const { db, queries } = recordingMockDb(() => [
      { value: HOUSEHOLD_PROJECT_ID },
    ]);

    const ids = await resolveInputTargets(
      db,
      projectRollups,
      targetOnlyInput,
      { table: targetOnlyInput.table, ids: [PURCHASE_ID], columns: ["id"] },
      250,
    );

    expect(ids).toEqual([HOUSEHOLD_PROJECT_ID]);
    expect(queries).toHaveLength(1);
    expect(queries[0]!.text).toContain('FROM "Project"');
  });
});

describe("whole-table onInsert filtering", () => {
  const ID_A = "00000000-0000-4000-8000-000000000001";
  const ID_B = "00000000-0000-4000-8000-000000000002";
  const TARGET_ID = "00000000-0000-4000-8000-000000000099";

  it("skips pure inserts for onInsert: none while still reading updates, deletes, and mixed writes", () => {
    const input = {
      table: "ProductCategory",
      match: { id: "id" },
      columns: ["parentId", "feature", "deletedAt"],
      targetWhere: { deletedAt: null },
      onInsert: "none" as const,
    };

    expect(
      inputReadsWrite(input, {
        columns: [],
        created: true,
        insertedOnly: true,
      }),
    ).toBe(false);
    // Hard delete or repair refresh (`created: true` without `insertedOnly`) still refreshes.
    expect(inputReadsWrite(input, { columns: [], created: true })).toBe(true);
    // Update of watched column (including undelete) still refreshes.
    expect(
      inputReadsWrite(input, { columns: ["deletedAt"], created: false }),
    ).toBe(true);
    // Unwatched column update does not refresh.
    expect(inputReadsWrite(input, { columns: ["name"], created: false })).toBe(
      false,
    );
  });

  it("preserves insertedOnly in writeReadBy only when every matching write is a pure insert", () => {
    const vendorInput = storedDerived("shipment", "seller")!.inputs.find(
      (input) => input.table === "Vendor",
    )!;

    const pureInserts = writeReadBy(vendorInput, [
      {
        table: "Vendor",
        ids: [ID_A],
        columns: [],
        created: true,
        insertedOnly: true,
      },
      // Irrelevant update is filtered out by inputReadsWrite before merging.
      { table: "Vendor", ids: [ID_B], columns: ["notes"], created: false },
    ]);
    expect(pureInserts).toMatchObject({
      ids: [ID_A],
      created: true,
      insertedOnly: true,
    });

    const mixedWithUpdate = writeReadBy(vendorInput, [
      {
        table: "Vendor",
        ids: [ID_A],
        columns: [],
        created: true,
        insertedOnly: true,
      },
      { table: "Vendor", ids: [ID_B], columns: ["deletedAt"], created: false },
    ]);
    expect(mixedWithUpdate?.insertedOnly).toBeUndefined();
    expect(mixedWithUpdate?.ids).toEqual([ID_A, ID_B]);
  });

  it("evaluates onInsert.whenSet only for pure non-broad inserts in resolveInputTargets", async () => {
    const sellerDecl = storedDerived("shipment", "seller")!;
    const vendorInput = sellerDecl.inputs.find(
      (input) => input.table === "Vendor",
    )!;

    // Pure insert with no matching columns -> skips target scan.
    const noMatch = recordingMockDb((text) => {
      if (text.includes('FROM "Vendor"')) return [{ matched: false }] as never;
      throw new Error(`Should not scan Shipment: ${text}`);
    });
    expect(
      await resolveInputTargets(
        noMatch.db,
        sellerDecl,
        vendorInput,
        {
          table: "Vendor",
          ids: [ID_A],
          columns: [],
          created: true,
          insertedOnly: true,
        },
        250,
      ),
    ).toEqual([]);
    expect(noMatch.queries).toHaveLength(1);
    expect(noMatch.queries[0]!.text).toContain('FROM "Vendor"');

    // Pure insert with a matching column -> resolves targetWhere.
    const withMatch = recordingMockDb((text) => {
      if (text.includes('FROM "Vendor"')) return [{ matched: true }] as never;
      if (text.includes('FROM "Shipment"')) return [{ value: TARGET_ID }];
      throw new Error(`Unexpected query: ${text}`);
    });
    expect(
      await resolveInputTargets(
        withMatch.db,
        sellerDecl,
        vendorInput,
        {
          table: "Vendor",
          ids: [ID_A],
          columns: [],
          created: true,
          insertedOnly: true,
        },
        250,
      ),
    ).toEqual([TARGET_ID]);
    expect(withMatch.queries).toHaveLength(2);

    // Update or delete (not insertedOnly) -> skips whenSet check and resolves targetWhere directly.
    const onDelete = recordingMockDb((text) => {
      if (text.includes('FROM "Shipment"')) return [{ value: TARGET_ID }];
      throw new Error(`Should not check whenSet on delete: ${text}`);
    });
    expect(
      await resolveInputTargets(
        onDelete.db,
        sellerDecl,
        vendorInput,
        { table: "Vendor", ids: [ID_A], columns: [], created: true },
        250,
      ),
    ).toEqual([TARGET_ID]);
    expect(onDelete.queries).toHaveLength(1);
  });

  it("keeps pure trigger inserts separate from hard deletes and repair refreshes in groupCapturedWrites", () => {
    const now = new Date("2026-07-10T10:00:00Z");
    const grouped = groupCapturedWrites([
      {
        compute: "table:Vendor",
        entityId: ID_A,
        version: "1",
        table: "Vendor",
        op: "insert",
        ids: [ID_A],
        columns: null,
        previous: null,
        dirtyAt: now,
      },
      {
        compute: "table:Vendor",
        entityId: ID_B,
        version: "2",
        table: "Vendor",
        op: "delete",
        ids: [ID_B],
        columns: null,
        previous: null,
        dirtyAt: now,
      },
      {
        compute: "table:Vendor",
        entityId: TARGET_ID,
        version: "3",
        table: "Vendor",
        op: "insert",
        ids: [TARGET_ID],
        columns: [],
        previous: null,
        dirtyAt: now,
      },
    ]);

    expect(grouped).toHaveLength(2);
    expect(grouped).toContainEqual(
      expect.objectContaining({
        table: "Vendor",
        ids: [ID_A],
        created: true,
        insertedOnly: true,
      }),
    );
    const nonInsert = grouped.find((write) => !write.insertedOnly);
    expect(nonInsert).toMatchObject({
      table: "Vendor",
      created: true,
    });
    expect(nonInsert?.ids.toSorted()).toEqual([ID_B, TARGET_ID].toSorted());
  });
});
