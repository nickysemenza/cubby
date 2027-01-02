import { entitySupportsDisplayImage } from "@cubby/schemas/display-images";
import { entitySchema, type EntityRef } from "@cubby/schemas/entity";
import {
  imageDisplayPolicy,
  shortcodeEntities,
} from "@cubby/schemas/entity-manifest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";

import { EntityPill } from "~/entity/components/entity-pill";
import { entityMedia } from "~/integrations/tanstack-query/generated/domains/entityMedia.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";

import {
  EntityDisplayImagesProvider,
  entityDisplayImageKey,
  extractSeededDisplayImages,
  useEntityDisplayImage,
  type EntityDisplayImageMap,
  type EntityDisplayImagesQueryOptions,
} from "./entity-display-images";

const first = { entityKind: "product", entityId: "PRD-TEST" } as const;
const second = { entityKind: "product", entityId: "PRD-NEXT" } as const;
const emptyRefs: EntityRef[] = [];

function Thumbnail({ record }: { record: EntityRef }) {
  const image = useEntityDisplayImage(record);
  return <output aria-label={record.entityId}>{image?.url ?? "empty"}</output>;
}

it("publishes a collected thumbnail only to subscribers of that key", async () => {
  const client = new QueryClient();
  const pending = Promise.withResolvers<EntityDisplayImageMap>();
  const queryOptions: EntityDisplayImagesQueryOptions = (input) => ({
    ...entityMedia.displayImages.queryOptions(input),
    queryFn: () => pending.promise,
  });
  const onFirst = vi.fn();
  const children = (
    <>
      <Profiler id="first" onRender={onFirst}>
        <Thumbnail record={first} />
      </Profiler>
      <Thumbnail record={second} />
    </>
  );
  const view = render(
    <QueryClientProvider client={client}>
      <EntityDisplayImagesProvider
        refs={emptyRefs}
        collectMountedRefs
        queryOptions={queryOptions}
      >
        {children}
      </EntityDisplayImagesProvider>
    </QueryClientProvider>,
  );
  const initial = onFirst.mock.calls.length;
  await act(async () => {
    pending.resolve({
      [entityDisplayImageKey(second)]: {
        url: "https://images.example/second.jpg",
      },
    });
  });
  await screen.findByText("https://images.example/second.jpg");
  expect(onFirst).toHaveBeenCalledTimes(initial);
  expect(screen.getByLabelText(first.entityId)).toHaveTextContent("empty");
  view.unmount();
  client.clear();
});

it("dispatches coalesced displayImages with batch:false on a microtask across explicit and collected mounts", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const calls: Array<{
    operation: string;
    batch: boolean | undefined;
    refs: unknown;
  }> = [];
  const restore = overrideOperationDispatch(
    async (operation, input, transport) => {
      calls.push({
        operation,
        batch: transport.batch,
        refs:
          typeof input === "object" && input !== null && "refs" in input
            ? input.refs
            : undefined,
      });
      return {
        ok: true,
        data: {
          [entityDisplayImageKey(first)]: {
            url: "https://images.example/first.jpg",
          },
          [entityDisplayImageKey(second)]: {
            url: "https://images.example/second.jpg",
          },
        },
      };
    },
  );
  try {
    const view = render(
      <QueryClientProvider client={client}>
        <EntityDisplayImagesProvider refs={emptyRefs} collectMountedRefs>
          <EntityDisplayImagesProvider refs={[first]}>
            <Thumbnail record={first} />
          </EntityDisplayImagesProvider>
          <Thumbnail record={second} />
        </EntityDisplayImagesProvider>
      </QueryClientProvider>,
    );
    await screen.findByText("https://images.example/first.jpg");
    await screen.findByText("https://images.example/second.jpg");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      operation: "entityMedia.displayImages",
      batch: false,
    });
    expect(calls[0]?.refs).toEqual(expect.arrayContaining([first, second]));
    view.unmount();
  } finally {
    restore();
    client.clear();
  }
});

