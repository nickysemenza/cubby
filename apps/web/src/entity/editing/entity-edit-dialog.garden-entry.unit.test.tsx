import { gardenEntryFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/gardenEntry";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import type { EntityMutationTransport } from "~/entity/entity-mutation-command";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { entityMutation } from "~/integrations/tanstack-query/generated/domains/entityMutation.gen";
import { mock } from "~/lib/test/mock-schema";
import { entityBrowserMutationResultSchema } from "~/server/entity-kernel/contracts";

import { EntityEditDialogContent } from "./entity-edit-dialog-content";
import { createEntityMutationPort } from "./use-entity-commands";

const gardenEntryOut = gardenEntryFieldEnvelopeSchemas.output;

installFeatures();

// The dialog suspends while Vite transforms lazy controls on a cold worker.
const editorReady = { timeout: 5000 };

let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(() => {
  harness = createBrowserTestHarness();
});
afterEach(() => {
  harness.dispose();
});

function gardenEntryPort(action: "create" | "update" = "create") {
  const created = mock(gardenEntryOut, {
    seed: 3,
    overrides: {
      fields: {
        images: fieldValueFixture(gardenEntryOut.shape.fields.shape.images, []),
      },
    },
  });
  const transport = vi.fn(async () =>
    entityBrowserMutationResultSchema.parse({
      action,
      entity: "gardenEntry",
      item: created,
      sideEffects: {},
    }),
  );
  const mutation = entityMutation.mutate.withTransport(transport);
  const entityTransport: EntityMutationTransport = {
    execute: async (command) =>
      await mutation.forEntity(command.entity).call(command),
  };
  return { mutationPort: createEntityMutationPort(entityTransport), transport };
}

describe("EntityEditDialog generic create", () => {
  // Regression: the generic presentation minted a new `Fields` component on
  // every render, so the first value change (a date committing on blur)
  // remounted the whole form, dropped focus mid-click, and lost the field
  // typed next. Same controls must survive a value change.
  it("keeps its controls mounted across value changes and sends every filled field", async () => {
    const { mutationPort, transport } = gardenEntryPort();
    render(
      <EntityEditDialogContent
        open
        onOpenChange={() => undefined}
        mutationPort={mutationPort}
        request={{
          entity: "gardenEntry",
          operation: "create",
          intent: "full",
          seed: {
            plantingIds: [testShortcode("planting", "PLT-4K7M")],
            locationId: testShortcode("location", "LOC-4K7M"),
          },
        }}
      />,
      { wrapper: harness.wrapper },
    );
    expect(
      await screen.findByText("New Log entry", {}, editorReady),
    ).toBeInTheDocument();
    // The seeded planting shows as a chip that resolves to its record, never
    // its code.
    expect(
      screen.getByRole("button", { name: /^Remove / }),
    ).toBeInTheDocument();
    expect(screen.queryByText("PLT-4K7M")).not.toBeInTheDocument();
    const harvest = screen.getByLabelText("Harvest amount", { exact: true });
    const observed = screen.getByLabelText("Observed on", { exact: true });
    fireEvent.change(observed, { target: { value: "2026-08-20" } });
    fireEvent.blur(observed);
    await waitFor(() =>
      expect(screen.getByLabelText("Observed on", { exact: true })).toHaveValue(
        "Aug 20, 2026",
      ),
    );
    expect(screen.getByLabelText("Harvest amount", { exact: true })).toBe(
      harvest,
    );
    fireEvent.change(harvest, { target: { value: "A handful" } });
    fireEvent.change(screen.getByLabelText("Note", { exact: true }), {
      target: { value: "First harvest" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    expect(transport).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          data: expect.objectContaining({
            plantingIds: ["PLT-4K7M"],
            observedOn: "2026-08-20",
            harvestAmount: "A handful",
            notes: "First harvest",
          }),
        }),
      }),
    );
  });

  it("clears the planting set through the update API", async () => {
    const { mutationPort, transport } = gardenEntryPort("update");
    const currentPlantingId = testShortcode("planting", "PLT-4K7M");
    const record = mock(gardenEntryOut, {
      seed: 4,
      overrides: {
        fields: {
          images: fieldValueFixture(
            gardenEntryOut.shape.fields.shape.images,
            [],
          ),
        },
        plantingIds: [currentPlantingId],
        plantings: [{ id: currentPlantingId, name: "Current planting" }],
      },
    });
    render(
      <EntityEditDialogContent
        open
        onOpenChange={() => undefined}
        mutationPort={mutationPort}
        request={{
          entity: "gardenEntry",
          operation: "update",
          intent: "full",
          record,
        }}
      />,
      { wrapper: harness.wrapper },
    );

    const remove = await screen.findByRole(
      "button",
      { name: /^Remove / },
      editorReady,
    );
    expect(screen.queryByText(currentPlantingId)).not.toBeInTheDocument();
    fireEvent.click(remove);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /^Remove / }),
      ).not.toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
    expect(transport).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          data: expect.objectContaining({ plantingIds: [] }),
        }),
      }),
    );
  });
});
