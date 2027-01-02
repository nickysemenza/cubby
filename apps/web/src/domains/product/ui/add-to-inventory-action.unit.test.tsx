import { productFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/product";
import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { shortcode } from "@cubby/schemas/identifiers";
import { act, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { EntityPaletteActionGroup } from "~/domains/command-menu/ui/entity-palette-actions";
import type { EntityActionRow } from "~/entity/actions/entity-actions";
import {
  entityReadFixture,
  fieldValueFixture,
} from "~/entity/fields/field-envelope.fixtures";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { CommandDialog, CommandList } from "~/ui/primitives/command";
import {
  DropdownMenu,
  DropdownMenuContent,
} from "~/ui/primitives/dropdown-menu";

import { useAddToInventoryAction } from "./add-to-inventory-action";

const productDetailOut = productFieldEnvelopeSchemas.detail;

const SERVICE = shortcode("PRD-4K7M");
const GOOD = shortcode("PRD-8H2N");
const OTHER = shortcode("PRD-5V7Q");
const productRecord = (id: string) => ({
  ...entityReadFixture(entityFieldEnvelopeSchemas.product.detail, {
    id,
    name: id === OTHER ? "Synthetic second product" : "Synthetic product",
    fields: {
      categoryFeature: fieldValueFixture(
        productDetailOut.shape.fields.shape.categoryFeature,
        id === SERVICE ? "services" : "tools",
      ),
      brandName: fieldValueFixture(
        productDetailOut.shape.fields.shape.brandName,
        id === OTHER ? "Synthetic brand" : null,
      ),
    },
  }),
  actions: [],
});

let harness: ReturnType<typeof createEditorBrowserTestHarness>;
let restoreDispatch: () => void;
let handles: ReturnType<typeof useAddToInventoryAction>;

function Surfaces({ row }: { row: EntityActionRow }) {
  const action = useAddToInventoryAction();
  useEffect(() => {
    handles = action;
  });
  return (
    <DropdownMenu open>
      <DropdownMenuContent>
        <div>menu</div>
        {action.rowMenuItem(row)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

beforeEach(() => {
  harness = createEditorBrowserTestHarness();
  restoreDispatch = overrideOperationDispatch(async (operation, input) => ({
    ok: true,
    data: (operation === "entity.detail"
      ? productRecord(
          [SERVICE, OTHER].find((id) => JSON.stringify(input).includes(id)) ??
            GOOD,
        )
      : {}) as never,
  }));
});
afterEach(() => {
  restoreDispatch();
  harness.dispose();
});

describe("Add to inventory for a service product", () => {
  // A nested record's row and a typed shortcode name the product only.
  it("asks the product record when the row does not say what it is", async () => {
    const { rerender } = render(<Surfaces key="good" row={{ id: GOOD }} />, {
      wrapper: harness.wrapper,
    });
    const item = await screen.findByRole("menuitem", {
      name: "Add to inventory",
    });
    await waitFor(() => expect(item).not.toHaveAttribute("data-disabled"));

    rerender(<Surfaces key="service" row={{ id: SERVICE }} />);
    await waitFor(() =>
      expect(
        screen.queryByRole("menuitem", { name: "Add to inventory" }),
      ).toBeNull(),
    );
  });

  it("stages nothing when one of the rows is a service", async () => {
    render(<Surfaces row={{ id: GOOD }} />, { wrapper: harness.wrapper });
    const stage = async (...ids: string[]) => {
      let result: unknown;
      await act(async () => {
        result = await handles.run?.(ids.map((id) => ({ id })));
      });
      return [result, handles.dialog !== null];
    };
    expect(await stage(GOOD, SERVICE)).toEqual([{ success: false }, false]);
    expect(await stage(GOOD)).toEqual([{ success: true }, true]);
  });

  it("stages fetched names and brands for two rows supplied as shortcodes", async () => {
    render(<Surfaces row={{ id: GOOD }} />, { wrapper: harness.wrapper });
    await act(async () => {
      expect(await handles.run?.([{ id: GOOD }, { id: OTHER }])).toEqual({
        success: true,
      });
    });
    expect(handles.dialog).toMatchObject({
      props: {
        staged: [
          { id: GOOD, name: "Synthetic product", brandName: null },
          {
            id: OTHER,
            name: "Synthetic second product",
            brandName: "Synthetic brand",
          },
        ],
      },
    });
  });

  it("is left out of the palette once the record is read", () => {
    const group = (id: string, isPending: boolean) => (
      <CommandDialog open onOpenChange={() => undefined}>
        <CommandList>
          <EntityPaletteActionGroup
            actions={[
              {
                verb: "addToInventory",
                availability: (row) =>
                  handles.availability?.({
                    entity: "product",
                    surface: "palette-quick",
                    rows: [row],
                  }) ?? { status: "available" },
                run: () => undefined,
              },
            ]}
            shortcode={id}
            record={isPending ? undefined : productRecord(id)}
            isPending={isPending}
            onRun={() => undefined}
          />
        </CommandList>
      </CommandDialog>
    );
    render(<Surfaces row={productRecord(GOOD)} />, {
      wrapper: harness.wrapper,
    });
    const offered = () =>
      screen.queryByRole("option", { name: /Add to inventory/, hidden: true });
    const view = render(group(SERVICE, true));
    expect(offered()).toBeNull();
    view.rerender(group(SERVICE, false));
    expect(offered()).toBeNull();
    view.rerender(group(GOOD, false));
    expect(offered()).not.toBeNull();
  });
});
