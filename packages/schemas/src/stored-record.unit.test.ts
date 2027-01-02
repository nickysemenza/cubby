/// <reference types="vite-plus/client" />

import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import type { $ZodType } from "zod/v4/core";

import type { Entity } from "./entity-core";
import { buildStoredRecord } from "./stored-record";
import { ENTITY_IDENTITIES } from "./values/entity-identities";

const manifests = Object.values(
  import.meta.glob<{
    default: { key: Entity; readSchemas: { detail: z.ZodType } };
  }>("./entity-definitions/*.entity.ts", { eager: true }),
).map((module) => module.default);

function isUntyped(schema: $ZodType): boolean {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) {
    return isUntyped(schema.unwrap());
  }
  if (schema instanceof z.ZodArray) return isUntyped(schema.element);
  if (schema instanceof z.ZodRecord) return isUntyped(schema.valueType);
  if (schema instanceof z.ZodLazy) {
    // z.json() is lazy because its object and array branches contain itself.
    const shape = schema.unwrap();
    return (
      shape instanceof z.ZodUnion &&
      shape.options.some(
        (option: $ZodType) =>
          option instanceof z.ZodArray && option.element === schema,
      )
    );
  }
  return schema instanceof z.ZodUnknown || schema instanceof z.ZodAny;
}

describe("Stored record", () => {
  it.each(ENTITY_IDENTITIES)(
    "only projects keys from the $key read",
    ({ key }) => {
      const detail = manifests.find((manifest) => manifest.key === key)
        ?.readSchemas.detail;
      if (!(detail instanceof z.ZodObject))
        throw new Error(`Missing detail shape for ${key}`);
      const record = Object.fromEntries(
        Object.entries(detail.shape).map(([field, schema]) => [
          field,
          isUntyped(schema) ? { message: "synthetic-raw-json" } : null,
        ]),
      );
      const { fields, omitted } = buildStoredRecord(key, record);
      expect(
        Object.keys(fields).every((field) => Object.hasOwn(record, field)),
      ).toBe(true);
      expect(omitted.every(({ field }) => Object.hasOwn(record, field))).toBe(
        true,
      );
      const untypedFields = Object.entries(detail.shape)
        .filter(([, schema]) => isUntyped(schema))
        .map(([field]) => field);
      expect(omitted).toEqual(
        expect.arrayContaining(
          untypedFields.map((field) => ({ field, reason: "untyped-json" })),
        ),
      );
      expect(
        untypedFields.filter((field) => Object.hasOwn(fields, field)),
      ).toEqual([]);
      expect(JSON.stringify(fields)).not.toContain("synthetic-raw-json");
    },
  );

  it.each([
    ["cookbook", ["rawJson", "report"]],
    ["image", ["embeddedMetadata", "images"]],
    ["imageJob", ["runtime", "result"]],
    [
      "run",
      [
        "input",
        "progress",
        "liveProgress",
        "progressHistory",
        "progressEventIds",
      ],
    ],
    ["shopOrder", ["rawPayload"]],
    [
      "sourceTransactionRecord",
      ["providerData", "identityProof", "identityResolution"],
    ],
    ["transactionImport", ["coverage"]],
    ["vendor", ["orderEmailSenderPolicies"]],
  ] as const)(
    "reports omitted JSON on %s only when the read includes it",
    (entity, keys) => {
      const record = Object.fromEntries(
        keys.map((key) => [key, { synthetic: true }]),
      );
      expect(buildStoredRecord(entity, record)).toEqual({
        fields: {},
        omitted: keys.map((field) => ({ field, reason: "untyped-json" })),
      });
      expect(buildStoredRecord(entity, {}).omitted).toEqual([]);
    },
  );

  it("preserves null and zero and masks secrets in nested values", () => {
    const token = "synthetic-shop-status-token";
    const { fields } = buildStoredRecord("shopOrder", {
      orderStatusToken: token,
      total: null,
      lineSum: { amount: 0, currency: "USD" },
      links: [
        { url: `https://shop.example/orders/${token}` },
        {
          url: "https://example.test/?locale=en&amp;ACCESS_TOKEN=synthetic-access",
        },
        { note: "Authorization: Bearer synthetic-bearer" },
        { pushRegistration: { token: "synthetic-push-token" } },
        { note: `Status token was ${token}` },
      ],
    });
    expect(fields).toEqual({
      orderStatusToken: "Recorded",
      total: null,
      lineSum: { amount: 0, currency: "USD" },
      links: [
        { url: "[Redacted]" },
        { url: "https://example.test/?locale=en" },
        { note: "Authorization=[Redacted]" },
        { pushRegistration: "Recorded" },
        { note: "Status token was [Redacted]" },
      ],
    });
    expect(
      buildStoredRecord("deviceInstall", { pushRegistration: null }).fields,
    ).toEqual({ pushRegistration: null });
  });

  it("always masks purchase.orderUrl and scrubs credential fragments and free-text assignments", () => {
    const { fields } = buildStoredRecord("purchase", {
      id: "PUR-TEST",
      orderUrl: "https://vendor.example/account/receipt/abc123",
      notes:
        'Tracking https://carrier.example/track#access_token=synthetic-frag&section=details token=synthetic-inline key:"synthetic-key"',
    });
    expect(fields).toEqual({
      id: "PUR-TEST",
      orderUrl: "Recorded",
      notes:
        "Tracking https://carrier.example/track#section=details token=[Redacted] key=[Redacted]",
    });
    expect(buildStoredRecord("purchase", { orderUrl: null }).fields).toEqual({
      orderUrl: null,
    });
  });
});
