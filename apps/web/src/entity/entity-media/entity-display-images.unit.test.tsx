import type { EntityRef } from "@cubby/schemas/entity";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";

import { entityMedia } from "~/integrations/tanstack-query/generated/domains/entityMedia.gen";

import {
  EntityDisplayImagesProvider,
  entityDisplayImageKey,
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
