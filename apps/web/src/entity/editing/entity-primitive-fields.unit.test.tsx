import type { Entity } from "@cubby/schemas/entity";
import { generatedEntityEditIntents } from "@cubby/schemas/entity-edit-intents";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { zodResolver } from "@hookform/resolvers/zod";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { FormProvider, useForm, useWatch } from "react-hook-form";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { renderWithEditorMetadata as render } from "#web/tests/editor-metadata.fixtures.ts";
import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import type { EntitySuggestionsOperations } from "~/entity/suggestions/field-suggestion";
import { FieldSuggestionProvider } from "~/entity/suggestions/field-suggestion-provider";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { sleep } from "~/lib/retry";
import { isReferencePickerEntity } from "~/ui/forms/reference-picker-entities";

import {
  EntityIntentFields,
  EntityPrimitiveFields,
  type PrimitiveFieldModel,
} from "./entity-primitive-fields";
import { entitySelectOptionsFor } from "./select-options";

installFeatures();

type IngredientValues = { name: string; usuallyOnHand: boolean };
type NumericValues = Record<string, number | null | undefined>;

function TestForm({
  onSubmit,
  mode = "create",
}: {
  onSubmit: (values: IngredientValues) => void;
  mode?: "create" | "edit";
}) {
  const schema = z.object({
    name: z.string().min(1, "Name is required"),
    usuallyOnHand: z.boolean(),
  });
  const form = useForm({
    resolver: zodResolver(schema),
    defaultValues: { name: "", usuallyOnHand: false },
  });
  return (
    <FormProvider {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)}>
        <EntityPrimitiveFields
          entity="ingredient"
          mode={mode}
          exclude={["aliases", "naKinds"]}
          options={{ name: { placeholder: "Enter ingredient name" } }}
        />
        <button type="submit">Save</button>
      </form>
    </FormProvider>
  );
}

function NumericForm({
  entity,
  field,
  exclude,
  defaultValue,
  onSubmit,
}: {
  entity: "product" | "ledgerTransfer";
  field: string;
  exclude: readonly string[];
  defaultValue: number | null;
  onSubmit: (values: NumericValues) => void;
}) {
  const form = useForm<NumericValues>({
    defaultValues: { [field]: defaultValue },
  });
  return (
    <FormProvider {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)}>
        <EntityPrimitiveFields
          entity={entity}
          mode="create"
          exclude={exclude}
        />
        <button type="submit">Save</button>
      </form>
    </FormProvider>
  );
}

function NestedIngredientForm({
  onSubmit,
}: {
  onSubmit: (values: { draft: IngredientValues }) => void;
}) {
  const form = useForm({
    defaultValues: { draft: { name: "", usuallyOnHand: false } },
  });
  return (
    <FormProvider {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)}>
        <EntityPrimitiveFields
          entity="ingredient"
          mode="create"
          include={["name", "usuallyOnHand"]}
          paths={{ name: "draft.name", usuallyOnHand: "draft.usuallyOnHand" }}
        />
        <button type="submit">Save nested</button>
      </form>
    </FormProvider>
  );
}

function LocationMainFields() {
  const form = useForm({ defaultValues: { name: "", imageOrder: "[]" } });
  return (
    <FormProvider {...form}>
      <EntityPrimitiveFields entity="location" mode="edit" section="main" />
    </FormProvider>
  );
}

/** Same section, wrapped in the provider a real edit dialog mounts — proves
 * `renderPrimitiveField`'s select branch actually wires `suggestField` off
 * `control.suggest` (`location.type`, see `04-location.entity.ts`) through to
 * a rendered hint, not just that the hook itself works (already covered by
 * `use-auto-field-suggestion.unit.test.tsx`). */
function LocationMainFieldsWithSuggestions({
  operations,
}: {
  operations: EntitySuggestionsOperations;
}) {
  const form = useForm({
    defaultValues: { name: "Garage Shelf", imageOrder: "[]" },
  });
  return (
    <FormProvider {...form}>
      <FieldSuggestionProvider
        entity="location"
        mode="edit"
        operations={operations}
      >
        <EntityPrimitiveFields entity="location" mode="edit" section="main" />
      </FieldSuggestionProvider>
    </FormProvider>
  );
}

