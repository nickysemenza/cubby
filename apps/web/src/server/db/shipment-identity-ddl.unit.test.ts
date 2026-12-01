import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { shipmentIdentityDdl } from "./shipment-identity-ddl";

const migration = readFileSync(
  new URL(
    "../../../drizzle/20261201142932_usps_tracking_identity/migration.sql",
    import.meta.url,
  ),
  "utf8",
);

const trackingKeyDefinition = (source: string) => {
  const definition = source.match(
    /CREATE OR REPLACE FUNCTION shipment_tracking_key[\s\S]*?\$\$;/u,
  )?.[0];
  if (!definition)
    throw new Error("Shipment tracking key definition is missing");
  return definition.replaceAll(/\s+/gu, " ").trim();
};

describe("Shipment tracking identity DDL", () => {
  it("matches the migration that installed the current function", () => {
    expect(trackingKeyDefinition(shipmentIdentityDdl())).toBe(
      trackingKeyDefinition(migration),
    );
  });
});
