import { describe, expect, it } from "vitest";

import { changedTable, factChangeKeys, rowChangeKeys } from "./change-keys";
import { defineModule, defineReconciler, source } from "./define";
import { entityShortcodes } from "./identity-keys";
import { buildRegistry } from "./registry";
import {
  fixtureCharge,
  fixturePurchase,
  fixtureReceipt,
} from "./testing/kernel.fixtures";

const registry = buildRegistry([
  defineModule({
    name: "synthetic",
    reconcilers: [
      defineReconciler({
        scope: "synthetic.reader",
        lane: "catalog",
        version: 1,
        reads: [source.table(fixturePurchase, ["merchant"])],
        writes: [],
        identityKinds: ["vendor"],
        discoversFrom: [fixtureReceipt],
        load: async () => new Map(),
        reconcile: (_input, c) => c.done(),
      }),
    ],
  }),
]);

describe("changed() key derivation", () => {
  it("raises table, column and row keys only for a read column", () => {
    expect(
      rowChangeKeys(registry, {
        table: fixturePurchase,
        ids: ["p1"],
        columns: ["merchant", "category"],
      }),
    ).toEqual([
      "table:FixturePurchase",
      "column:FixturePurchase:merchant",
      "column:FixturePurchase:category",
      "row:FixturePurchase:p1",
    ]);
    expect(
      rowChangeKeys(registry, {
        table: fixturePurchase,
        ids: ["p1"],
        columns: ["category"],
      }),
    ).toEqual([]);
  });

  it("raises bare row keys for a table a reconciler discovers from", () => {
    const change = { table: fixtureReceipt, ids: ["r1", "r2"], columns: [] };
    expect(changedTable(change)).toBe("FixtureReceipt");
    expect(rowChangeKeys(registry, change)).toEqual([
      "row:FixtureReceipt:r1",
      "row:FixtureReceipt:r2",
    ]);
    expect(
      rowChangeKeys(registry, {
        table: fixtureCharge,
        ids: ["c1"],
        columns: ["amountMinor"],
      }),
    ).toEqual([]);
  });

  it("spells identity keys only for fenced kinds", () => {
    expect(
      factChangeKeys(registry, {
        identities: [
          { id: "v1", kind: "vendor", shortcode: "VEN-SYNTH" },
          { id: "x1", kind: "product", shortcode: "PRD-SYNTH" },
        ],
      }),
    ).toEqual({
      keys: ["row:Entity:v1", `index:${entityShortcodes.name}:VEN-SYNTH`],
      reason: "identity",
    });
  });

  it("spells reaffirmed index values under the writer's reason", () => {
    expect(
      factChangeKeys(registry, {
        index: { name: "vendor.label" },
        values: ["v1"],
        reason: "write:Vendor",
      }),
    ).toEqual({ keys: ["index:vendor.label:v1"], reason: "write:Vendor" });
  });
});