function RecipeNotesForm({
  onSubmit,
}: {
  onSubmit: (values: { notes: string | null }) => void;
}) {
  const form = useForm<{ notes: string | null }>({
    defaultValues: { notes: "Original note" },
  });
  return (
    <FormProvider {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)}>
        <EntityPrimitiveFields
          entity="recipe"
          mode="edit"
          include={["notes"]}
          options={{ notes: { rows: 4, placeholder: "Recipe notes" } }}
        />
        <button type="submit">Save notes</button>
      </form>
    </FormProvider>
  );
}

function CardScalarFields({
  onSubmit,
}: {
  onSubmit: (values: unknown) => void;
}) {
  const form = useForm({
    defaultValues: { network: "visa" },
  });
  return (
    <FormProvider {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)}>
        <EntityPrimitiveFields
          entity="financialAccount"
          mode="edit"
          include={["network"]}
        />
        <button type="submit">Save card fields</button>
      </form>
    </FormProvider>
  );
}

describe("EntityPrimitiveFields", () => {
  it("edits the card network through its generic scalar control", async () => {
    const harness = createBrowserTestHarness();
    try {
      let submitted: unknown;
      render(
        <CardScalarFields
          onSubmit={(values) => {
            submitted = values;
          }}
        />,
        { wrapper: harness.wrapper },
      );
      const picker = screen.getByRole("combobox", { name: "Network" });
      picker.focus();
      fireEvent.keyDown(picker, { key: "ArrowDown" });
      const item = screen.getByRole("option", { name: "Mastercard" });
      fireEvent.mouseMove(item);
      fireEvent.click(item);
      fireEvent.submit(
        screen.getByRole("button", { name: "Save card fields" }),
      );
      await waitFor(() =>
        expect(submitted).toEqual({
          network: "mastercard",
        }),
      );
    } finally {
      harness.dispose();
    }
  });
  it("keeps serialized image ordering in the specialized image editor", () => {
    const harness = createBrowserTestHarness();
    try {
      render(<LocationMainFields />, { wrapper: harness.wrapper });
      expect(screen.getByRole("textbox", { name: "Name" })).toBeVisible();
      // Serialized image ordering must never surface as a text control.
      expect(
        screen.getAllByRole("textbox").map((el) => el.getAttribute("name")),
      ).toEqual(["name"]);
      expect(screen.queryByLabelText(/image order/i)).not.toBeInTheDocument();
      // `type` is the only combobox: its manifest `control.kind: "select"`
      // (added for `control.suggest`, see `04-location.entity.ts`) is the sole
      // legitimate one in this section; `imageOrder`'s JSON must never surface
      // as a second one.
      expect(screen.getByRole("combobox", { name: "Type" })).toBeVisible();
      expect(screen.getAllByRole("combobox")).toHaveLength(1);
    } finally {
      harness.dispose();
    }
  });

  it("renders a suggestion hint for a select field declared with control.suggest", async () => {
    const operations: EntitySuggestionsOperations = {
      suggestFields: ai.suggestFields.withTransport(async () => ({
        suggestions: {
          type: {
            value: "room",
            label: "Room",
            detail: null,
            confidence: "high",
            probability: 0.95,
            reasoning: "",
            alternatives: [],
            operation: "set",
            removals: [],
          },
        },
      })),
    };
    const harness = createBrowserTestHarness();
    render(<LocationMainFieldsWithSuggestions operations={operations} />, {
      wrapper: harness.wrapper,
    });
    expect(await screen.findByText("room")).toBeInTheDocument();
    harness.dispose();
  });

  it("preserves nullable Markdown notes and textarea sizing when clearing", async () => {
    let submitted: unknown;
    render(
      <RecipeNotesForm
        onSubmit={(values) => {
          submitted = values;
        }}
      />,
    );
    const notes = screen.getByRole("textbox", { name: "Notes" });
    expect(notes).toHaveAttribute("rows", "4");
    expect(notes).toHaveAttribute("placeholder", "Recipe notes");
    fireEvent.change(notes, { target: { value: "" } });
    fireEvent.submit(screen.getByRole("button", { name: "Save notes" }));
    await sleep(0);
    expect(submitted).toEqual({ notes: null });
  });

  it("submits mapped nested paths through RHF", async () => {
    let submitted: unknown;
    render(
      <NestedIngredientForm onSubmit={(values) => (submitted = values)} />,
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Flour" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Usually on hand" }));
    fireEvent.submit(screen.getByRole("button", { name: "Save nested" }));
    await sleep(0);
    expect(submitted).toEqual({
      draft: { name: "Flour", usuallyOnHand: true },
    });
  });

  it("updates checkbox values and submits them through the real RHF context", async () => {
    let submitted: unknown;
    render(<TestForm onSubmit={(values) => (submitted = values)} />);

    fireEvent.click(screen.getByRole("checkbox", { name: "Usually on hand" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Flour" },
    });
    fireEvent.submit(screen.getByRole("button", { name: "Save" }));

    await sleep(0);
    expect(submitted).toEqual({ name: "Flour", usuallyOnHand: true });
  });

  it("keeps RHF validation errors attached to the labeled text control", async () => {
    render(<TestForm onSubmit={() => undefined} />);

    fireEvent.submit(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Name is required",
    );
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveAttribute(
      "aria-invalid",
      "true",
    );
  });

  it.each([
    ["nullable", "product", "expectedQuantity", null, null],
    ["required", "ledgerTransfer", "amount", 4, undefined],
  ] as const)(
    "keeps empty %s numeric values truthful",
    async (_, entity, field, initial, expected) => {
      let submitted: unknown;
      const excluded =
        entity === "product"
          ? [
              "name",
              "aliases",
              "tags",
              "upc",
              "isbn",
              "fdc_id",
              "brandName",
              "model",
              "notes",
              "category",
              "ingredientId",
              "price",
              "unitMappings",
              "externalIds",
              "usdaUnavailable",
              "stockTracked",
              "pendingImageIds",
            ]
          : [
              "fromPartyId",
              "toPartyId",
              "date",
              "notes",
              "sourceClaims",
              "evidenceTransactionIds",
            ];
      render(
        <NumericForm
          entity={entity}
          field={field}
          exclude={excluded}
          defaultValue={initial}
          onSubmit={(values) => (submitted = values)}
        />,
      );
      const input = screen.getByRole("textbox", {
        name: /quantity|amount/i,
      });
      fireEvent.change(input, { target: { value: "" } });
      fireEvent.submit(screen.getByRole("button", { name: "Save" }));
      await sleep(0);
      expect(submitted).toEqual({ [field]: expected });
    },
  );
});

