import { dataQuality } from "@cubby/schemas/data-quality";
import { withFieldEnvelopes } from "@cubby/schemas/field-envelope";
import { fieldResolutionsSchema } from "@cubby/schemas/field-resolution";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import { evaluateRow } from "~/server/generic/data-quality/repo/presentation";
import { buildFieldEnvelopeRow } from "~/server/generic/derived/repo/envelope";
import { publicFieldEnvelopeRow } from "~/server/generic/derived/repo/public-read";
import type { StoredDerivedRead } from "~/server/generic/derived/repo/read";

const assigneeRead = withFieldEnvelopes(
  z.object({ id: z.string(), assigneeId: z.string().nullable() }),
  { assigneeId: z.string().nullable() },
);

function cached(
  values: Pick<StoredDerivedRead, "value" | "decision">,
): StoredDerivedRead {
  return {
    ...values,
    resultExists: true,
    stale: true,
    computedAt: "2026-10-25T20:00:00Z",
    decision: values.decision ?? {
      outcome:
        values.value == null
          ? { kind: "empty", reason: "unset" }
          : { kind: "value", value: values.value },
      provenance: { kind: "computed" },
    },
  };
}

describe("canonical field reads", () => {
  it("keeps the last quality result stale across rule changes and rollbacks", () => {
    const schema = withFieldEnvelopes(
      z.object({ id: z.string(), dataQuality }),
      { dataQuality: null },
    );
    const id = "SHIP-AB234";
    const checks = { shipment_item_integrity: "gap" } as const;
    const row = {
      id,
      dataQuality: {
        ...evaluateRow("shipment", { shortcode: id, checks, exceptions: [] }),
        relatedGaps: [],
        relatedExceptions: [],
      },
    };
    const version = storedEntryFor("shipment").rulesVersion;
    const read = (rulesVersion: number, stale = false) =>
      publicFieldEnvelopeRow(schema, "shipment", row, {
        raw: {},
        stored: new Map([
          [
            "dataQuality",
            { ...cached({ value: { checks, rulesVersion } }), stale },
          ],
        ]),
      }).fields.dataQuality.result;
    expect(read(version)).toMatchObject({ kind: "cached", freshness: "fresh" });
    for (const value of [
      read(version - 1),
      read(version + 1),
      read(version, true),
    ])
      expect(value).toMatchObject({
        kind: "cached",
        freshness: "stale",
        computedAt: "2026-10-25T20:00:00Z",
      });
  });

  it("never promotes an older rulesVersion snapshot to 100 for ImageJob or Run", () => {
    const schema = withFieldEnvelopes(
      z.object({ id: z.string(), dataQuality }),
      { dataQuality: null },
    );

    // An older ImageJob snapshot where a queued job previously passed both checks.
    const jobId = "IPR-AB234";
    const jobVersion = storedEntryFor("imageJob").rulesVersion;
    const jobRead = publicFieldEnvelopeRow(
      schema,
      "imageJob",
      {
        id: jobId,
        dataQuality: {
          ...evaluateRow("imageJob", {
            shortcode: jobId,
            checks: {
              image_job_failed: "not_applicable",
              image_job_unexplained_skip: "not_applicable",
            },
            exceptions: [],
          }),
          relatedGaps: [],
          relatedExceptions: [],
        },
      },
      {
        raw: {},
        stored: new Map([
          [
            "dataQuality",
            {
              ...cached({
                value: {
                  rulesVersion: jobVersion - 1,
                  checks: {
                    image_job_failed: "pass",
                    image_job_unexplained_skip: "pass",
                  },
                },
              }),
              stale: false,
            },
          ],
        ]),
      },
    ).fields.dataQuality.result;
    expect(jobRead).toMatchObject({
      kind: "cached",
      freshness: "stale",
      decision: {
        outcome: {
          kind: "value",
          value: {
            score: null,
            status: "not_assessed",
            blankReason: "not_checked",
          },
        },
      },
    });

    // An older Run snapshot whose old receipt passed without live DB verification.
    const runId = "RUN-AB234";
    const runVersion = storedEntryFor("run").rulesVersion;
    const runRead = publicFieldEnvelopeRow(
      schema,
      "run",
      {
        id: runId,
        dataQuality: {
          ...evaluateRow("run", {
            shortcode: runId,
            checks: {
              run_attribution: "pass",
              run_timeline: "pass",
              run_target_outcomes: "not_applicable",
            },
            exceptions: [],
          }),
          relatedGaps: [],
          relatedExceptions: [],
        },
      },
      {
        raw: {},
        stored: new Map([
          [
            "dataQuality",
            {
              ...cached({
                value: {
                  rulesVersion: runVersion - 1,
                  checks: {
                    run_attribution: "pass",
                    run_timeline: "pass",
                    run_target_outcomes: "pass",
                  },
                },
              }),
              stale: false,
            },
          ],
        ]),
      },
    ).fields.dataQuality.result;
    expect(runRead).toMatchObject({
      kind: "cached",
      freshness: "stale",
      decision: {
        outcome: {
          kind: "value",
          value: {
            score: null,
            status: "not_assessed",
            blankReason: "not_checked",
          },
        },
      },
    });
  });

  it("binds a scoped projection only to the publication it folded", () => {
    const schema = withFieldEnvelopes(
      z.object({
        id: z.string(),
        totals: z.record(z.string(), z.unknown()).nullable(),
        storedProjectionVersions: z
          .record(z.string(), z.string().nullable())
          .optional(),
      }),
      { totals: null },
    );
    const root = cached({
      value: { totalCost: 10 },
    });
    const read = (revision: string | null) =>
      publicFieldEnvelopeRow(
        schema,
        "recipe",
        {
          id: "RCP-EXAMPLE",
          totals: { totalCost: 12 },
          storedProjectionVersions: { totals: revision },
        },
        {
          raw: {},
          stored: new Map([["totals", root]]),
        },
      );
    const matching = read(root.computedAt);
    expect(matching.fields.totals.result).toMatchObject({
      kind: "cached",
      computedAt: root.computedAt,
      decision: { outcome: { kind: "value", value: { totalCost: 12 } } },
    });
    expect(matching).not.toHaveProperty("storedProjectionVersions");
    expect(read("2026-10-24T20:00:00Z").fields.totals.result).toEqual({
      kind: "missing",
    });
    expect(read(null).fields.totals.result).toEqual({
      kind: "missing",
    });
  });

  it("projects one published revision without turning null, zero or missing into each other", () => {
    const schema = withFieldEnvelopes(
      z.object({
        id: z.string(),
        eventCount: z.number().nullable(),
        firstEventDate: z.string().nullable(),
      }),
      { eventCount: null, firstEventDate: null },
    );
    const published = cached({
      value: { eventCount: 0, firstEventDate: null },
    });
    const row = publicFieldEnvelopeRow(
      schema,
      "shipment",
      {
        id: "SHIP-EXAMPLE",
        eventCount: 99,
        firstEventDate: "2026-01-01",
      },
      {
        raw: {},
        stored: new Map([["eventSummary", published]]),
      },
    );
    expect(row.fields.eventCount.result).toMatchObject({
      kind: "cached",
      freshness: "stale",
      computedAt: published.computedAt,
      decision: { outcome: { kind: "value", value: 0 } },
    });
    expect(row.fields.firstEventDate.result).toMatchObject({
      kind: "cached",
      freshness: "stale",
      computedAt: published.computedAt,
      decision: { outcome: { kind: "empty", reason: "unset" } },
    });
    const missing = publicFieldEnvelopeRow(
      schema,
      "shipment",
      {
        id: "SHIP-EXAMPLE",
        eventCount: 99,
        firstEventDate: "2026-01-01",
      },
      {
        raw: {},
        stored: new Map([["eventSummary", { ...published, value: {} }]]),
      },
    );
    expect(missing.fields.eventCount.result).toEqual({ kind: "missing" });
    expect(missing.fields.firstEventDate.result).toEqual({ kind: "missing" });
  });
  it("keeps an expired publication stale while no work is queued", () => {
    const schema = withFieldEnvelopes(
      z.object({ id: z.string(), eventCount: z.number().nullable() }),
      { eventCount: null },
    );
    const row = publicFieldEnvelopeRow(
      schema,
      "shipment",
      { id: "SHIP-EXAMPLE", eventCount: null },
      {
        raw: {},
        stored: new Map([
          ["eventSummary", cached({ value: { eventCount: 0 } })],
        ]),
      },
    );
    expect(row.fields.eventCount.result).toMatchObject({
      kind: "cached",
      freshness: "stale",
    });
  });

  it("uses the current classifier for action eligibility instead of the hydrated row", () => {
    const schema = withFieldEnvelopes(
      z.object({ id: z.string(), spendingCategoryId: z.string().nullable() }),
      { spendingCategoryId: z.string().nullable() },
    );
    const row = publicFieldEnvelopeRow(
      schema,
      "expense",
      {
        id: "EXP-EXAMPLE",
        lineKind: "principal",
        spendingCategoryId: "SC-OLD",
      },
      {
        raw: { lineKind: "unclassified", spendingCategoryId: null },
        stored: new Map(),
      },
    );
    expect(row.fields.spendingCategoryId.current.controls).toEqual({
      kind: "readonly",
      reason: "not_allowed",
    });
    expect(row.fields.spendingCategoryId.result).toMatchObject({
      kind: "live",
      decision: { outcome: { kind: "empty", reason: "not_applicable" } },
    });
  });

  it("uses authoritative saved scalars before a hydrated value or older resolution", () => {
    const schema = withFieldEnvelopes(
      z.object({ id: z.string(), price: z.number().nullable() }),
      { price: z.number().nullable() },
    );
    const row = publicFieldEnvelopeRow(
      schema,
      "product",
      {
        id: "PRD-EXAMPLE",
        price: 99,
        fieldResolutions: {
          price: {
            mode: "explicit",
            storedValue: 99,
            value: 99,
            fallbackValue: null,
            sourceEntity: null,
            canReset: true,
          },
        },
      },
      { raw: { price: 2 }, stored: new Map() },
    );
    expect(row.fields.price.current.assignment).toMatchObject({
      kind: "value",
      value: 2,
    });
    expect(row.fields.price.result).toMatchObject({
      kind: "live",
      decision: { outcome: { value: 2 } },
    });
  });

  it("uses the declared stored snapshot key with its provenance and freshness", () => {
    const schema = withFieldEnvelopes(
      z.object({ id: z.string(), valuation: z.number().nullable() }),
      { valuation: null },
    );
    const snapshot = cached({ value: 12 });
    const row = publicFieldEnvelopeRow(
      schema,
      "location",
      { id: "LOC-EXAMPLE", valuation: 99 },
      {
        raw: {},
        stored: new Map([["valuationRollup", snapshot]]),
      },
    );
    expect(row.fields.valuation.result).toEqual({
      kind: "cached",
      decision: snapshot.decision,
      computedAt: snapshot.computedAt,
      freshness: "stale",
    });
    expect(snapshot.value).toBe(12);
  });

  it("projects physical Cost from selected price when price is omitted", () => {
    const schema = withFieldEnvelopes(
      z.object({
        id: z.string(),
        cost: z
          .object({ kind: z.literal("item"), amount: z.number() })
          .nullable(),
      }),
      { cost: null },
    );
    const costOnly = (price: number | null, snapshot: StoredDerivedRead) =>
      publicFieldEnvelopeRow(
        schema,
        "product",
        {
          id: "PRD-EXAMPLE",
          price: 99,
          cost: { kind: "item", amount: 99 },
        },
        {
          raw: { price },
          stored: new Map([["price", snapshot]]),
        },
      );
    const snapshot = cached({ value: 8 });
    const inherited = costOnly(null, snapshot);
    expect(inherited.fields).not.toHaveProperty("price");
    expect(inherited.fields.cost.result).toMatchObject({
      kind: "cached",
      freshness: "stale",
      computedAt: snapshot.computedAt,
      decision: {
        outcome: { kind: "value", value: { kind: "item", amount: 8 } },
        provenance: { kind: "computed" },
      },
    });
  });

  it("projects measured Cost when per-each price is empty while keeping price unset", () => {
    const schema = withFieldEnvelopes(
      z.object({
        id: z.string(),
        price: z.number().nullable(),
        cost: z.unknown().nullable(),
      }),
      { price: null, cost: null },
    );
    const emptyPrice: StoredDerivedRead = {
      value: null,
      decision: {
        outcome: { kind: "empty", reason: "unset" },
        provenance: { kind: "computed" },
      },
      evidence: {
        measuredPrices: [
          {
            price: 5,
            amount: { value: 2, unit: "lb" },
            basis: "saved",
            id: "PRC-2345",
            seller: "Synthetic Store",
            seenOn: "2026-12-30",
            estimated: false,
            receiptCount: null,
          },
        ],
      },
      resultExists: true,
      stale: false,
      computedAt: "2026-04-12T00:00:00.000Z",
    };
    const projected = publicFieldEnvelopeRow(
      schema,
      "product",
      { id: "PRD-EXAMPLE", price: null, cost: null },
      {
        raw: { price: null },
        stored: new Map([["price", emptyPrice]]),
      },
    );
    expect(projected.fields.price.result).toMatchObject({
      kind: "cached",
      decision: { outcome: { kind: "empty", reason: "unset" } },
    });
    expect(projected.fields.cost.result).toMatchObject({
      kind: "cached",
      decision: {
        outcome: {
          kind: "value",
          value: {
            kind: "measured",
            rate: 2.5,
            unit: "lb",
            basis: "saved",
            id: "PRC-2345",
            seller: "Synthetic Store",
            seenOn: "2026-12-30",
            estimated: false,
            receiptCount: null,
            label: "$2.50 / lb",
          },
        },
        provenance: {
          kind: "inherited",
          source: {
            entityKind: "price",
            entityId: "PRC-2345",
            name: "Synthetic Store",
          },
        },
      },
    });

    // Item cost and old service rows without stored `label` also receive server-composed labels.
    const itemProjected = publicFieldEnvelopeRow(
      schema,
      "product",
      { id: "PRD-ITEM", price: 12.5, cost: null },
      {
        raw: { price: 12.5 },
        stored: new Map([["price", cached({ value: 12.5 })]]),
      },
    );
    expect(itemProjected.fields.cost.result).toMatchObject({
      decision: {
        outcome: {
          kind: "value",
          value: { kind: "item", amount: 12.5, label: "$12.50" },
        },
      },
    });

    const serviceProjected = publicFieldEnvelopeRow(
      schema,
      "product",
      { id: "PRD-SVC", price: null, cost: null },
      {
        raw: { price: null },
        stored: new Map([
          [
            "price",
            cached({
              value: null,
              decision: {
                outcome: { kind: "empty", reason: "not_applicable" },
                provenance: { kind: "computed" },
              },
            }),
          ],
          [
            "cost",
            cached({
              value: {
                kind: "service_charge",
                amount: 65,
                chargeCount: 2,
                latestCharge: 90,
              },
            }),
          ],
        ]),
      },
    );
    expect(serviceProjected.fields.cost.result).toMatchObject({
      decision: {
        outcome: {
          kind: "value",
          value: {
            kind: "service_charge",
            amount: 65,
            chargeCount: 2,
            latestCharge: 90,
            label: "$65 / charge",
          },
        },
      },
    });
  });

  it("withholds unknown historical provenance after reset without inventing work", () => {
    const read = {
      ...cached({
        value: "LPY-REMOVED",
        decision: {
          outcome: { kind: "value", value: "LPY-REMOVED" },
          provenance: null,
        },
      }),
      stale: false,
    };
    const row = buildFieldEnvelopeRow({
      schema: assigneeRead,
      entity: "project",
      row: { id: "PRJ-EXAMPLE", assigneeId: "LPY-REMOVED" },
      currentAssignments: { assigneeId: { kind: "inherit" } },
      stored: new Map([["assigneeId", read]]),
    });
    expect(row.fields.assigneeId.result).toEqual({ kind: "missing" });
    expect(read.value).toBe("LPY-REMOVED");
  });

  it.each(["inherit", "none"] as const)(
    "keeps an empty Project site list in %s mode",
    (mode) => {
      const sites = z.array(z.string());
      const schema = withFieldEnvelopes(
        z.object({ id: z.string(), locations: sites }),
        { locations: sites },
      );
      const value = mode === "inherit" ? ["Front porch"] : [];
      const row = publicFieldEnvelopeRow(
        schema,
        "project",
        {
          id: "PRJ-EXAMPLE",
          locations: value,
          fieldResolutions: {
            locations: {
              mode,
              storedValue: [],
              value,
              fallbackValue: ["Front porch"],
              sourceEntity: null,
              canReset: mode === "none",
            },
          },
        },
        { raw: { locations: [] }, stored: new Map() },
      );
      expect(row.fields.locations.current.assignment).toEqual({ kind: mode });
      expect(row.fields.locations.result).toMatchObject({
        kind: "live",
        decision: {
          outcome:
            mode === "inherit"
              ? { kind: "value", value }
              : { kind: "empty", reason: "explicit_none" },
        },
      });
    },
  );

  it("preserves explicit None from stored mode facts omitted by hydration", () => {
    const row = publicFieldEnvelopeRow(
      assigneeRead,
      "project",
      {
        id: "PRJ-EXAMPLE",
        assigneeId: null,
        fieldResolutions: {
          assigneeId: {
            mode: "none",
            storedValue: null,
            value: null,
            fallbackValue: "LPY-FALLBACK",
            sourceEntity: null,
            canReset: true,
          },
        },
      },
      {
        raw: { assigneeMode: "explicit", assigneeId: null },
        stored: new Map(),
      },
    );
    expect(row.fields.assigneeId.current.assignment).toEqual({ kind: "none" });
    expect(row.fields.assigneeId.result).toMatchObject({
      kind: "live",
      decision: { outcome: { kind: "empty", reason: "explicit_none" } },
    });
  });

  it("removes a reset override before its cached publication is invalidated", () => {
    const read = {
      ...cached({
        value: "LPY-REMOVED",
        decision: {
          outcome: { kind: "value", value: "LPY-REMOVED" },
          provenance: { kind: "own", ownership: { kind: "record" } },
        },
      }),
      stale: false,
    };
    const row = buildFieldEnvelopeRow({
      schema: assigneeRead,
      entity: "project",
      row: { id: "PRJ-EXAMPLE", assigneeId: "LPY-REMOVED" },
      currentAssignments: { assigneeId: { kind: "inherit" } },
      stored: new Map([["assigneeId", read]]),
    });
    expect(row.fields.assigneeId.result).toEqual({ kind: "missing" });
    expect(row.fields.assigneeId.current.assignment).toEqual({
      kind: "inherit",
    });
  });

  it("shows a saved own choice immediately without relabeling a cached result", () => {
    const row = buildFieldEnvelopeRow({
      schema: assigneeRead,
      entity: "project",
      row: { id: "PRJ-EXAMPLE", assigneeId: "LPY-SAVED" },
      currentAssignments: {
        assigneeId: {
          kind: "value",
          value: "LPY-SAVED",
          ownership: { kind: "record" },
        },
      },
      stored: new Map([["assigneeId", cached({ value: "LPY-PREVIOUS" })]]),
    });
    expect(row.fields.assigneeId).toMatchObject({
      current: { assignment: { kind: "value", value: "LPY-SAVED" } },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "value", value: "LPY-SAVED" },
          provenance: { kind: "own", ownership: { kind: "record" } },
        },
      },
    });
    expect(row).not.toHaveProperty("assigneeId");
    expect(row).not.toHaveProperty("fieldResolutions");
    expect(row).not.toHaveProperty("derived");
  });

  it("keeps explicit None distinct from a missing first computation", () => {
    const missingRead: StoredDerivedRead = {
      value: null,
      resultExists: false,
      stale: true,
      computedAt: null,
    };
    const base = {
      schema: assigneeRead,
      entity: "project",
      row: { id: "PRJ-EXAMPLE", assigneeId: null },
      stored: new Map([["assigneeId", missingRead]]),
    } as const;
    const missing = buildFieldEnvelopeRow(base);
    expect(missing.fields.assigneeId.result).toEqual({ kind: "missing" });
    const none = buildFieldEnvelopeRow({
      ...base,
      currentAssignments: { assigneeId: { kind: "none" } },
    });
    expect(none.fields.assigneeId.result).toMatchObject({
      kind: "live",
      decision: { outcome: { kind: "empty", reason: "explicit_none" } },
    });
  });

  it("retains the saved baseline while allocation decides a mixed outcome", () => {
    const schema = withFieldEnvelopes(
      z.object({ id: z.string(), costType: z.string().nullable() }),
      { costType: z.enum(["labor", "material"]) },
    );
    const row = buildFieldEnvelopeRow({
      schema,
      entity: "expense",
      row: { id: "EXP-EXAMPLE", costType: null },
      resolutions: {
        costType: {
          mode: "allocated",
          storedValue: "labor",
          value: null,
          emptyReason: "mixed",
          fallbackValue: null,
          sourceEntity: null,
          canReset: false,
        },
      },
    });
    expect(row.fields.costType).toMatchObject({
      current: {
        assignment: { kind: "value", value: "labor" },
        controls: { kind: "readonly", reason: "allocated" },
      },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "empty", reason: "mixed" },
          provenance: { kind: "allocated" },
        },
      },
    });
  });

  it("withholds a stale fallback without disabling an allowed reset", () => {
    const row = buildFieldEnvelopeRow({
      schema: assigneeRead,
      entity: "project",
      row: { id: "PRJ-EXAMPLE", assigneeId: "LPY-SAVED" },
      resolutions: {
        assigneeId: {
          mode: "explicit",
          storedValue: "LPY-SAVED",
          value: "LPY-SAVED",
          fallbackValue: "LPY-PREVIOUS",
          sourceEntity: null,
          canReset: true,
        },
      },
      resetPreviews: {
        assigneeId: {
          kind: "cached",
          decision: {
            outcome: { kind: "value", value: "LPY-PREVIOUS" },
            provenance: { kind: "default", source: null },
          },
          computedAt: "2026-10-25T20:00:00Z",
          freshness: "stale",
        },
      },
    });
    expect(row.fields.assigneeId.current.controls).toMatchObject({
      kind: "editable",
      reset: { kind: "available", preview: { kind: "not_loaded" } },
    });
  });

  it("keeps a cached value and its historical source together", () => {
    const read = cached({
      value: "LPY-PREVIOUS",
      decision: {
        outcome: { kind: "value", value: "LPY-PREVIOUS" },
        provenance: {
          kind: "inherited",
          source: {
            entityKind: "project",
            entityId: "PRJ-PREVIOUS",
            name: "Previous source",
          },
        },
      },
    });
    const row = buildFieldEnvelopeRow({
      schema: assigneeRead,
      entity: "project",
      row: { id: "PRJ-EXAMPLE", assigneeId: "LPY-CURRENT" },
      currentAssignments: { assigneeId: { kind: "inherit" } },
      decisions: {
        assigneeId: {
          outcome: { kind: "value", value: "LPY-CURRENT" },
          provenance: {
            kind: "inherited",
            source: {
              entityKind: "project",
              entityId: "PRJ-CURRENT",
              name: "Current source",
            },
          },
        },
      },
      stored: new Map([["assigneeId", read]]),
    });
    expect(row.fields.assigneeId.result).toMatchObject({
      kind: "cached",
      freshness: "stale",
      decision: {
        outcome: { value: "LPY-PREVIOUS" },
        provenance: { source: { entityId: "PRJ-PREVIOUS" } },
      },
    });
  });

  it("projects inventory sourcePurchaseId from ownership evidence without inheriting owner provenance", () => {
    const schema = withFieldEnvelopes(
      z.object({ id: z.string(), sourcePurchaseId: z.string().nullable() }),
      { sourcePurchaseId: z.string().nullable() },
    );
    const ownershipSnapshot = (purchaseId: string | null) =>
      cached({
        value: {
          ownership: {
            mode: "explicit",
            explicitOwner: {
              id: "LPY-2345",
              name: "Synthetic Alex",
              kind: "member",
            },
            effectiveOwner: {
              id: "LPY-2345",
              name: "Synthetic Alex",
              kind: "member",
            },
            inheritedOwner: null,
            source: "explicit",
            evidence: purchaseId
              ? {
                  purchaseId,
                  expenseIds: ["EXP-2345"],
                  acquisitionKey: "purchase:synthetic",
                }
              : null,
            evidenceFingerprint: "synthetic-fingerprint",
            matchesInheritedOwner: false,
          },
          effectiveOwnerId: "LPY-2345",
          ownerFilter: "LPY-2345",
          inheritedFilter: "@unknown",
          inheritedSource: "unresolved",
          fallbackSource: null,
        },
        // Explicit owner sets ownershipDecision provenance to "own"; this must
        // never suppress an unlinked entry's inferred acquisition purchase.
        decision: {
          outcome: { kind: "value", value: "LPY-2345" },
          provenance: { kind: "own", ownership: { kind: "record" } },
        },
      });

    const inferred = publicFieldEnvelopeRow(
      schema,
      "inventory",
      { id: "INV-2345", sourcePurchaseId: "PUR-2345" },
      {
        raw: { sourcePurchaseId: null },
        stored: new Map([["ownership", ownershipSnapshot("PUR-2345")]]),
      },
    );
    expect(inferred.fields.sourcePurchaseId).toMatchObject({
      current: { assignment: { kind: "inherit" } },
      result: {
        kind: "cached",
        decision: {
          outcome: { kind: "value", value: "PUR-2345" },
          provenance: {
            kind: "inherited",
            source: { entityKind: "purchase", entityId: "PUR-2345" },
          },
        },
      },
    });

    const explicit = publicFieldEnvelopeRow(
      schema,
      "inventory",
      { id: "INV-2345", sourcePurchaseId: "PUR-789A" },
      {
        raw: { sourcePurchaseId: "PUR-789A" },
        stored: new Map([["ownership", ownershipSnapshot("PUR-2345")]]),
      },
    );
    expect(explicit.fields.sourcePurchaseId).toMatchObject({
      current: {
        assignment: { kind: "value", value: "PUR-789A" },
        controls: {
          kind: "editable",
          reset: { kind: "available" },
        },
      },
      result: {
        kind: "live",
        decision: {
          outcome: { kind: "value", value: "PUR-789A" },
          provenance: { kind: "own", ownership: { kind: "record" } },
        },
      },
    });

    const unset = publicFieldEnvelopeRow(
      schema,
      "inventory",
      { id: "INV-2345", sourcePurchaseId: null },
      {
        raw: { sourcePurchaseId: null },
        stored: new Map([["ownership", ownershipSnapshot(null)]]),
      },
    );
    expect(unset.fields.sourcePurchaseId.result).toMatchObject({
      kind: "cached",
      decision: {
        outcome: { kind: "empty", reason: "unset" },
        provenance: null,
      },
    });

    const missing = publicFieldEnvelopeRow(
      schema,
      "inventory",
      { id: "INV-2345", sourcePurchaseId: null },
      {
        raw: { sourcePurchaseId: null },
        stored: new Map(),
      },
    );
    expect(missing.fields.sourcePurchaseId.result).toEqual({ kind: "missing" });
  });

  it("parses fieldResolutions at most once per row and resolves distinct stored/effective own value shapes", () => {
    const parseSpy = vi.spyOn(fieldResolutionsSchema, "parse");
    try {
      const schema = withFieldEnvelopes(
        z.object({
          id: z.string(),
          brandId: z.string().nullable(),
          locations: z.array(z.object({ id: z.string(), name: z.string() })),
        }),
        {
          brandId: z.string().nullable(),
          locations: z.array(z.string()),
        },
      );

      // Absent fieldResolutions: zero fieldResolutionsSchema.parse calls.
      const withoutResolutions = publicFieldEnvelopeRow(
        schema,
        "project",
        {
          id: "PRJ-EXAMPLE",
          brandId: "BRD-4K7M",
          locations: [{ id: "LOC-4K7M", name: "Garage" }],
        },
        {
          raw: { brandId: "BRD-4K7M", locations: ["LOC-4K7M"] },
          stored: new Map(),
        },
      );
      expect(parseSpy).not.toHaveBeenCalled();
      expect(withoutResolutions.fields.brandId.result).toMatchObject({
        kind: "live",
        decision: { outcome: { kind: "value", value: "BRD-4K7M" } },
      });
      // Stored string[] differs from effective object[] -> falls back to row.locations.
      expect(withoutResolutions.fields.locations.result).toMatchObject({
        kind: "live",
        decision: {
          outcome: {
            kind: "value",
            value: [{ id: "LOC-4K7M", name: "Garage" }],
          },
        },
      });

      // Present fieldResolutions: parsed exactly once and shared with buildFieldEnvelopeRow.
      publicFieldEnvelopeRow(
        schema,
        "project",
        {
          id: "PRJ-EXAMPLE",
          brandId: "BRD-4K7M",
          locations: [{ id: "LOC-4K7M", name: "Garage" }],
          fieldResolutions: {
            locations: {
              mode: "explicit",
              storedValue: ["LOC-4K7M"],
              value: [{ id: "LOC-4K7M", name: "Garage" }],
              fallbackValue: [],
              sourceEntity: null,
              canReset: true,
            },
          },
        },
        {
          raw: { brandId: "BRD-4K7M", locations: ["LOC-4K7M"] },
          stored: new Map(),
        },
      );
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("uses averagePrices for unitPrice while preserving Cost, price, and legacy fallback when absent", () => {
    const schema = withFieldEnvelopes(
      z.object({
        id: z.string(),
        price: z.number().nullable(),
        cost: z.unknown().nullable(),
        unitPrice: z.unknown().nullable(),
      }),
      { price: null, cost: null, unitPrice: null },
    );
    const row = {
      id: "PRD-2345",
      price: 2,
      cost: null,
      unitMappings: [],
      food: null,
      labelNutrition: null,
    };
    const makeStored = (
      evidence: StoredDerivedRead["evidence"],
    ): StoredDerivedRead => ({
      value: 2,
      decision: {
        outcome: { kind: "value", value: 2 },
        provenance: { kind: "computed" },
      },
      evidence,
      resultExists: true,
      stale: false,
      computedAt: "2026-04-12T00:00:00.000Z",
    });

    // Old evidence without averagePrices keeps scalar $2/each.
    const legacy = publicFieldEnvelopeRow(schema, "product", row, {
      raw: { price: 2 },
      stored: new Map([["price", makeStored({ measuredPrices: [] })]]),
    });
    expect(legacy.fields.unitPrice.result).toMatchObject({
      kind: "live",
      decision: {
        outcome: {
          kind: "value",
          value: { natural: { unit: "each", price: 2 }, perGram: null },
        },
      },
    });

    // New evidence with averagePrices uses $4/each for unitPrice while keeping price=$2 and cost=$2.
    const averaged = publicFieldEnvelopeRow(schema, "product", row, {
      raw: { price: 2 },
      stored: new Map([
        [
          "price",
          makeStored({
            measuredPrices: [],
            averagePrices: [
              { unit: "each", price: 4, count: 2, estimated: false },
            ],
          }),
        ],
      ]),
    });
    expect(averaged.fields.price.result).toMatchObject({
      kind: "cached",
      decision: { outcome: { kind: "value", value: 2 } },
    });
    expect(averaged.fields.cost.result).toMatchObject({
      kind: "cached",
      decision: {
        outcome: { kind: "value", value: { kind: "item", amount: 2 } },
      },
    });
    expect(averaged.fields.unitPrice.result).toMatchObject({
      kind: "live",
      decision: {
        outcome: {
          kind: "value",
          value: { natural: { unit: "each", price: 4 }, perGram: null },
        },
      },
    });
  });
});
