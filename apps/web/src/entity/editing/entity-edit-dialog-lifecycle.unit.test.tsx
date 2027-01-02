import { financialTransactionFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/financialTransaction";
import { vendorFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/vendor";
import { testShortcode } from "@cubby/schemas/testing";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { installFeatures } from "~/domains/registry";
import { entityDetailFor } from "~/entity/entity-detail";
import { entityMutation } from "~/integrations/tanstack-query/generated/domains/entityMutation.gen";
import { mock } from "~/lib/test/mock-schema";
import { entityBrowserMutationResultSchema } from "~/server/entity-kernel/contracts";

import {
  dialogSessionRequest,
  financialTransactionEditRequest,
} from "./editor-requests";
import { EntityEditDialog } from "./entity-edit-dialog";
import {
  buildEntityEdit,
  initialEntityEditValues,
  isResolvedEntityEdit,
  resolveEntityEdit,
} from "./kernel";
import { createEntityMutationPort } from "./use-entity-commands";

const financialTransactionDetailOut =
  financialTransactionFieldEnvelopeSchemas.detail;
const vendorDetailOut = vendorFieldEnvelopeSchemas.detail;

installFeatures();

const first = mock(vendorDetailOut, {
  seed: 19,
  overrides: { id: "VEN-4K7M", name: "First supplier", notes: "First note" },
});
const second = {
  ...first,
  id: testShortcode("vendor", "VEN-9Q2X"),
  name: "Second supplier",
};
let harness: ReturnType<typeof createEditorBrowserTestHarness>;

beforeEach(() => {
  harness = createEditorBrowserTestHarness();
});
afterEach(() => harness.dispose());

it("opens the new record baseline when the editor target changes while open", async () => {
  for (const item of [first, second]) {
    harness.queryClient.setQueryData(
      entityDetailFor("vendor").queryOptions(item.id).queryKey,
      item,
    );
  }
  const onOpenChange = vi.fn();
  const editor = (record: typeof first) => (
    <EntityEditDialog
      open
      presentation="docked"
      onOpenChange={onOpenChange}
      request={{
        entity: "vendor",
        operation: "update",
        intent: "full",
        record,
      }}
    />
  );
  const view = await act(async () =>
    render(editor(first), { wrapper: harness.wrapper }),
  );
  fireEvent.change(
    await screen.findByRole("textbox", { name: "Name" }, { timeout: 15_000 }),
    {
      target: { value: "Unsaved first supplier" },
    },
  );
  await act(async () => view.rerender(editor(second)));
  await waitFor(() =>
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue(
      "Second supplier",
    ),
  );
  expect(onOpenChange).not.toHaveBeenCalled();
});

it("uses the current transaction amount and keeps an explicit seed override", async () => {
  const original = mock(financialTransactionDetailOut, {
    seed: 17,
    overrides: {
      id: "FTX-4K7M",
      amount: 40,
      kind: "purchase",
      status: "pending",
      notes: "Old note",
    },
  });
  const baseline = { ...original, amount: 65, notes: "Current note" };
  const request = dialogSessionRequest(
    {
      ...financialTransactionEditRequest(original),
      seed: { notes: "Explicit note" },
    },
    baseline,
  );
  const resolved = resolveEntityEdit(harness.queryClient, request);
  if (!isResolvedEntityEdit(resolved))
    throw new Error("Transaction edit unavailable");
  const values = initialEntityEditValues(resolved, request);
  expect(values).toMatchObject({ amount: 65, notes: "Explicit note" });
  const built = await buildEntityEdit(resolved, request, values);
  expect(built).toMatchObject({
    ok: true,
    changed: true,
    command: {
      id: original.id,
      data: { notes: "Explicit note" },
    },
  });
  expect(built).not.toHaveProperty("command.data.amount");
});

it("closes an accepted update even when its submission callback rejects", async () => {
  const execute = vi.fn(async (_command: unknown) =>
    entityBrowserMutationResultSchema.parse({
      action: "update",
      entity: "vendor",
      item: { id: first.id, name: "Updated supplier" },
      appliedFields: ["name"],
      sideEffects: {},
    }),
  );
  const mutation = entityMutation.mutate.withTransport(execute);
  const mutationPort = createEntityMutationPort({
    execute: (command) => mutation.forEntity(command.entity).call(command),
  });
  const followUp = Promise.withResolvers<void>();
  const onSubmitted = vi.fn(() => followUp.promise);
  const onSuccess = vi.fn();
  const onOpenChange = vi.fn();
  await act(async () =>
    render(
      <EntityEditDialog
        open
        presentation="docked"
        onOpenChange={onOpenChange}
        request={{
          entity: "vendor",
          operation: "update",
          intent: "full",
          record: first,
        }}
        mutationPort={mutationPort}
        onSubmitted={onSubmitted}
        onSuccess={onSuccess}
      />,
      { wrapper: harness.wrapper },
    ),
  );
  fireEvent.change(
    await screen.findByRole("textbox", { name: "Name" }, { timeout: 15_000 }),
    {
      target: { value: "Updated supplier" },
    },
  );
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(onSubmitted).toHaveBeenCalledTimes(1));
  await act(async () =>
    followUp.reject(new Error("Draft storage unavailable")),
  );
  expect(execute).toHaveBeenCalledTimes(1);
  expect(onSuccess).toHaveBeenCalledTimes(1);
  expect(onOpenChange).toHaveBeenCalledWith(false);
});