/**
 * Reactive to the *live form*, not the record (`presentation.edit.hiddenWhen`
 * on `16-expense.entity.ts`, mirroring the old hand-rolled `ExpenseCaptureFields`'
 * `hasProduct` toggle — see `editor-presentations.tsx`).
 */
type ExpenseCaptureTestValues = {
  name: string;
  lineKind: string;
  cost: number | null;
  date: string;
  future: boolean;
  projectId: string | null;
  productId: string | null;
  spendingCategoryId: string | null;
  productQuantity: number | null;
  vendor: string;
  orderId: string;
  trade: string;
  costType: string;
};

function ExpenseCaptureFields({
  intent = "capture",
  operations,
}: {
  intent?: "capture" | "full";
  operations?: EntitySuggestionsOperations;
}) {
  const form = useForm<ExpenseCaptureTestValues>({
    defaultValues: {
      name: "",
      lineKind: "auto",
      cost: null,
      date: "",
      future: false,
      projectId: null,
      productId: null,
      spendingCategoryId: null,
      productQuantity: null,
      vendor: "",
      orderId: "",
      trade: "other",
      costType: "materials",
    },
  });
  const [projectId, lineKind, productId, spendingCategoryId] = useWatch({
    control: form.control,
    name: ["projectId", "lineKind", "productId", "spendingCategoryId"],
  });
  const fields = (
    <>
      <button
        type="button"
        onClick={() =>
          form.setValue("productId", "PRD-4K7M", { shouldDirty: true })
        }
      >
        Set product
      </button>
      <button
        type="button"
        onClick={() =>
          form.setValue("projectId", "PRJ-4K7M", { shouldDirty: true })
        }
      >
        Set project
      </button>
      <button
        type="button"
        onClick={() =>
          form.setValue("spendingCategoryId", "SPC-4K7M", {
            shouldDirty: true,
          })
        }
      >
        Set category
      </button>
      <button
        type="button"
        onClick={() => form.setValue("lineKind", "tax", { shouldDirty: true })}
      >
        Set tax
      </button>
      <button
        type="button"
        onClick={() =>
          form.setValue("lineKind", "unclassified", { shouldDirty: true })
        }
      >
        Set unclassified
      </button>
      <output data-testid="project-value">{projectId}</output>
      <output data-testid="line-kind-value">{lineKind}</output>
      <output data-testid="product-value">{productId}</output>
      <output data-testid="category-value">{spendingCategoryId}</output>
      <EntityIntentFields entity="expense" intent={intent} />
    </>
  );
  return (
    <FormProvider {...form}>
      {operations ? (
        <FieldSuggestionProvider
          entity="expense"
          mode="create"
          fieldKeys={["lineKind"]}
          operations={operations}
        >
          {fields}
        </FieldSuggestionProvider>
      ) : (
        fields
      )}
    </FormProvider>
  );
}

