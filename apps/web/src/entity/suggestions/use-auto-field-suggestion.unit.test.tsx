import { financeCategoryApplyOut } from "@cubby/schemas/ai";
import type {
  FieldSuggestion,
  FieldSuggestionsInput,
  FieldSuggestionsOut,
} from "@cubby/schemas/ai";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  FormProvider,
  useForm,
  useFormState,
  useWatch,
  type FieldValues,
  type UseFormReturn,
} from "react-hook-form";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";
import type { z } from "zod";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { sleep } from "~/lib/retry";

import {
  FIELD_SUGGEST_DEBOUNCE_MS,
  type EntitySuggestionsOperations,
} from "./field-suggestion";
import { FieldSuggestionProvider } from "./field-suggestion-provider";
import { FormFieldResolution } from "./form-field-resolution";
import { useAutoFieldSuggestion } from "./use-auto-field-suggestion";

let harness: ReturnType<typeof createBrowserTestHarness>;
let restoreDispatch: () => void;
let calls: FieldSuggestionsInput[];

beforeEach(() => {
  // Query notifications settle on a timer after the fetch promise resolves.
  harness = createBrowserTestHarness();
  calls = [];
  restoreDispatch = overrideOperationDispatch(async (operation) => {
    throw new Error(`Unexpected operation: ${operation}`);
  });
});

afterEach(() => {
  restoreDispatch();
  harness.dispose();
});

function operationsReturning(
  respond: (input: FieldSuggestionsInput) => FieldSuggestionsOut,
): EntitySuggestionsOperations {
  return {
    suggestFields: ai.suggestFields.withTransport(async ({ input }) => {
      calls.push(input);
      return respond(input);
    }),
  };
}

/** Reads the DOM-rendered `isDirty` indicator a `Probe` mounts for `target`. */
function isDirtyText(target: string): string | null {
  return screen.getByTestId(`dirty-${target}`).textContent;
}

function Probe({
  form,
  target,
  disabled,
  autoField,
}: {
  form: UseFormReturn<FieldValues>;
  target: string;
  disabled?: boolean;
  autoField?: string;
}) {
  // Subscribed so this fiber re-renders on any write to `target` — mirrors
  // `AutoSuggestSlot` always being mounted inside the primitive's Controller,
  // which is what lets the hook observe its own silent auto-fill.
  useWatch({ control: form.control, name: target });
  // A dedicated, DOM-rendered `isDirty` subscription: reading
  // `form.formState` directly from the captured `form` instance (outside any
  // subscribed render) is not guaranteed fresh — RHF's `formState` is a lazy
  // proxy meant to be read through a hook. Asserting on rendered text instead
  // of the raw object sidesteps that staleness entirely.
  const formState = useFormState({ control: form.control, name: target });
  const isDirty = form.getFieldState(target, formState).isDirty;
  const { apply, seedItems } = useAutoFieldSuggestion({
    form,
    name: target,
    field: target,
    applyPolicy: target === autoField ? () => "auto" : undefined,
    disabled,
  });
  return (
    <div>
      {/* `register` (not just `useWatch`) so RHF tracks `dirtyFields` for
          this path the way a real `Controller`-backed primitive would. */}
      <input aria-label={target} {...form.register(target)} />
      <output data-testid={`dirty-${target}`}>{String(isDirty)}</output>
      <button type="button" onClick={apply}>
        Apply {target}
      </button>
      <output data-testid={`seed-items-${target}`}>
        {JSON.stringify(seedItems)}
      </output>
      <FormFieldResolution form={form} field={target} />
    </div>
  );
}

function Harness({
  autoField,
  entity,
  mode,
  fieldKeys,
  textFields,
  operations,
  record,
  scopeKey,
  onReady,
}: {
  autoField?: string;
  entity: "task" | "inventory" | "expense" | "vendor";
  mode: "create" | "edit";
  /** One `Probe` (and one `AutoSuggestSlot`-equivalent hook instance) per
   * key, matching how every suggest-enabled field in a real form mounts its
   * own slot. */
  fieldKeys: readonly string[];
  textFields: readonly string[];
  operations: EntitySuggestionsOperations;
  record?: unknown;
  scopeKey?: string;
  onReady: (form: UseFormReturn<FieldValues>) => void;
}) {
  const defaultValues: FieldValues = {};
  for (const key of fieldKeys) defaultValues[key] = "";
  for (const field of textFields) defaultValues[field] = "";
  const form = useForm<FieldValues>({ defaultValues });
  onReady(form);
  return (
    <FormProvider {...form}>
      <FieldSuggestionProvider
        entity={entity}
        mode={mode}
        fieldKeys={fieldKeys}
        operations={operations}
        record={record}
        scopeKey={scopeKey}
      >
        {textFields.map((field) => (
          <input key={field} aria-label={field} {...form.register(field)} />
        ))}
        {fieldKeys.map((key) => (
          <Probe autoField={autoField} key={key} form={form} target={key} />
        ))}
      </FieldSuggestionProvider>
    </FormProvider>
  );
}

