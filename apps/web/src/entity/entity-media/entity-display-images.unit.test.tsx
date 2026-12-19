import type { EntityRef } from "@cubby/schemas/entity";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";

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