function PlantEditor({ days }: { days: number | null }) {
  const form = useForm({ defaultValues: { daysFromSowMin: days } });
  return (
    <FormProvider {...form}>
      <button
        type="button"
        onClick={() =>
          form.setError("daysFromSowMin", { message: "Check the sowing date" })
        }
      >
        Reject date
      </button>
      <EntityIntentFields entity="plant" intent="full" mode="edit" />
    </FormProvider>
  );
}

describe("EntityIntentFields", () => {
  let harness: ReturnType<typeof createBrowserTestHarness>;

  beforeEach(() => {
    harness = createBrowserTestHarness();
  });

  afterEach(() => {
    harness.dispose();
  });

  it("opens an empty group when a field is rejected", async () => {
    render(<PlantEditor days={null} />, { wrapper: harness.wrapper });
    const trigger = screen.getByRole("button", { name: "Days to harvest" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(screen.getByRole("button", { name: "Reject date" }));
    await waitFor(() =>
      expect(trigger).toHaveAttribute("aria-expanded", "true"),
    );
  });

  it("opens the entire group when one numeric value is filled", () => {
    render(<PlantEditor days={45} />, { wrapper: harness.wrapper });
    expect(
      screen.getByRole("button", { name: "Days to harvest" }),
    ).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByLabelText("From transplant (max)")).toBeInTheDocument();
  });

  it("hides lineKind once a product is picked and shows productQuantity instead (hiddenWhen)", () => {
    render(<ExpenseCaptureFields />, { wrapper: harness.wrapper });
    expect(screen.getByLabelText("Line kind")).toBeInTheDocument();
    expect(screen.queryByLabelText("Product quantity")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Set product" }));

    expect(screen.queryByLabelText("Line kind")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Product quantity")).toBeInTheDocument();
    expect(screen.getByLabelText("Project")).toBeInTheDocument();
  });

  it("holds a high-confidence tax role suggestion for review without clearing explicit fields", async () => {
    let suggestionRequests = 0;
    const operations: EntitySuggestionsOperations = {
      suggestFields: ai.suggestFields.withTransport(async () => {
        suggestionRequests += 1;
        return {
          suggestions: {
            lineKind: {
              value: "tax",
              label: "Tax",
              detail: null,
              confidence: "high",
              probability: 0.98,
              reasoning: "The receipt labels this amount as sales tax.",
              alternatives: [],
              operation: "set",
              removals: [],
            },
          },
        };
      }),
    };

    render(<ExpenseCaptureFields intent="full" operations={operations} />, {
      wrapper: harness.wrapper,
    });
    fireEvent.click(screen.getByRole("button", { name: "Set project" }));
    fireEvent.click(screen.getByRole("button", { name: "Set category" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Sales tax" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Suggest line kind" }));

    await waitFor(() => expect(suggestionRequests).toBeGreaterThan(0));
    expect(screen.getByTestId("line-kind-value")).toHaveTextContent("auto");
    expect(screen.getByLabelText("Project")).toBeInTheDocument();
    expect(screen.getByLabelText("Spending category")).toBeInTheDocument();
    expect(screen.getByTestId("project-value")).toHaveTextContent("PRJ-4K7M");
    expect(screen.getByTestId("category-value")).toHaveTextContent("SPC-4K7M");
  });

  it('offers lineKind\'s create-only "auto" sentinel on create but not on edit', () => {
    // `"auto"` isn't a real `ExpenseLineKind` — offering it once a record is
    // being edited would let a submit fail validation on a value only the
    // create-only `buildData` strips (`definitions.ts`).
    expect(
      entitySelectOptionsFor("expense", "lineKind", "create"),
    ).toContainEqual(expect.objectContaining({ value: "auto" }));
    expect(
      entitySelectOptionsFor("expense", "lineKind", "edit"),
    ).not.toContainEqual(expect.objectContaining({ value: "auto" }));
  });

  it("clears and hides a direct project when a line becomes a purchase adjustment", async () => {
    render(<ExpenseCaptureFields />, { wrapper: harness.wrapper });
    expect(screen.getByLabelText("Project")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Set project" }));
    expect(screen.getByTestId("project-value")).toHaveTextContent("PRJ-4K7M");
    fireEvent.click(screen.getByRole("button", { name: "Set tax" }));

    expect(screen.queryByLabelText("Project")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId("project-value")).toBeEmptyDOMElement(),
    );
  });

  it("clears policy-blocked fields when the user explicitly chooses unclassified", async () => {
    render(<ExpenseCaptureFields intent="full" />, {
      wrapper: harness.wrapper,
    });
    fireEvent.click(screen.getByRole("button", { name: "Set product" }));
    fireEvent.click(screen.getByRole("button", { name: "Set project" }));
    fireEvent.click(screen.getByRole("button", { name: "Set category" }));
    fireEvent.click(screen.getByRole("button", { name: "Set unclassified" }));

    expect(screen.queryByLabelText("Product")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Project")).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText("Spending category"),
    ).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId("product-value")).toBeEmptyDOMElement();
      expect(screen.getByTestId("project-value")).toBeEmptyDOMElement();
      expect(screen.getByTestId("category-value")).toBeEmptyDOMElement();
    });
  });

  it("renders a transient incompatible role and clears its blocked Product", async () => {
    render(<ExpenseCaptureFields />, { wrapper: harness.wrapper });
    fireEvent.click(screen.getByRole("button", { name: "Set product" }));
    fireEvent.click(screen.getByRole("button", { name: "Set tax" }));

    expect(screen.getByLabelText("Line kind")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId("product-value")).toBeEmptyDOMElement(),
    );
  });
});

describe("edit intent reference pickers", () => {
  it("has a picker for every reference an edit intent renders", () => {
    // A multi-reference without one throws and takes the whole form down; a
    // singular one degrades to a shortcode text input.
    const missing = Object.entries(generatedEntityEditIntents).flatMap(
      ([entity, intents]) =>
        Object.entries(intents.fields).flatMap(([intent, keys]) =>
          keys.flatMap((key: string) => {
            const model = entityFieldModels[entity as Entity] as {
              fields: readonly PrimitiveFieldModel[];
            };
            const field = model.fields.find(
              (candidate) => candidate.key === key,
            );
            // EntityIntentFields renders only fields with a control.
            const reference = field?.control ? field.reference : null;
            return reference && !isReferencePickerEntity(reference.entity)
              ? [`${entity}.${intent}.${key} -> ${reference.entity}`]
              : [];
          }),
        ),
    );
    expect(missing).toEqual([]);
  });
});
