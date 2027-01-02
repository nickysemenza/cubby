import { locationFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/location";
import { locationValuation } from "@cubby/schemas/location";
import { testShortcode } from "@cubby/schemas/testing";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";

import { locationReadFixture } from "~/domains/location/ui/location-read.fixtures";
import { location } from "~/integrations/tanstack-query/generated/domains/location.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { useLocationHierarchy } from "./use-location-hierarchy";

const infLocation = locationFieldEnvelopeSchemas.detail;

let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(() => {
  harness = createBrowserTestHarness();
});
afterEach(() => {
  harness.dispose();
});

it("falls back to tree counts when the valuation is missing", async () => {
  const root = locationReadFixture({
    id: testShortcode("location", "LOC-2222"),
    name: "Synthetic unassessed room",
    type: "room",
    children: [],
    directItemCount: 2,
    totalItemCount: 2,
  });
  harness.queryClient.setQueryData(location.makeTree.queryKey(), [root]);
  const { result } = renderHook(() => useLocationHierarchy(), {
    wrapper: harness.wrapper,
  });
  await waitFor(() => expect(result.current.data).not.toBeNull());
  expect(result.current.data).toMatchObject({
    own: 2,
    total: 2,
  });
});

it("prefers persisted counts, including a cached zero", async () => {
  const value = locationValuation.parse({
    directValuation: 0,
    totalValuation: 0,
    directItemCount: 0,
    totalItemCount: 0,
    direct: { priced: 0, missingPricing: 0, miscNoPrice: 0 },
    total: { priced: 0, missingPricing: 0, miscNoPrice: 0 },
  });
  const valuation = infLocation.shape.fields.shape.valuation.parse({
    current: {
      assignment: null,
      controls: { kind: "readonly", reason: "computed" },
    },
    result: {
      kind: "cached",
      computedAt: "2026-10-01T00:00:00Z",
      freshness: "stale",
      decision: {
        outcome: { kind: "value", value },
        provenance: { kind: "computed" },
      },
    },
  });
  const root = locationReadFixture({
    id: testShortcode("location", "LOC-2222"),
    name: "Synthetic zero room",
    type: "room",
    children: [],
    directItemCount: 2,
    totalItemCount: 2,
    fields: { valuation },
  });
  harness.queryClient.setQueryData(location.makeTree.queryKey(), [root]);
  const { result } = renderHook(() => useLocationHierarchy(), {
    wrapper: harness.wrapper,
  });
  await waitFor(() => expect(result.current.data).not.toBeNull());
  expect(result.current.data).toMatchObject({
    own: 0,
    total: 0,
  });
});
