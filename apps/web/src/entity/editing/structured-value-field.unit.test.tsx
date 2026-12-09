import { entitySchema } from "@cubby/schemas/entity";
import nativeVectors from "@cubby/shared/golden-vectors/structured-roundtrip.json";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { type FieldValues, FormProvider, useForm } from "react-hook-form";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  renderWithEditorMetadata as render,
  createEditorTestQueryClient,
} from "#web/tests/editor-metadata.fixtures.ts";

import { collectionDraft, type CollectionDescriptor } from "./collection-edit";
import { structuredSchemaFor } from "./structured-schema";
import { StructuredValueField } from "./structured-value-field";
import webVectors from "./structured-value.fixtures.json";

const queryClient = createEditorTestQueryClient();

const inputOf = (entity: string, field: string) =>
  z
    .array(z.object({ entity: z.string(), field: z.string(), input: z.json() }))
    .parse([...nativeVectors.vectors, ...webVectors.vectors])
    .find((vector) => vector.entity === entity && vector.field === field)
    ?.input;

function Harness({
  entity,
  field,
  label,
  initial,
  creating = true,
  onSubmit,
  collection,
  refreshed,
}: {
  entity: string;
  field: string;
  label: string;
  initial: z.core.util.JSONType;
  creating?: boolean;
  collection?: CollectionDescriptor;
  refreshed?: z.core.util.JSONType;
  onSubmit: (value: z.core.util.JSONType) => void;
}) {
  const schema = structuredSchemaFor(
    queryClient,
    entitySchema.parse(entity),
    field,
  );
  if (schema === undefined) throw new Error(`no schema for ${entity}.${field}`);
  const form = useForm<FieldValues>({ defaultValues: { [field]: initial } });
  return (
    <FormProvider {...form}>
      <form
        data-dirty={Object.keys(form.formState.dirtyFields).length > 0}
        onSubmit={form.handleSubmit((values) => onSubmit(values[field]))}
      >
        <StructuredValueField
          form={form}
          name={field}
          label={label}
          schema={schema}
          creating={creating}
          collection={collection}
        />
        {refreshed && (
          <button
            type="button"
            onClick={() =>
              form.reset({ [field]: refreshed }, { keepDirtyValues: true })
            }
          >
            Refresh saved snapshot
          </button>
        )}
        <button type="submit">Save</button>
      </form>
    </FormProvider>
  );
}

/** A choose-mode pick: open from the keyboard, hover, then click (Base UI
 * Select ignores a click whose pointer went down on the trigger). */
const choose = (name: string, option: string) => {
  const picker = screen.getByRole("combobox", { name });
  picker.focus();
  fireEvent.keyDown(picker, { key: "ArrowDown" });
  const item = screen.getByRole("option", { name: option });
  fireEvent.mouseMove(item);
  fireEvent.click(item);
};

