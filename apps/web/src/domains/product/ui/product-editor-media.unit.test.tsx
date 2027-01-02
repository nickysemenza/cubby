import { productFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/product";
import type { ResolvedListItem } from "@cubby/schemas/field-resolution";
import type { ProductCategoryFeature } from "@cubby/schemas/product-category-fields";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen } from "@testing-library/react";
import { useForm, type FieldValues } from "react-hook-form";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";

import { productMedia } from "./product-editor-media";

const productDetailOut = productFieldEnvelopeSchemas.detail;

const people = [
  {
    label: "Alex",
    ref: { entityKind: "ledgerParty", entityId: "LPTY-ALEX" },
    inherited: false,
  },
  {
    label: "Sam",
    ref: { entityKind: "ledgerParty", entityId: "LPTY-SAM" },
    inherited: true,
  },
];

function Editor({
  feature = "apparel",
  owners = people,
}: {
  feature?: ProductCategoryFeature;
  owners?: ResolvedListItem[];
}) {
  const form = useForm<FieldValues>({
    defaultValues: { name: "Work shirt", color: "Black", notes: "" },
  });
  const fields = productDetailOut.shape.fields.shape;
  const { actions } = productMedia({
    form,
    record: {
      id: testShortcode("product", "PRD-SHARE"),
      fields: {
        categoryFeature: fieldValueFixture(fields.categoryFeature, feature),
        owners: fieldValueFixture(fields.owners, owners),
      },
    },
    existingImages: [],
    pendingImages: [],
  });
  return (
    <form>
      <label>
        Name <input {...form.register("name")} />
      </label>
      <label>
        Color <input {...form.register("color")} />
      </label>
      <label>
        Notes <input {...form.register("notes")} />
      </label>
      {actions}
    </form>
  );
}

const warningPrefix = /Saving updates the garment details shared/i;
const warning = /listed owners include Alex and Sam/i;

describe("shared garment edit warning", () => {
  let harness: ReturnType<typeof createEditorBrowserTestHarness>;
  beforeEach(() => {
    harness = createEditorBrowserTestHarness();
  });
  afterEach(() => harness.dispose());

  it("appears for garment changes and clears when they are reverted", () => {
    render(<Editor />, { wrapper: harness.wrapper });
    expect(screen.queryByText(warningPrefix)).toBeNull();
    fireEvent.change(screen.getByLabelText("Notes"), {
      target: { value: "Photo on file" },
    });
    expect(screen.queryByText(warningPrefix)).toBeNull();

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Work overshirt" },
    });
    const statusText = screen.getByRole("status").textContent;
    expect(statusText).toMatch(warningPrefix);
    expect(statusText).toMatch(warning);

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Work shirt" },
    });
    expect(screen.queryByText(warningPrefix)).toBeNull();
    fireEvent.change(screen.getByLabelText("Color"), {
      target: { value: "" },
    });
    const colorStatusText = screen.getByRole("status").textContent;
    expect(colorStatusText).toMatch(warningPrefix);
    expect(colorStatusText).toMatch(warning);
  });

  it.each([
    { feature: "tools", owners: people },
    { feature: "apparel", owners: people.slice(0, 1) },
    {
      feature: "apparel",
      owners: [people[0]!, { label: "Unknown", ref: null, inherited: true }],
    },
    { feature: "apparel", owners: [] },
  ] as const)("keeps the editor quiet for $feature with $owners", (props) => {
    render(<Editor {...props} owners={[...props.owners]} />, {
      wrapper: harness.wrapper,
    });
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Work overshirt" },
    });
    expect(screen.queryByText(warningPrefix)).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });
});
