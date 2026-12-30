import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { testShortcode } from "@cubby/schemas/testing";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";

import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { getEntityListItemSchema } from "~/entity/model/read-schemas/list-contracts";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { operationWireValueSchema } from "~/lib/operation-result";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { mock } from "~/lib/test/mock-schema";

import { ProductWishlistToggle } from "./product-wishlist-toggle";

const ledgerPartyListItem = getEntityListItemSchema("ledgerParty");
const wishlistItemListItem = getEntityListItemSchema("wishlistItem");

it("withholds wishlist writes until membership is known and exposes a saved item as pressed", async () => {
  const harness = createBrowserTestHarness();
  const first = Promise.withResolvers<never>();
  const partyId = testShortcode("ledgerParty", "LPY-AAA2");
  const party = {
    ...mock(ledgerPartyListItem, {
      overrides: {
        id: partyId,
        name: "Sample member",
        kind: "member",
      },
    }),
    actions: [],
  };
  const savedItem = {
    ...mock(wishlistItemListItem, {
      overrides: {
        id: testShortcode("wishlistItem", "WSH-AAA2"),
        ledgerPartyId: partyId,
        fields: {
          effectiveBought: fieldValueFixture(
            entityFieldEnvelopeSchemas.wishlistItem.list.shape.fields.shape
              .effectiveBought,
            undefined,
          ),
        },
      },
    }),
    actions: [],
  };
  const readItems = vi.fn<
    () => Promise<{
      items: Array<typeof savedItem>;
      meta: { pageIndex: number; pageSize: number; hasNextPage: boolean };
    }>
  >();
  readItems.mockReturnValueOnce(first.promise);
  readItems.mockResolvedValueOnce({
    items: [savedItem],
    meta: { pageIndex: 0, pageSize: 50, hasNextPage: false },
  });

  const restore = overrideOperationDispatch(async (operation, input) => {
    if (operation !== "entity.list") throw new Error(operation);
    const { entity } = input as { entity: string };
    if (entity === "ledgerParty") {
      return {
        ok: true,
        data: operationWireValueSchema.parse({
          items: [party],
          meta: { pageIndex: 0, pageSize: 50, hasNextPage: false },
        }),
      };
    }
    if (entity === "wishlistItem") {
      return {
        ok: true,
        data: operationWireValueSchema.parse(await readItems()),
      };
    }
    throw new Error(`Unexpected entity list read: ${entity}`);
  });

  try {
    render(<ProductWishlistToggle productId="PRD-AAA2" />, {
      wrapper: harness.wrapper,
    });
    await waitFor(() => expect(readItems).toHaveBeenCalledOnce());
    expect(screen.queryByRole("button", { name: "Sample member" })).toBeNull();
    await act(async () =>
      first.reject(new Error("Synthetic wishlist read failed")),
    );
    expect(
      await screen.findByText("Synthetic wishlist read failed"),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Sample member" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByRole("button", { name: "Sample member" }),
    ).toHaveAttribute("aria-pressed", "true");
  } finally {
    restore();
    harness.dispose();
  }
});