it("extracts seeded display images from a detail record and skips redundant RPCs for seeded refs", async () => {
  const inventoryRecord = {
    id: "INV-AAAAA",
    fields: {
      displayImages: {
        current: {
          assignment: null,
          controls: { kind: "readonly", reason: "computed" },
        },
        result: {
          kind: "live",
          decision: {
            outcome: {
              kind: "value",
              value: [
                {
                  id: "IMG-33333",
                  url: "https://images.example/inv.jpg",
                },
              ],
            },
            provenance: { kind: "computed" },
          },
        },
      },
    },
    product: {
      id: "PRD-AAAAA",
      name: "Test product",
      displayImages: [
        {
          id: "IMG-22222",
          url: "https://images.example/prod.jpg",
        },
      ],
    },
    location: {
      id: "LOC-AAAAA",
      name: "Pantry",
    },
  };
  const seeded = extractSeededDisplayImages("inventory", inventoryRecord);
  expect(seeded).toEqual({
    "inventory:INV-AAAAA": { url: "https://images.example/inv.jpg" },
    "product:PRD-AAAAA": { url: "https://images.example/prod.jpg" },
  });
  // Uncarried embedded refs (`location`) must not be falsely seeded as null.
  expect(Object.hasOwn(seeded, "location:LOC-AAAAA")).toBe(false);

  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const dispatched: unknown[] = [];
  const restore = overrideOperationDispatch(async (operation, input) => {
    dispatched.push({ operation, input });
    return {
      ok: true,
      data: {
        "location:LOC-AAAAA": { url: "https://images.example/loc.jpg" },
      },
    };
  });
  try {
    const view = render(
      <QueryClientProvider client={client}>
        <EntityDisplayImagesProvider refs={emptyRefs} collectMountedRefs>
          <EntityDisplayImagesProvider refs={emptyRefs} seeded={seeded}>
            <Thumbnail
              record={{ entityKind: "product", entityId: "PRD-AAAAA" }}
            />
            <Thumbnail
              record={{ entityKind: "location", entityId: "LOC-AAAAA" }}
            />
          </EntityDisplayImagesProvider>
        </EntityDisplayImagesProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByLabelText("PRD-AAAAA")).toHaveTextContent(
      "https://images.example/prod.jpg",
    );
    await screen.findByText("https://images.example/loc.jpg");
    expect(dispatched).toEqual([
      {
        operation: "entityMedia.displayImages",
        input: {
          refs: [{ entityKind: "location", entityId: "LOC-AAAAA" }],
        },
      },
    ]);
    view.unmount();
  } finally {
    restore();
    client.clear();
  }
});

it("skips entityMedia.displayImages RPCs for media-less entities, explicit null EntityPill displayImage, and seeded vendorLogo nulls", async () => {
  const shortcodeSet = new Set<string>(shortcodeEntities);
  const supplemental = new Set([
    "ledgerParty",
    "shipment",
    "sourceTransactionRecord",
  ]);
  for (const entity of entitySchema.options) {
    const expected =
      shortcodeSet.has(entity) &&
      (supplemental.has(entity) ||
        imageDisplayPolicy[entity].storage !== false ||
        imageDisplayPolicy[entity].displaySources.length > 0);
    expect({
      entity,
      supported: entitySupportsDisplayImage(entity),
    }).toEqual({
      entity,
      supported: expected,
    });
  }

  const purchaseRecord = {
    id: "PUR-AAAAA",
    vendorId: "VEN-AAAAA",
    vendorLogo: null,
    displayCover: { image: null, count: 0, coverMode: "auto" },
  };
  const seeded = extractSeededDisplayImages("purchase", purchaseRecord);
  expect(seeded).toEqual({
    "purchase:PUR-AAAAA": null,
    "vendor:VEN-AAAAA": null,
  });

  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const dispatched: unknown[] = [];
  const restore = overrideOperationDispatch(async (operation, input) => {
    dispatched.push({ operation, input });
    return { ok: true, data: {} };
  });
  try {
    const view = render(
      <QueryClientProvider client={client}>
        <EntityDisplayImagesProvider refs={emptyRefs} collectMountedRefs>
          <EntityDisplayImagesProvider refs={emptyRefs} seeded={seeded}>
            <Thumbnail
              record={{ entityKind: "email", entityId: "EML-AAAAA" }}
            />
            <Thumbnail
              record={{
                entityKind: "spendingCategory",
                entityId: "CAT-AAAAA",
              }}
            />
            <Thumbnail
              record={{ entityKind: "vendor", entityId: "VEN-AAAAA" }}
            />
            <EntityPill
              entity="product"
              id="PRD-NULL1"
              name="No cover product"
              displayImage={null}
            />
          </EntityDisplayImagesProvider>
        </EntityDisplayImagesProvider>
      </QueryClientProvider>,
    );
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(dispatched).toEqual([]);
    view.unmount();
  } finally {
    restore();
    client.clear();
  }
});

