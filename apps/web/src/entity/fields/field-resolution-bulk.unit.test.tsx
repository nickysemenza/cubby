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
    expectedExpenseIds?: string[];
    onFetch?: (
      preview: FieldExplanationOutput,
      queryOptions: { queryKey?: readonly unknown[] },
      makePreview: (matches: boolean) => FieldExplanationOutput,
    ) => Promise<FieldExplanationOutput>;
  } = {},
) {
  const {
    matches = true,
    conflict = false,
    approve = true,
    expectedExpenseIds = ids,
    onFetch,
  } = options;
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
    expenseIds: expectedExpenseIds,
    spendingCategoryId: null,
  };
  const impact = {
    request,
    fingerprint: "a".repeat(64),
    policyRevision: "synthetic",
    expenseCount: expectedExpenseIds.length,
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
          data: {
            applied: true,
            updatedRecords: expectedExpenseIds.length,
            impact,
          },
        };
      throw new Error(operation);
    },
  );
  const confirm = vi.fn(async () => approve);
  const restoreDispatch = overrideOperationDispatch(dispatch);
  const rows = ids.map((id) =>
    fromPartial<CubbyRow<typeof record>>({ original: { ...record, id } }),
  );
  const makePreview = (doesMatch: boolean) =>
    fromPartial<FieldExplanationOutput>({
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
                      value: doesMatch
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
  const preview = makePreview(matches);
  const fetch = vi
    .spyOn(harness.queryClient, "fetchQuery")
    .mockImplementation((queryOptions) =>
      onFetch
        ? onFetch(preview, queryOptions, makePreview)
        : Promise.resolve(preview),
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
  const matchingIds = ids.filter((_, index) => index % 2 === 0);
  const matchingSet = new Set(matchingIds);
  let inFlight = 0;
  let maxInFlight = 0;
  const pending: Array<() => void> = [];
  const { action, dispatch, fetch, fingerprint, request, rows } =
    createCategoryBulk(ids, {
      expectedExpenseIds: matchingIds,
      onFetch: (_preview, queryOptions, makePreview) => {
        const serialized = JSON.stringify(queryOptions.queryKey ?? []);
        const id = ids.find((candidate) => serialized.includes(candidate));
        if (!id) {
          throw new Error(`Missing requested expense id in ${serialized}`);
        }
        return new Promise((resolve) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          pending.push(() => {
            inFlight -= 1;
            resolve(makePreview(matchingSet.has(id)));
          });
        });
      },
    });
  const execution = action.onExecute(rows);
  // Drain each concurrent wave in reverse order so out-of-order completion cannot mask misordered results.
  while (pending.length > 0 || fetch.mock.calls.length < ids.length) {
    await Promise.resolve();
    const wave = pending.splice(0, pending.length).reverse();
    for (const finish of wave) finish();
  }
  expect(await execution).toEqual({ success: true });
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
