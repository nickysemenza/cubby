import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import { previousKey } from "~/server/db/derived-capture";
import {
  entityStoredDerivedDeclarations,
  storedDerived,
  type EntityStoredDerivedDeclaration,
} from "~/server/db/derived-declarations";
import * as schema from "~/server/db/schema";
import { rebuildDeclarations } from "~/server/generic/derived/repo/rebuild";

import { inputReadsWrite, matchColumns, writtenInputs } from "./write-targets";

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