it("propagates cover updates from a seeded provider to sibling displayImages queries that cached null", async () => {
  const ref = { entityKind: "product", entityId: "PRD-COVER" } as const;
  const key = entityDisplayImageKey(ref);
  const siblingRefs = [ref];
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const dispatched: unknown[] = [];
  const restore = overrideOperationDispatch(async (operation, input) => {
    dispatched.push({ operation, input });
    return { ok: true, data: {} };
  });
  function Harness({ seeded }: { seeded: EntityDisplayImageMap }) {
    return (
      <QueryClientProvider client={client}>
        <EntityDisplayImagesProvider refs={emptyRefs} seeded={seeded}>
          <Thumbnail record={ref} />
        </EntityDisplayImagesProvider>
        <EntityDisplayImagesProvider refs={siblingRefs}>
          <output aria-label="sibling-wrap">
            <Thumbnail record={ref} />
          </output>
        </EntityDisplayImagesProvider>
      </QueryClientProvider>
    );
  }
  try {
    const view = render(<Harness seeded={{ [key]: null }} />);
    await act(async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(screen.getByLabelText("sibling-wrap")).toHaveTextContent("empty");
    expect(dispatched).toEqual([]);

    // Detail record reloads after uploading a cover; sibling query must receive
    // the new cover immediately without waiting for a second invalidation.
    view.rerender(
      <Harness
        seeded={{
          [key]: { url: "https://images.example/new-cover.jpg" },
        }}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByLabelText("sibling-wrap")).toHaveTextContent(
      "https://images.example/new-cover.jpg",
    );
    expect(dispatched).toEqual([]);
    view.unmount();
  } finally {
    restore();
    client.clear();
  }
});

it("skips stale null seeds when an existing displayImages query for that ref is invalidated", async () => {
  const ref = { entityKind: "product", entityId: "PRD-INVAL" } as const;
  const key = entityDisplayImageKey(ref);
  const otherRef = { entityKind: "location", entityId: "LOC-INVAL" } as const;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const dispatched: unknown[] = [];
  const restore = overrideOperationDispatch(async (operation, input) => {
    dispatched.push({ operation, input });
    return {
      ok: true,
      data: {
        [key]: { url: "https://images.example/fresh-after-invalidation.jpg" },
        [entityDisplayImageKey(otherRef)]: null,
      },
    };
  });
  try {
    // Pre-populate and invalidate an inactive displayImages query for `ref`.
    const existingOpts = entityMedia.displayImages.queryOptions({
      refs: [ref],
    });
    client.setQueryDefaults(existingOpts.queryKey, {
      meta: existingOpts.meta,
    });
    client.setQueryData(existingOpts.queryKey, { [key]: null });
    // oxlint-disable-next-line eslint/no-restricted-properties -- test simulates a cover invalidation marking the cached query stale.
    await client.invalidateQueries({
      queryKey: existingOpts.queryKey,
      exact: true,
      refetchType: "none",
    });

    const view = render(
      <QueryClientProvider client={client}>
        <EntityDisplayImagesProvider refs={emptyRefs} seeded={{ [key]: null }}>
          <span />
        </EntityDisplayImagesProvider>
        <EntityDisplayImagesProvider refs={[ref, otherRef]}>
          <Thumbnail record={ref} />
        </EntityDisplayImagesProvider>
      </QueryClientProvider>,
    );
    await screen.findByText(
      "https://images.example/fresh-after-invalidation.jpg",
    );
    expect(dispatched).toHaveLength(1);
    view.unmount();
  } finally {
    restore();
    client.clear();
  }
});

it.each(["update", "removal"] as const)(
  "reconciles a mid-flight seed %s for a mixed displayImages batch",
  async (change) => {
    const productRef = {
      entityKind: "product",
      entityId: "PRD-MIXED",
    } as const;
    const locationRef = {
      entityKind: "location",
      entityId: "LOC-MIXED",
    } as const;
    const productKey = entityDisplayImageKey(productRef);
    const locationKey = entityDisplayImageKey(locationRef);
    const mixedRefs = [productRef, locationRef];
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let resolveLocationRpc:
      | ((value: { ok: true; data: EntityDisplayImageMap }) => void)
      | undefined;
    const dispatched: unknown[] = [];
    const restore = overrideOperationDispatch((operation, input) => {
      dispatched.push({ operation, input });
      if (dispatched.length === 2) {
        return Promise.resolve({
          ok: true,
          data: {
            [productKey]: { url: "https://images.example/current-cover.jpg" },
          },
        });
      }
      return new Promise((resolve) => {
        resolveLocationRpc = resolve as typeof resolveLocationRpc;
      });
    });

    function Harness({ seeded }: { seeded: EntityDisplayImageMap }) {
      return (
        <QueryClientProvider client={client}>
          <EntityDisplayImagesProvider refs={emptyRefs} seeded={seeded}>
            <span />
          </EntityDisplayImagesProvider>
          <EntityDisplayImagesProvider refs={mixedRefs}>
            <output aria-label="mixed-product">
              <Thumbnail record={productRef} />
            </output>
            <output aria-label="mixed-location">
              <Thumbnail record={locationRef} />
            </output>
          </EntityDisplayImagesProvider>
        </QueryClientProvider>
      );
    }

    try {
      // Mixed batch mounts: `productRef` hits the `null` seed while `locationRef`
      // dispatches an RPC that remains in flight.
      const view = render(<Harness seeded={{ [productKey]: null }} />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(dispatched).toEqual([
        {
          operation: "entityMedia.displayImages",
          input: { refs: [locationRef] },
        },
      ]);
      expect(resolveLocationRpc).toBeDefined();

      // While the location RPC is still in flight, the provider's product seed
      // updates from `null` to the newly uploaded cover.
      view.rerender(
        <Harness
          seeded={
            change === "removal"
              ? {}
              : {
                  [productKey]: {
                    url: "https://images.example/mid-flight-cover.jpg",
                  },
                }
          }
        />,
      );

      // Now the in-flight location RPC finishes: the mixed batch must resolve
      // with the product's updated cover instead of the pre-await `null` seed.
      await act(async () => {
        resolveLocationRpc?.({
          ok: true,
          data: {
            [locationKey]: { url: "https://images.example/loc-mixed.jpg" },
          },
        });
        await Promise.resolve();
      });

      expect(
        await screen.findByText(
          change === "removal"
            ? "https://images.example/current-cover.jpg"
            : "https://images.example/mid-flight-cover.jpg",
        ),
      ).toBeTruthy();
      expect(
        await screen.findByText("https://images.example/loc-mixed.jpg"),
      ).toBeTruthy();
      expect(dispatched).toHaveLength(change === "removal" ? 2 : 1);
      expect(dispatched.slice(1)).toEqual(
        change === "removal"
          ? [
              {
                operation: "entityMedia.displayImages",
                input: { refs: [productRef] },
              },
            ]
          : [],
      );
      view.unmount();
    } finally {
      restore();
      client.clear();
    }
  },
);

it("preserves a freshly fetched server cover when a late null seed registers mid-flight", async () => {
  const productRef = { entityKind: "product", entityId: "PRD-SRV1" } as const;
  const locationRef = {
    entityKind: "location",
    entityId: "LOC-SRV1",
  } as const;
  const productKey = entityDisplayImageKey(productRef);
  const locationKey = entityDisplayImageKey(locationRef);
  const refs = [productRef, locationRef];
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  let resolveRpc:
    | ((value: { ok: true; data: EntityDisplayImageMap }) => void)
    | undefined;
  const dispatched: unknown[] = [];
  const restore = overrideOperationDispatch(
    (operation, input) =>
      new Promise((resolve) => {
        dispatched.push({ operation, input });
        resolveRpc = resolve as typeof resolveRpc;
      }),
  );

  function Harness({ lateNullSeed }: { lateNullSeed: boolean }) {
    return (
      <QueryClientProvider client={client}>
        {lateNullSeed && (
          <EntityDisplayImagesProvider
            refs={emptyRefs}
            seeded={{ [productKey]: null }}
          >
            <span />
          </EntityDisplayImagesProvider>
        )}
        <EntityDisplayImagesProvider refs={refs}>
          <Thumbnail record={productRef} />
          <Thumbnail record={locationRef} />
        </EntityDisplayImagesProvider>
      </QueryClientProvider>
    );
  }

  try {
    // Pre-populate and invalidate an inactive displayImages query for
    // `productRef` so it must be fetched from the server.
    const existingOpts = entityMedia.displayImages.queryOptions({
      refs: [productRef],
    });
    client.setQueryDefaults(existingOpts.queryKey, {
      meta: existingOpts.meta,
    });
    client.setQueryData(existingOpts.queryKey, { [productKey]: null });
    // oxlint-disable-next-line eslint/no-restricted-properties -- test simulates an invalidated ref fetched from the server.
    await client.invalidateQueries({
      queryKey: existingOpts.queryKey,
      exact: true,
      refetchType: "none",
    });

    const view = render(<Harness lateNullSeed={false} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dispatched).toEqual([
      {
        operation: "entityMedia.displayImages",
        input: { refs: [productRef, locationRef] },
      },
    ]);

    // While the RPC is in flight, a late provider registers a stale `null` seed
    // for `productRef`.
    view.rerender(<Harness lateNullSeed />);

    // Server returns the real cover for `productRef`; post-await reconciliation
    // must NOT overwrite it with the late `null` seed.
    await act(async () => {
      resolveRpc?.({
        ok: true,
        data: {
          [productKey]: { url: "https://images.example/server-cover.jpg" },
          [locationKey]: null,
        },
      });
      await Promise.resolve();
    });

    expect(
      await screen.findByText("https://images.example/server-cover.jpg"),
    ).toBeTruthy();
    view.unmount();
  } finally {
    restore();
    client.clear();
  }
});
