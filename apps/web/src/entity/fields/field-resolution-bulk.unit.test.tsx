import type { ReadableFieldEnvelope } from "@cubby/schemas/field-envelope";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { testShortcode } from "@cubby/schemas/testing";
import { renderHook } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { CubbyRow } from "~/ui/data-ink/table/table-features";

import { useRedundantOverrideBulkActions } from "./field-resolution";

function createCategoryBulk(
  ids: string[],
  options: {
    matches?: boolean;
    conflict?: boolean;
    approve?: boolean;
    onFetch?: (
      preview: FieldExplanationOutput,
    ) => Promise<FieldExplanationOutput>;
  } = {},
) {
  const { matches = true, conflict = false, approve = true, onFetch } = options;
  const harness = createEditorBrowserTestHarness();
  const value = testShortcode("spendingCategory", "synthetic-bulk-project");
  const envelope: ReadableFieldEnvelope = {
    current: {
      assignment: { kind: "value", value, ownership: { kind: "record" } },
      controls: {
        kind: "editable",
        canSetNone: false,
        canConfirm: false,
        reset: { kind: "available", preview: { kind: "not_loaded" } },
      },
    },
    result: {
      kind: "live",
      decision: {
        outcome: { kind: "value", value },
        provenance: { kind: "own", ownership: { kind: "record" } },
      },
    },
  };
  const record = { id: ids[0]!, fields: { spendingCategoryId: envelope } };
  const request = {
    action: "expenses",
    expenseIds: ids,
    spendingCategoryId: null,
  };
  const impact = {
    request,
    fingerprint: "a".repeat(64),
    policyRevision: "synthetic",
    expenseCount: ids.length,
    changedExpenseCount: conflict ? 1 : 0,
    unpricedExpenseCount: 0,
    beforeUncategorizedExpenseCount: 0,
    afterUncategorizedExpenseCount: 0,
    categoryDeltas: [],
  };
  const dispatch = vi.fn<Parameters<typeof overrideOperationDispatch>[0]>(
    async (operation) => {
      if (operation === "spendingClassification.preview")
        return { ok: true, data: impact };
      if (operation === "spendingClassification.apply")
        return {
          ok: true,
          data: { applied: true, updatedRecords: ids.length, impact },
        };
      throw new Error(operation);
    },
  );
  const confirm = vi.fn(async () => approve);
  const restoreDispatch = overrideOperationDispatch(dispatch);
  const rows = ids.map((id) =>
    fromPartial<CubbyRow<typeof record>>({ original: { ...record, id } }),
  );
  const preview = fromPartial<FieldExplanationOutput>({
    envelope: {
      ...envelope,
      current: {
        ...envelope.current,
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
                decision: {
                  outcome: {
                    kind: "value",
                    value: matches
                      ? value
                      : testShortcode(
                          "spendingCategory",
                          "different-bulk-project",
                        ),
                  },
                  provenance: null,
                },
              },
            },
          },
        },
      },
    },
  });
  const fetch = vi
    .spyOn(harness.queryClient, "fetchQuery")
    .mockImplementation(() =>
      onFetch ? onFetch(preview) : Promise.resolve(preview),
    );
  const { result } = renderHook(
    () => useRedundantOverrideBulkActions<typeof record>("expense", confirm),
    { wrapper: harness.wrapper },
  );
  const action = result.current.find(
    (item) => item.id === "use-inherited-categories",
  );
  if (!action) throw new Error("Missing inherited-values action");
  onTestFinished(() => {
    fetch.mockRestore();
    restoreDispatch();
    harness.dispose();
  });
  return {
    action,
    confirm,
    dispatch,
    fetch,
    fingerprint: impact.fingerprint,
    request,
    rows,
  };
}

it.each(["different", "conflict", "cancel", "apply"])(
  "checks the entire category reset before writing (%s)",
  async (scenario) => {
    const matches = scenario !== "different";
    const { action, confirm, dispatch, fetch, fingerprint, request, rows } =
      createCategoryBulk(
        [
          testShortcode("expense", "synthetic-bulk-expense"),
          testShortcode("expense", "synthetic-second-expense"),
        ],
        {
          matches,
          conflict: scenario === "conflict",
          approve: scenario === "apply",
        },
      );
    expect(action.availability?.(rows)).toEqual({ status: "available" });
    expect(fetch).not.toHaveBeenCalled();
    expect(await action.onExecute(rows)).toEqual({
      success: scenario === "apply",
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenCalledTimes(
      scenario === "apply" || scenario === "cancel" ? 1 : 0,
    );
    expect(dispatch.mock.calls.map(([op, input]) => [op, input])).toEqual([
      ...(matches ? [["spendingClassification.preview", { request }]] : []),
      ...(scenario === "apply"
        ? [["spendingClassification.apply", { request, fingerprint }]]
        : []),
    ]);
  },
);

it("bounds concurrent explanation requests and keeps selection order", async () => {
  const ids = Array.from({ length: 8 }, (_, index) =>
    testShortcode("expense", `synthetic-bulk-expense-${index}`),
  );
  let inFlight = 0;
  let maxInFlight = 0;
  let call = 0;
  const { action, dispatch, fetch, fingerprint, request, rows } =
    createCategoryBulk(ids, {
      onFetch: (preview) =>
        new Promise((resolve) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          setTimeout(
            () => {
              inFlight -= 1;
              resolve(preview);
            },
            call++ % 2 === 0 ? 5 : 0,
          );
        }),
    });
  expect(await action.onExecute(rows)).toEqual({ success: true });
  expect(fetch).toHaveBeenCalledTimes(ids.length);
  expect(maxInFlight).toBeGreaterThan(1);
  expect(maxInFlight).toBeLessThan(ids.length);
  expect(dispatch.mock.calls.map(([op, input]) => [op, input])).toEqual([
    ["spendingClassification.preview", { request }],
    ["spendingClassification.apply", { request, fingerprint }],
  ]);
});

it("stops without writing when an explanation request fails", async () => {
  const ids = Array.from({ length: 6 }, (_, index) =>
    testShortcode("expense", `synthetic-fail-expense-${index}`),
  );
  let calls = 0;
  const { action, confirm, dispatch, rows } = createCategoryBulk(ids, {
    onFetch: async (preview) => {
      if (++calls === 2) throw new Error("explanation failed");
      return preview;
    },
  });
  await expect(action.onExecute(rows)).rejects.toThrow("explanation failed");
  expect(confirm).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});
