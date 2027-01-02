import { expenseFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/expense";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { createEditorBrowserTestHarness as createBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { entityMutation } from "~/integrations/tanstack-query/generated/domains/entityMutation.gen";
import { mock } from "~/lib/test/mock-schema";
import { entityBrowserMutationResultSchema } from "~/server/entity-kernel/contracts";

import { EntityEditDialogContent } from "./entity-edit-dialog-content";
import { createEntityMutationPort } from "./use-entity-commands";

const expenseOut = expenseFieldEnvelopeSchemas.output;

let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(() => {
  harness = createBrowserTestHarness();
});
afterEach(() => {
  harness.dispose();
});

function renderExpense(
  intent: "date" | "cost",
  date: string | null,
  cost: number | null = 0,
) {
  const record = mock(expenseOut, {
    overrides: { cost, date },
  });
  const transport = vi.fn(async () =>
    entityBrowserMutationResultSchema.parse({
      action: "update",
      entity: "expense",
      item: record,
      sideEffects: {},
    }),
  );
  const mutation = entityMutation.mutate.withTransport(transport);
  const mutationPort = createEntityMutationPort({
    execute: (command) => mutation.forEntity(command.entity).call(command),
  });
  render(
    <EntityEditDialogContent
      open
      onOpenChange={vi.fn()}
      mutationPort={mutationPort}
      request={{ entity: "expense", operation: "update", intent, record }}
    />,
    { wrapper: harness.wrapper },
  );
  return transport;
}

it("uses the existing cost when clearing a date in the date-only editor", async () => {
  const transport = renderExpense("date", "2026-01-02");
  fireEvent.click(await screen.findByRole("button", { name: "Date unknown" }));
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(transport).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ data: { date: null } }),
      }),
    ),
  );
});

it("lets an unknown cost keep an unknown date in the date-only editor", async () => {
  const transport = renderExpense("date", "2026-01-02", null);
  fireEvent.click(await screen.findByRole("button", { name: "Date unknown" }));
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(transport).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ data: { date: null } }),
      }),
    ),
  );
});

it("retains a cost draft and explains the missing date before submitting", async () => {
  const transport = renderExpense("cost", null);
  const cost = await screen.findByLabelText("Cost", { exact: true });
  fireEvent.change(cost, { target: { value: "12" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(
    await screen.findByText(
      /A date is required when the cost is known and not \$0/,
    ),
  ).toBeInTheDocument();
  expect(cost).toHaveValue("12");
  expect(transport).not.toHaveBeenCalled();
});
