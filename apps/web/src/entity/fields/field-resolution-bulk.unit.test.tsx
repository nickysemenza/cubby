import type { ReadableFieldEnvelope } from "@cubby/schemas/field-envelope";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { testShortcode } from "@cubby/schemas/testing";
import { renderHook } from "@testing-library/react";
import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it, vi } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { CubbyRow } from "~/ui/data-ink/table/table-features";

import { useRedundantOverrideBulkActions } from "./field-resolution";

it.each(["different", "conflict", "cancel", "apply"])(
  "checks the entire category reset before writing (%s)",
  async (scenario) => {
    const matches = scenario !== "different";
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
    const record = {
      id: testShortcode("expense", "synthetic-bulk-expense"),
      fields: { spendingCategoryId: envelope },
    };
    const ids = [
      record.id,
      testShortcode("expense", "synthetic-second-expense"),
    ];
    const request = {
      action: "expenses",
      expenseIds: ids,
      spendingCategoryId: null,
    };
    const impact = {
      request,
      fingerprint: "a".repeat(64),
      policyRevision: "synthetic",
      expenseCount: 2,
      changedExpenseCount: scenario === "conflict" ? 1 : 0,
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
            data: { applied: true, updatedRecords: 2, impact },
          };
        throw new Error(operation);
      },
    );
    const confirm = vi.fn(async () => scenario === "apply");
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
      .mockResolvedValue(preview);
    try {
      const { result } = renderHook(
        () =>
          useRedundantOverrideBulkActions<typeof record>("expense", confirm),
        { wrapper: harness.wrapper },
      );
      const action = result.current.find(
        (item) => item.id === "use-inherited-categories",
      );
      if (!action) throw new Error("Missing inherited-values action");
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
          ? [
              [
                "spendingClassification.apply",
                { request, fingerprint: impact.fingerprint },
              ],
            ]
          : []),
      ]);
    } finally {
      fetch.mockRestore();
      restoreDispatch();
      harness.dispose();
    }
  },
);
