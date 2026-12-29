import type { ReadableFieldEnvelope } from "@cubby/schemas/field-envelope";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { testShortcode } from "@cubby/schemas/testing";
import { renderHook } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import * as editInput from "~/entity/editing/mutation-data";
import * as entityCommands from "~/entity/editing/use-entity-commands";
import type { CubbyRow } from "~/ui/data-ink/table/table-features";
import * as errorDetails from "~/ui/primitives/error-details";

import { useRedundantOverrideBulkActions } from "./field-resolution";

function setupReset() {
  const harness = createEditorBrowserTestHarness();
  const value = testShortcode("outing", "synthetic-outing");
  const outcome = { kind: "value", value } as const;
  const envelope: ReadableFieldEnvelope = {
    current: {
      assignment: { ...outcome, ownership: { kind: "record" } },
      controls: {
        kind: "editable",
        canSetNone: false,
        canConfirm: false,
        reset: {
          kind: "available",
          preview: {
            kind: "ready",
            result: {
              kind: "live",
              decision: { outcome, provenance: null },
            },
          },
        },
      },
    },
    result: {
      kind: "live",
      decision: { outcome, provenance: null },
    },
  };
  const records = Array.from({ length: 3 }, (_, index) => ({
    id: testShortcode("expense", `synthetic-reset-${index}`),
    fields: { outingId: envelope },
  }));
  const rows = records.map((original, index) =>
    fromPartial<CubbyRow<(typeof records)[number]>>({
      id: `selection-row-${index}`,
      original,
    }),
  );
  const fetch = vi
    .spyOn(harness.queryClient, "fetchQuery")
    .mockResolvedValue(fromPartial<FieldExplanationOutput>({ envelope }));
  const submit = vi.fn().mockResolvedValue(undefined);
  const commands = vi
    .spyOn(entityCommands, "useEntityCommands")
    .mockReturnValue(
      fromPartial<ReturnType<typeof entityCommands.useEntityCommands>>({
        submit,
      }),
    );
  const errorToast = vi
    .spyOn(errorDetails, "showErrorToast")
    .mockImplementation(() => {});
  const parse = vi.spyOn(editInput, "parseEntityEditUpdateInput");
  onTestFinished(() => {
    parse.mockRestore();
    errorToast.mockRestore();
    commands.mockRestore();
    fetch.mockRestore();
    harness.dispose();
  });
  const { result } = renderHook(
    () =>
      useRedundantOverrideBulkActions<(typeof records)[number]>(
        "expense",
        async () => true,
      ),
    { wrapper: harness.wrapper },
  );
  const action = result.current.find(
    (item) => item.id === "use-inherited-values",
  );
  if (!action) throw new Error("Expected an inherited-values action");
  return { action, errorToast, parse, records, rows, submit };
}

it("validates every reset patch before sending any writes", async () => {
  const { action, parse, rows, submit } = setupReset();
  parse.mockResolvedValueOnce({ outingId: null });
  parse.mockRejectedValueOnce(new Error("invalid patch"));
  parse.mockResolvedValueOnce({ outingId: null });
  await expect(action.onExecute(rows)).rejects.toThrow("invalid patch");
  expect(submit).not.toHaveBeenCalled();
});

it("keeps only unconfirmed rows selected for retry after a partial write", async () => {
  const { action, errorToast, records, rows, submit } = setupReset();
  const refusal = new Error("temporary failure");
  submit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(refusal);

  const result = await action.onExecute(rows);
  expect(result).toEqual({ success: false, succeededIds: ["selection-row-0"] });
  expect(submit.mock.calls.map(([command]) => command.id)).toEqual(
    records.slice(0, 2).map(({ id }) => id),
  );
  expect(errorToast).toHaveBeenCalledWith(
    refusal,
    expect.stringContaining("1 of 3"),
  );

  const retry = rows.filter(({ id }) => !result.succeededIds?.includes(id));
  await expect(action.onExecute(retry)).resolves.toEqual({ success: true });
  expect(submit.mock.calls.slice(2).map(([command]) => command.id)).toEqual(
    records.slice(1).map(({ id }) => id),
  );
});