describe("StructuredValueField", () => {
  it("retains explicit saved-row removal across a same-record refresh", async () => {
    const saved = [
      {
        source: "synthetic",
        kind: "catalog_number",
        externalId: "A",
        isPrimary: true,
        url: null,
      },
    ];
    const onSubmit = vi.fn();
    render(
      <Harness
        entity="product"
        field="externalIds"
        label="External IDs"
        creating={false}
        initial={collectionDraft(saved, false)}
        refreshed={collectionDraft(saved, false)}
        collection={{
          key: ["source", "kind", "externalId"],
          primary: { key: "isPrimary", scope: ["source", "kind"] },
        }}
        onSubmit={onSubmit}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Remove External IDs 1" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Refresh saved snapshot" }),
    );
    expect(screen.getByText(/Removal will be applied on Save/u)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /^Save$/u }));
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          collectionEdit: expect.objectContaining({
            rows: [expect.objectContaining({ value: null })],
          }),
        }),
      ),
    );
  });

  it("edits a source claim without ever showing or dropping its identity key", async () => {
    const onSubmit = vi.fn();
    const claims = inputOf("expense", "sourceClaims");
    render(
      <Harness
        entity="expense"
        field="sourceClaims"
        label="Source claims"
        initial={claims ?? null}
        onSubmit={onSubmit}
      />,
    );

    // The identity key is carried, never drawn; the person edits the review decision.
    expect(screen.queryByText(/source key/i)).toBeNull();
    expect(screen.getByRole("textbox", { name: "Source" })).toHaveValue(
      "synthetic-provider",
    );
    choose("Reconciliation", "Accept target amount");
    fireEvent.change(await screen.findByRole("textbox", { name: "Note" }), {
      target: { value: "Reviewed" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject([
      {
        source: "synthetic-provider",
        sourceKey: expect.stringMatching(/^v1:/u),
        reconciliation: { decision: "accept_target_amount", note: "Reviewed" },
      },
    ]);
  });

  it("makes a new account choose an identity kind instead of defaulting one", async () => {
    const onSubmit = vi.fn();
    render(
      <Harness
        entity="financialAccount"
        field="identity"
        label="Identity"
        initial={null}
        onSubmit={onSubmit}
      />,
    );

    const picker = screen.getByRole("combobox", { name: "Identity" });
    expect(picker).toHaveValue("");
    // No kind is chosen, so none of a kind's fields is drawn yet.
    expect(screen.queryByRole("textbox", { name: "Issuer" })).toBeNull();

    choose("Identity", "Credit card");
    expect(screen.queryByRole("textbox", { name: "Issuer" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      kind: "credit_card",

      network: null,
    });
  });

  it("adds and removes rows of a list", async () => {
    const onSubmit = vi.fn();
    render(
      <Harness
        entity="financialAccount"
        field="cardNumbers"
        label="Card numbers"
        initial={[]}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /add card number/i }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Last 4" }), {
      target: { value: "4242" },
    });
    choose("Kind", "Primary");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject([
      { last4: "4242", kind: "primary" },
    ]);
  });

  it("titles composite rows from their content and numbers an empty one", () => {
    render(
      <Harness
        entity="recipe"
        field="sections"
        label="Sections"
        initial={inputOf("recipe", "sections") ?? null}
        onSubmit={vi.fn()}
      />,
    );
    expect(screen.getByRole("heading", { name: "Dough" })).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "500g flour, sifted" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /add section/i }));
    expect(screen.getByRole("heading", { name: "Section 4" })).toBeVisible();
  });

  it("sends an edited claim's evidence under the identity key it was read with", async () => {
    const onSubmit = vi.fn();
    render(
      <Harness
        entity="expense"
        field="sourceClaims"
        label="Source claims"
        initial={inputOf("expense", "sourceClaims") ?? null}
        onSubmit={onSubmit}
      />,
    );

    fireEvent.change(screen.getByRole("textbox", { name: "Description" }), {
      target: { value: "Corrected description" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject([
      {
        sourceKey: expect.stringMatching(/^v1:/u),
        normalizedEvidence: { description: "Corrected description" },
      },
    ]);
  });

  it("locks an account's identity kind and carries projected scalar siblings without duplicate controls", () => {
    render(
      <Harness
        entity="financialAccount"
        field="identity"
        label="Identity"
        initial={inputOf("financialAccount", "identity") ?? null}
        creating={false}
        onSubmit={vi.fn()}
      />,
    );

    expect(screen.getByRole("combobox", { name: "Identity" })).toBeDisabled();
    expect(
      screen.queryByRole("textbox", { name: "Issuer" }),
    ).not.toBeInTheDocument();
  });

  it("warns that changing card numbers changes statement matching", () => {
    render(
      <Harness
        entity="financialAccount"
        field="cardNumbers"
        label="Card numbers"
        initial={[]}
        onSubmit={vi.fn()}
      />,
    );

    expect(
      screen.getByText(/statements are matched to this account/i),
    ).toBeVisible();
  });
});