const tradeSuggestion: FieldSuggestion = {
  suggestionId: "77777777-7777-4777-8777-777777777777",
  value: "cabinetry",
  label: "Cabinetry",
  detail: null,
  confidence: "high",
  probability: 0.95,
  reasoning: "",
  alternatives: [],
  operation: "set",
  removals: [],
};

describe("useAutoFieldSuggestion", () => {
  it("holds default-review create suggestions for explicit apply without dirtying or flipping mode", async () => {
    let form!: UseFormReturn<FieldValues>;
    const operations = operationsReturning(() => ({
      suggestions: {
        projectId: {
          ...tradeSuggestion,
          value: "PRJ-KITCHEN",
          label: "Kitchen",
          probability: 0.99,
        },
        trade: {
          ...tradeSuggestion,
          probability: 0.99,
        },
      },
    }));
    render(
      <Harness
        entity="task"
        mode="create"
        fieldKeys={["projectId", "trade"]}
        textFields={["name"]}
        operations={operations}
        onReady={(ready) => {
          form = ready;
        }}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "paint kitchen" },
    });
    await waitFor(() =>
      expect(screen.getByTestId("seed-items-projectId").textContent).toContain(
        '"id":"PRJ-KITCHEN"',
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId("seed-items-trade").textContent).toContain(
        '"id":"cabinetry"',
      ),
    );
    await sleep(50);

    expect(form.getValues("projectId")).toBe("");
    expect(form.getValues("projectMode")).toBeUndefined();
    expect(form.getValues("trade")).toBe("");
    expect(isDirtyText("projectId")).toBe("false");
    expect(isDirtyText("trade")).toBe("false");

    fireEvent.click(screen.getByRole("button", { name: "Apply projectId" }));
    await waitFor(() =>
      expect(form.getValues("projectId")).toBe("PRJ-KITCHEN"),
    );
    expect(form.getValues("projectMode")).toBe("explicit");
    expect(isDirtyText("projectId")).toBe("true");
  });

  it("keeps auto-filled Task intent out of decision basis and resets its mode on retraction", async () => {
    let form!: UseFormReturn<FieldValues>;
    const operations = operationsReturning((input) => ({
      suggestions: {
        projectId: input.basis.name?.includes("kitchen")
          ? {
              ...tradeSuggestion,
              value: "PRJ-KITCHEN",
              label: "Kitchen",
            }
          : null,
      },
    }));
    render(
      <Harness
        autoField="projectId"
        entity="task"
        mode="create"
        fieldKeys={["projectId"]}
        textFields={["name"]}
        operations={operations}
        onReady={(ready) => {
          form = ready;
        }}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "paint kitchen" },
    });
    await waitFor(() =>
      expect(form.getValues("projectId")).toBe("PRJ-KITCHEN"),
    );
    expect(form.getValues("projectMode")).toBe("explicit");
    await waitFor(() =>
      expect(calls.at(-1)?.basis).toMatchObject({
        projectId: null,
        projectMode: "inherit",
      }),
    );

    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "pay invoice" },
    });
    await waitFor(() => expect(form.getValues("projectId")).toBe(""));
    expect(form.getValues("projectMode")).toBe("inherit");
  });

  it("never offers to confirm the saved owner over a new draft owner", async () => {
    const field = "ownerLedgerPartyId";
    let form!: UseFormReturn<FieldValues>;
    render(
      <Harness
        entity="inventory"
        mode="edit"
        fieldKeys={[field]}
        textFields={[]}
        operations={operationsReturning(() => ({ suggestions: {} }))}
        record={{
          fields: {
            [field]: {
              current: {
                assignment: { kind: "inherit" },
                controls: {
                  kind: "editable",
                  canSetNone: true,
                  canConfirm: true,
                  reset: { kind: "unavailable" },
                },
              },
              result: {
                kind: "live",
                decision: {
                  outcome: { kind: "value", value: "PTY-OLD" },
                  provenance: { kind: "default", source: null },
                },
              },
            },
          },
        }}
        onReady={(ready) => {
          form = ready;
        }}
      />,
      { wrapper: harness.wrapper },
    );
    const input = screen.getByLabelText(field);
    fireEvent.click(screen.getByRole("button", { name: "Why this value" }));
    await screen.findByRole("button", { name: "Keep this value" });
    fireEvent.change(input, { target: { value: "PTY-NEW" } });
    await waitFor(() =>
      expect(form.getValues("ownershipMode")).toBe("explicit"),
    );
    expect(
      screen.queryByRole("button", { name: "Keep this value" }),
    ).toBeNull();
    expect(form.getValues(field)).toBe("PTY-NEW");
  });

  it("drops stale resolution intent after a manual field edit", async () => {
    let form!: UseFormReturn<FieldValues>;
    render(
      <Harness
        entity="task"
        mode="edit"
        fieldKeys={["projectId", "trade"]}
        textFields={["name"]}
        operations={operationsReturning(() => ({ suggestions: {} }))}
        record={{
          fields: {
            projectId: {
              current: {
                assignment: { kind: "inherit" },
                controls: {
                  kind: "editable",
                  canSetNone: true,
                  canConfirm: true,
                  reset: { kind: "unavailable" },
                },
              },
              result: {
                kind: "live",
                decision: {
                  outcome: { kind: "value", value: "PRJ-OLD" },
                  provenance: { kind: "default", source: null },
                },
              },
            },
          },
        }}
        onReady={(ready) => {
          form = ready;
        }}
      />,
      { wrapper: harness.wrapper },
    );

    act(() =>
      form.setValue("projectId", "PRJ-NEW", {
        shouldDirty: true,
        shouldTouch: true,
      }),
    );
    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "install a fixture" },
    });
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(calls.at(-1)?.basis.__resolutionContext ?? "").not.toContain(
      "projectId",
    );
    expect(calls.at(-1)?.basis.projectId).toBe("PRJ-NEW");
  });

  it("removes allocated expense share targets when line kind changes", async () => {
    render(
      <Harness
        entity="expense"
        mode="create"
        fieldKeys={["projectId", "trade"]}
        textFields={["name", "lineKind"]}
        operations={operationsReturning(() => ({ suggestions: {} }))}
        onReady={() => {}}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "pipe fittings" },
    });
    await waitFor(() =>
      expect(calls.flatMap((call) => call.targets)).toContain("trade"),
    );
    const before = calls.length;

    // A tax line follows its items for Project and trade alike.
    fireEvent.change(screen.getByLabelText("lineKind"), {
      target: { value: "tax" },
    });
    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "sales tax" },
    });
    await sleep(FIELD_SUGGEST_DEBOUNCE_MS * 3);
    const after = calls.slice(before).flatMap((call) => call.targets);
    expect(after).not.toContain("projectId");
    expect(after).not.toContain("trade");
  });

  it("sends live Expense discard context and refreshes after a future status change", async () => {
    let form!: UseFormReturn<FieldValues>;
    render(
      <Harness
        entity="expense"
        mode="create"
        fieldKeys={["trade"]}
        textFields={["name"]}
        operations={operationsReturning(() => ({ suggestions: {} }))}
        onReady={(ready) => {
          form = ready;
        }}
      />,
      { wrapper: harness.wrapper },
    );

    act(() => {
      form.setValue("name", "Discard damaged cable");
      form.setValue("productId", "PRD-4K7M");
      form.setValue("cost", 0);
      form.setValue("productQuantity", -0.5);
      form.setValue("future", false);
    });
    await waitFor(() =>
      expect(calls.at(-1)?.basis).toMatchObject({
        productId: "PRD-4K7M",
        cost: "0",
        productQuantity: "-0.5",
        future: "false",
      }),
    );

    act(() => form.setValue("future", true));
    await waitFor(() => expect(calls.at(-1)?.basis.future).toBe("true"));
  });

  it("keeps an explicit adjustment role renderable during a conflicting Product draft", async () => {
    let form!: UseFormReturn<FieldValues>;
    render(
      <Harness
        entity="expense"
        mode="create"
        fieldKeys={["projectId"]}
        textFields={["name", "lineKind", "productId"]}
        operations={operationsReturning(() => ({ suggestions: {} }))}
        onReady={(ready) => {
          form = ready;
        }}
      />,
      { wrapper: harness.wrapper },
    );

    act(() => {
      form.setValue("lineKind", "tax");
      form.setValue("productId", "PRD-4K7M");
    });

    expect(screen.getByLabelText("projectId")).toBeInTheDocument();
  });

  it("keeps a high-confidence Expense role proposal pending explicit review", async () => {
    let form!: UseFormReturn<FieldValues>;
    const operations = operationsReturning(() => ({
      suggestions: {
        lineKind: {
          ...tradeSuggestion,
          value: "tax",
          label: "Tax",
          probability: 0.98,
        },
      },
    }));
    render(
      <Harness
        entity="expense"
        mode="create"
        fieldKeys={["lineKind"]}
        textFields={["name"]}
        operations={operations}
        onReady={(ready) => {
          form = ready;
        }}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "sales tax" },
    });
    await waitFor(() =>
      expect(screen.getByTestId("seed-items-lineKind").textContent).toContain(
        '"id":"tax"',
      ),
    );

    expect(form.getValues("lineKind")).toBe("");
    expect(isDirtyText("lineKind")).toBe("false");
  });

  it("keeps reset null deliberate and makes the next picker change explicit", async () => {
    let form!: UseFormReturn<FieldValues>;
    render(
      <Harness
        entity="task"
        mode="create"
        fieldKeys={["projectId"]}
        textFields={["name"]}
        operations={operationsReturning(() => ({ suggestions: {} }))}
        onReady={(ready) => {
          form = ready;
        }}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.click(screen.getByRole("button", { name: "Why this value" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Let Cubby decide" }),
    );
    expect(form.getValues("projectMode")).toBe("inherit");
    expect(form.getValues("projectId")).toBeNull();

    fireEvent.change(screen.getByLabelText("projectId"), {
      target: { value: "PRJ-SELECTED" },
    });
    await waitFor(() => expect(form.getValues("projectMode")).toBe("explicit"));
  });

  it("splits untouched create targets from provided alternatives", async () => {
    let form!: UseFormReturn<FieldValues>;
    const operations = operationsReturning(() => ({ suggestions: {} }));
    render(
      <Harness
        entity="task"
        mode="create"
        fieldKeys={["projectId", "trade"]}
        textFields={["name"]}
        operations={operations}
        onReady={(f) => {
          form = f;
        }}
      />,
      { wrapper: harness.wrapper },
    );

    act(() => form.setValue("trade", "plumbing", { shouldDirty: true }));
    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "replace a valve" },
    });
    await waitFor(() => expect(calls).toHaveLength(2));

    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          basisMode: "suggested",
          targets: ["projectId"],
        }),
        expect.objectContaining({
          basisMode: "provided",
          targets: ["trade"],
        }),
      ]),
    );
  });

  it("routes explicit None to the provided lane", async () => {
    let form!: UseFormReturn<FieldValues>;
    const operations = operationsReturning(() => ({ suggestions: {} }));
    render(
      <Harness
        entity="task"
        mode="create"
        fieldKeys={["projectId"]}
        textFields={["name"]}
        operations={operations}
        onReady={(f) => {
          form = f;
        }}
      />,
      { wrapper: harness.wrapper },
    );

    act(() => form.setValue("projectMode", "explicit"));
    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "replace a valve" },
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({
      basisMode: "provided",
      targets: ["projectId"],
      basis: { projectId: null, projectMode: "explicit" },
    });
  });

  it("reroutes a populated inherited field to a provided alternative batch", async () => {
    const operations = operationsReturning((input) =>
      input.basisMode === "suggested"
        ? {
            suggestions: {},
            fields: {
              trade: {
                current: {
                  assignment: { kind: "inherit" },
                  controls: {
                    kind: "editable",
                    canSetNone: true,
                    canConfirm: true,
                    reset: { kind: "unavailable" },
                  },
                },
                result: {
                  kind: "live",
                  decision: {
                    outcome: { kind: "value", value: "plumbing" },
                    provenance: { kind: "default", source: null },
                  },
                },
              },
            },
            eligibleTargets: [],
          }
        : { suggestions: {} },
    );
    render(
      <Harness
        entity="task"
        mode="create"
        fieldKeys={["trade"]}
        textFields={["name"]}
        operations={operations}
        onReady={() => {}}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "replace a valve" },
    });
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(
      calls.map(({ basisMode, targets }) => ({ basisMode, targets })),
    ).toEqual([
      { basisMode: "suggested", targets: ["trade"] },
      { basisMode: "provided", targets: ["trade"] },
    ]);
    expect(calls[1]?.basis.__resolutionContext).toContain('"value":"plumbing"');
  });

  it("keeps a deliberate null edit out of the silent suggestion lane", async () => {
    let form!: UseFormReturn<FieldValues>;
    const operations = operationsReturning((input) => ({
      suggestions:
        input.basisMode === "suggested"
          ? { trade: tradeSuggestion }
          : { trade: null },
    }));
    render(
      <Harness
        autoField="trade"
        entity="task"
        mode="create"
        fieldKeys={["trade"]}
        textFields={["name"]}
        operations={operations}
        onReady={(f) => {
          form = f;
        }}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "build cabinets" },
    });
    await waitFor(() => expect(form.getValues("trade")).toBe("cabinetry"));
    act(() => form.setValue("trade", null, { shouldDirty: true }));
    await waitFor(() =>
      expect(calls.some((call) => call.basisMode === "provided")).toBe(true),
    );
    expect(calls.at(-1)).toMatchObject({
      basisMode: "provided",
      targets: ["trade"],
    });
  });

  it("never auto-fills a field returned with authoritative inheritance", async () => {
    let form!: UseFormReturn<FieldValues>;
    const operations = operationsReturning(() => ({
      suggestions: { trade: tradeSuggestion },
      fields: {
        trade: {
          current: {
            assignment: { kind: "inherit" },
            controls: {
              kind: "editable",
              canSetNone: true,
              canConfirm: true,
              reset: { kind: "unavailable" },
            },
          },
          result: {
            kind: "live",
            decision: {
              outcome: { kind: "value", value: "plumbing" },
              provenance: { kind: "default", source: null },
            },
          },
        },
      },
      eligibleTargets: [],
    }));
    render(
      <Harness
        autoField="trade"
        entity="task"
        mode="create"
        fieldKeys={["trade"]}
        textFields={["name"]}
        operations={operations}
        onReady={(f) => {
          form = f;
        }}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "replace a valve" },
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    await sleep(FIELD_SUGGEST_DEBOUNCE_MS);
    expect(form.getValues("trade")).toBe("");
  });

  it("auto-fills an authoritative unresolved inherited target", async () => {
    let form!: UseFormReturn<FieldValues>;
    const operations = operationsReturning(() => ({
      suggestions: { trade: tradeSuggestion },
      fields: {
        trade: {
          current: {
            assignment: { kind: "inherit" },
            controls: {
              kind: "editable",
              canSetNone: true,
              canConfirm: false,
              reset: { kind: "unavailable" },
            },
          },
          result: {
            kind: "live",
            decision: {
              outcome: { kind: "empty", reason: "unset" },
              provenance: null,
            },
          },
        },
      },
      eligibleTargets: ["trade"],
    }));
    render(
      <Harness
        autoField="trade"
        entity="task"
        mode="create"
        fieldKeys={["trade"]}
        textFields={["name"]}
        operations={operations}
        onReady={(f) => {
          form = f;
        }}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "build cabinets" },
    });
    await waitFor(() => expect(form.getValues("trade")).toBe("cabinetry"));
  });

  it.each([
    ["no suggestion", null],
    [
      "a different low-confidence suggestion",
      {
        ...tradeSuggestion,
        value: "plumbing",
        label: "Plumbing",
        probability: 0.55,
      },
    ],
  ] as const)(
    "retracts a stale auto-fill when the current basis yields %s",
    async (_case, nextGuess) => {
      let form!: UseFormReturn<FieldValues>;
      const operations = operationsReturning((input) => ({
        suggestions: {
          trade: input.basis.name?.includes("cabinets")
            ? tradeSuggestion
            : nextGuess,
        },
      }));
      render(
        <Harness
          autoField="trade"
          entity="task"
          mode="create"
          fieldKeys={["trade"]}
          textFields={["name"]}
          operations={operations}
          onReady={(f) => {
            form = f;
          }}
        />,
        { wrapper: harness.wrapper },
      );

      fireEvent.change(screen.getByLabelText("name"), {
        target: { value: "hang upper cabinets" },
      });
      await waitFor(() => expect(form.getValues("trade")).toBe("cabinetry"));

      fireEvent.change(screen.getByLabelText("name"), {
        target: { value: "pay the invoice" },
      });
      await waitFor(() => expect(calls).toHaveLength(2));
      await waitFor(() => expect(form.getValues("trade")).toBe(""));
      expect(isDirtyText("trade")).toBe("false");
    },
  );

  it("never overwrites a manual pick, even after the basis changes again", async () => {
    let form!: UseFormReturn<FieldValues>;
    const operations = operationsReturning(() => ({
      suggestions: { trade: tradeSuggestion },
    }));
    render(
      <Harness
        autoField="trade"
        entity="task"
        mode="create"
        fieldKeys={["trade"]}
        textFields={["name"]}
        operations={operations}
        onReady={(f) => {
          form = f;
        }}
      />,
      { wrapper: harness.wrapper },
    );

    act(() => {
      form.setValue("trade", "plumbing", { shouldDirty: true });
    });
    await waitFor(() => expect(isDirtyText("trade")).toBe("true"));

    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "hang upper cabinets, then redo the pipes" },
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    // Give the (never-taken) auto-fill effect a chance to run before asserting.
    await sleep(100);

    expect(form.getValues("trade")).toBe("plumbing");
    expect(isDirtyText("trade")).toBe("true");
  });

  it("protects a deliberate choice equal to the default from create autofill", async () => {
    const operations = operationsReturning(() => ({
      suggestions: { trade: tradeSuggestion },
    }));
    render(
      <Harness
        autoField="trade"
        entity="task"
        mode="create"
        fieldKeys={["trade"]}
        textFields={["name"]}
        operations={operations}
        onReady={() => {}}
      />,
      { wrapper: harness.wrapper },
    );
    fireEvent.blur(screen.getByLabelText("trade"));
    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "install cabinets" },
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    await sleep(100);
    expect(screen.getByLabelText("trade")).toHaveValue("");
    expect(calls[0]?.basisMode).toBe("provided");
  });

  it("preserves a newer category draft when explicit finance Apply finishes later", async () => {
    let form!: UseFormReturn<FieldValues>;
    const proposal: FieldSuggestion = {
      suggestionId: "88888888-8888-4888-8888-888888888888",
      value: "SPC-4K7M",
      label: "Fixture clothing",
      detail: null,
      confidence: "high",
      probability: 0.96,
      reasoning: "Saved linked shirt",
      alternatives: [],
      operation: "set",
      removals: [],
      financeReview: {
        entity: "expense",
        entityId: "EXP-4K7M",
        fingerprint: "a".repeat(64),
      },
    };
    const pending =
      Promise.withResolvers<z.output<typeof financeCategoryApplyOut>>();
    const transport = vi.fn(async () => await pending.promise);
    const operations = {
      ...operationsReturning(() => ({
        suggestions: { spendingCategoryId: proposal },
      })),
      applyFinanceCategorySuggestion:
        ai.applyFinanceCategorySuggestion.withTransport(transport),
    };
    render(
      <Harness
        entity="expense"
        mode="edit"
        record={{ id: "EXP-4K7M" }}
        fieldKeys={["spendingCategoryId"]}
        textFields={["name"]}
        operations={operations}
        onReady={(f) => {
          form = f;
        }}
      />,
      { wrapper: harness.wrapper },
    );
    await waitFor(() => expect(calls).toHaveLength(1));
    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "Unsaved sibling note" },
    });
    await waitFor(() =>
      expect(
        screen.getByTestId("seed-items-spendingCategoryId").textContent,
      ).toContain("Fixture clothing"),
    );
    await sleep(FIELD_SUGGEST_DEBOUNCE_MS + 20);
    fireEvent.click(
      screen.getByRole("button", { name: "Apply spendingCategoryId" }),
    );
    await waitFor(() => expect(transport).toHaveBeenCalledOnce());
    fireEvent.change(screen.getByLabelText("spendingCategoryId"), {
      target: { value: "SPC-8K7M" },
    });
    await act(async () =>
      pending.resolve(
        financeCategoryApplyOut.parse({
          entity: "expense",
          entityId: "EXP-4K7M",
          spendingCategoryId: "SPC-4K7M",
          sideEffects: {},
        }),
      ),
    );
    await waitFor(() =>
      expect(form.getValues("spendingCategoryId")).toBe("SPC-8K7M"),
    );
    expect(isDirtyText("spendingCategoryId")).toBe("true");
    expect(form.getValues("name")).toBe("Unsaved sibling note");
    act(() => form.resetField("spendingCategoryId"));
    expect(form.getValues("spendingCategoryId")).toBe("SPC-4K7M");
  });

  it.each(["record", "intent"])(
    "does not apply a late finance response after changing %s with the same empty category",
    async (change) => {
      let form!: UseFormReturn<FieldValues>;
      const proposal: FieldSuggestion = {
        suggestionId: "99999999-9999-4999-8999-999999999999",
        value: "SPC-4K7M",
        label: "Fixture clothing",
        detail: null,
        confidence: "high",
        probability: 0.96,
        reasoning: "Saved linked shirt",
        alternatives: [],
        operation: "set",
        removals: [],
        financeReview: {
          entity: "expense",
          entityId: "EXP-4K7M",
          fingerprint: "a".repeat(64),
        },
      };
      const pending =
        Promise.withResolvers<z.output<typeof financeCategoryApplyOut>>();
      const transport = vi.fn(async () => await pending.promise);
      const operations = {
        ...operationsReturning(() => ({
          suggestions: { spendingCategoryId: proposal },
        })),
        applyFinanceCategorySuggestion:
          ai.applyFinanceCategorySuggestion.withTransport(transport),
      };
      const props = {
        entity: "expense" as const,
        mode: "edit" as const,
        fieldKeys: ["spendingCategoryId"],
        textFields: ["name"],
        operations,
        onReady: (f: UseFormReturn<FieldValues>) => {
          form = f;
        },
      };
      const view = render(
        <Harness
          {...props}
          record={{ id: "EXP-4K7M" }}
          scopeKey="expense:full"
        />,
        {
          wrapper: harness.wrapper,
        },
      );
      await waitFor(() =>
        expect(
          screen.getByTestId("seed-items-spendingCategoryId").textContent,
        ).toContain("Fixture clothing"),
      );
      await sleep(FIELD_SUGGEST_DEBOUNCE_MS + 20);
      fireEvent.click(
        screen.getByRole("button", { name: "Apply spendingCategoryId" }),
      );
      await waitFor(() => expect(transport).toHaveBeenCalledOnce());
      view.rerender(
        <Harness
          {...props}
          record={{ id: change === "record" ? "EXP-8K7M" : "EXP-4K7M" }}
          scopeKey={
            change === "intent" ? "expense:other-intent" : "expense:full"
          }
        />,
      );
      await act(async () =>
        pending.resolve(
          financeCategoryApplyOut.parse({
            entity: "expense",
            entityId: "EXP-4K7M",
            spendingCategoryId: "SPC-4K7M",
            sideEffects: {},
          }),
        ),
      );
      expect(form.getValues("spendingCategoryId")).toBe("");
      expect(isDirtyText("spendingCategoryId")).toBe("false");
    },
  );

  it("suppresses finance-review targets when vendorId becomes dirty on a persisted edit", async () => {
    const operations = operationsReturning(() => ({
      suggestions: {
        spendingCategoryId: {
          suggestionId: "77777777-7777-4777-8777-777777777777",
          value: "SPC-4K7M",
          label: "Fixture groceries",
          detail: null,
          confidence: "high",
          probability: 0.94,
          reasoning: "Saved vendor",
          alternatives: [],
          operation: "set",
          removals: [],
          financeReview: {
            entity: "expense",
            entityId: "EXP-5K7M",
            fingerprint: "b".repeat(64),
          },
        },
      },
    }));
    render(
      <Harness
        entity="expense"
        mode="edit"
        record={{ id: "EXP-5K7M" }}
        fieldKeys={["spendingCategoryId"]}
        textFields={["name", "vendorId"]}
        operations={operations}
        onReady={() => {}}
      />,
      { wrapper: harness.wrapper },
    );

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.targets).toContain("spendingCategoryId");

    fireEvent.change(screen.getByLabelText("vendorId"), {
      target: { value: "VEN-9K9M" },
    });
    await sleep(FIELD_SUGGEST_DEBOUNCE_MS + 100);
    // Once vendorId is dirty, the finance-review target is omitted from queries.
    expect(calls).toHaveLength(1);
  });

  it("does not overwrite form fields when applyBatch finishes after switching records", async () => {
    let form!: UseFormReturn<FieldValues>;
    const fingerprint = "c".repeat(64);
    const pending =
      Promise.withResolvers<z.output<typeof financeCategoryApplyOut>>();
    const transport = vi.fn(async () => await pending.promise);
    const operations = {
      ...operationsReturning(() => ({
        suggestions: {
          spendingProfile: {
            suggestionId: "66666666-6666-4666-8666-666666666666",
            value: "single_category",
            label: "Single category",
            detail: null,
            confidence: "high",
            probability: 0.95,
            reasoning: "Saved purchases",
            alternatives: [],
            operation: "set",
            removals: [],
            financeReview: {
              entity: "vendor",
              entityId: "VEN-4K7M",
              field: "spendingProfile",
              fingerprint,
            },
          },
          defaultSpendingCategoryId: {
            suggestionId: "55555555-5555-4555-8555-555555555555",
            value: "SPC-4K7M",
            label: "Fixture groceries",
            detail: null,
            confidence: "high",
            probability: 0.92,
            reasoning: "Saved purchases",
            alternatives: [],
            operation: "set",
            removals: [],
            financeReview: {
              entity: "vendor",
              entityId: "VEN-4K7M",
              field: "defaultSpendingCategoryId",
              fingerprint,
            },
          },
        },
      })),
      applyFinanceCategorySuggestion:
        ai.applyFinanceCategorySuggestion.withTransport(transport),
    };
    const props = {
      entity: "vendor" as const,
      mode: "edit" as const,
      fieldKeys: ["spendingProfile", "defaultSpendingCategoryId"],
      textFields: ["name"],
      operations,
      onReady: (f: UseFormReturn<FieldValues>) => {
        form = f;
      },
    };
    const view = render(
      <Harness
        {...props}
        record={{ id: "VEN-4K7M" }}
        scopeKey="vendor:VEN-4K7M"
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "Synthetic grocer" },
    });
    const batchButton = await screen.findByRole("button", {
      name: "Apply 2 reviewed suggestions",
    });
    fireEvent.click(batchButton);
    await waitFor(() => expect(transport).toHaveBeenCalledOnce());

    // Switch to another record before the batch mutation finishes.
    view.rerender(
      <Harness
        {...props}
        record={{ id: "VEN-9K7M" }}
        scopeKey="vendor:VEN-9K7M"
      />,
    );
    await act(async () =>
      pending.resolve(
        financeCategoryApplyOut.parse({
          entity: "vendor",
          entityId: "VEN-4K7M",
          spendingProfile: "single_category",
          defaultSpendingCategoryId: "SPC-4K7M",
          sideEffects: {},
        }),
      ),
    );
    expect(form.getValues("spendingProfile")).toBe("");
    expect(form.getValues("defaultSpendingCategoryId")).toBe("");
  });

  it("never auto-writes in edit mode, but apply() writes and dirties", async () => {
    let form!: UseFormReturn<FieldValues>;
    const operations = operationsReturning(() => ({
      suggestions: { trade: tradeSuggestion },
    }));
    render(
      <Harness
        entity="task"
        mode="edit"
        fieldKeys={["trade"]}
        textFields={["name"]}
        operations={operations}
        onReady={(f) => {
          form = f;
        }}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "hang upper cabinets" },
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByTestId("seed-items-trade")).toHaveTextContent(
        "cabinetry",
      ),
    );

    expect(form.getValues("trade")).toBe("");
    expect(isDirtyText("trade")).toBe("false");

    fireEvent.click(screen.getByRole("button", { name: "Apply trade" }));

    await waitFor(() => expect(form.getValues("trade")).toBe("cabinetry"));
    expect(isDirtyText("trade")).toBe("true");
  });

  it.each([
    {
      description: "a plain text basis needs 2 characters",
      entity: "task" as const,
      target: "projectId",
      short: "a",
      long: "ab",
    },
    {
      description:
        "a product-reference target needs 3 (the lexical search floor)",
      entity: "expense" as const,
      target: "productId",
      short: "ab",
      long: "abc",
    },
  ])(
    "does not query below the basis threshold: $description",
    async ({ entity, target, short, long }) => {
      const operations = operationsReturning(() => ({ suggestions: {} }));
      render(
        <Harness
          entity={entity}
          mode="create"
          fieldKeys={[target]}
          textFields={["name"]}
          operations={operations}
          onReady={() => {}}
        />,
        { wrapper: harness.wrapper },
      );

      fireEvent.change(screen.getByLabelText("name"), {
        target: { value: short },
      });
      await sleep(FIELD_SUGGEST_DEBOUNCE_MS + 150);
      expect(calls).toHaveLength(0);

      fireEvent.change(screen.getByLabelText("name"), {
        target: { value: long },
      });
      await waitFor(() => expect(calls).toHaveLength(1));
    },
  );

  it("collapses several quick basis changes into exactly one request", async () => {
    const operations = operationsReturning(() => ({
      suggestions: { trade: tradeSuggestion },
    }));
    render(
      <Harness
        entity="task"
        mode="create"
        fieldKeys={["trade"]}
        textFields={["name"]}
        operations={operations}
        onReady={() => {}}
      />,
      { wrapper: harness.wrapper },
    );

    const input = screen.getByLabelText("name");
    // Fired back-to-back with no await between them — real elapsed time is a
    // handful of milliseconds, well under the debounce window, so they
    // collapse into the single request for the last value.
    for (const value of ["h", "ha", "han", "hang", "hang c"]) {
      fireEvent.change(input, { target: { value } });
    }

    await waitFor(() => expect(calls).toHaveLength(1));
    await sleep(150);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.basis.name).toBe("hang c");
  });

  it("sends null for a target it auto-filled itself on the next request", async () => {
    const operations = operationsReturning(() => ({
      suggestions: {
        projectId: {
          value: "PRJ-1",
          label: "Kitchen remodel",
          detail: null,
          confidence: "high",
          probability: 0.95,
          reasoning: "",
          alternatives: [],
          operation: "set",
          removals: [],
        },
        trade: null,
      },
    }));
    let form!: UseFormReturn<FieldValues>;
    render(
      <Harness
        autoField="projectId"
        entity="task"
        mode="create"
        fieldKeys={["projectId", "trade"]}
        textFields={["name"]}
        operations={operations}
        onReady={(f) => {
          form = f;
        }}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "cabinets please" },
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.basis.projectId).toBeNull();

    // `projectId` is now silently auto-filled to "PRJ-1" and still untouched.
    await waitFor(() => expect(form.getValues("projectId")).toBe("PRJ-1"));

    // A further basis change must still send `null` for it, not "PRJ-1" —
    // the client never re-keys on its own write.
    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "cabinets please indeed" },
    });
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]?.basis.projectId).toBeNull();
    expect(calls[1]?.basis.name).toBe("cabinets please indeed");
  });

  it("waits for the reference before querying a reference-only basis", async () => {
    const operations = operationsReturning(() => ({
      suggestions: {
        locationId: {
          value: "LOC-1",
          label: "Garage shelf",
          detail: null,
          confidence: "high",
          probability: 0.95,
          reasoning: "",
          alternatives: [],
          operation: "set",
          removals: [],
        },
      },
    }));
    render(
      <Harness
        entity="inventory"
        mode="create"
        fieldKeys={["locationId"]}
        textFields={["productId"]}
        operations={operations}
        onReady={() => {}}
      />,
      { wrapper: harness.wrapper },
    );

    await sleep(FIELD_SUGGEST_DEBOUNCE_MS + 150);
    expect(calls).toHaveLength(0);

    fireEvent.change(screen.getByLabelText("productId"), {
      target: { value: "PRD-1" },
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.basis.productId).toBe("PRD-1");
  });

  it("seeds the winner and every alternative into a pinned Cubby's guess group", async () => {
    const operations = operationsReturning(() => ({
      suggestions: {
        projectId: {
          value: "PRJ-KITCHEN",
          label: "Kitchen Remodel",
          detail: null,
          confidence: "high",
          probability: 0.92,
          reasoning: "",
          alternatives: [
            {
              value: "PRJ-DECK",
              label: "Deck Build",
              detail: null,
              probability: 0.05,
            },
            // Below the seed floor: a "0%" runner-up must not be pinned.
            {
              value: "PRJ-SHED",
              label: "Shed",
              detail: null,
              probability: 0.004,
            },
          ],
          operation: "set",
          removals: [],
        },
      },
    }));
    render(
      <Harness
        entity="task"
        mode="create"
        fieldKeys={["projectId"]}
        textFields={["name"]}
        operations={operations}
        onReady={() => {}}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.change(screen.getByLabelText("name"), {
      target: { value: "paint kitchen" },
    });

    await waitFor(() => {
      const seedItems: unknown = JSON.parse(
        screen.getByTestId("seed-items-projectId").textContent ?? "[]",
      );
      expect(seedItems).toEqual([
        expect.objectContaining({
          id: "PRJ-KITCHEN",
          name: "Kitchen Remodel",
          presentation: {
            group: { id: "guess", label: "Cubby's guess", order: -1 },
            trailing: [{ text: "92%" }],
          },
        }),
        expect.objectContaining({
          id: "PRJ-DECK",
          name: "Deck Build",
          presentation: {
            group: { id: "guess", label: "Cubby's guess", order: -1 },
            trailing: [{ text: "5%" }],
          },
        }),
      ]);
    });
  });

  it("stays silent when the caller explicitly passes disabled", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    function Unwrapped() {
      const form = useForm<FieldValues>({ defaultValues: { trade: "" } });
      return <Probe form={form} target="trade" disabled />;
    }
    render(<Unwrapped />, { wrapper: harness.wrapper });

    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
