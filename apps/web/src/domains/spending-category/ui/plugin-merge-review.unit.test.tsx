import { spendingClassificationReviewPreview } from "@cubby/schemas/spending-classification-review";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { useEntityActionsWithDefinitions } from "~/entity/actions/entity-action-runtime";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";

import { plugin } from "./plugin";

const keeper = testShortcode("spendingCategory", "keeper");
const alias = testShortcode("spendingCategory", "alias");

function Harness({ onResult }: { onResult: (success: boolean) => void }) {
  const { selectionActionItems, dialogs } = useEntityActionsWithDefinitions(
    "spendingCategory",
    plugin.entityActions ?? [],
  );
  const action = selectionActionItems.find(({ verb }) => verb === "merge");
  if (!action) throw new Error("Missing spending category merge action");
  return (
    <>
      <button
        type="button"
        onClick={() => {
          void action
            .run([
              { id: keeper, name: "Synthetic keeper" },
              { id: alias, name: "Synthetic alias" },
            ])
            .then(({ success }) => onResult(success));
        }}
      >
        Stage merge
      </button>
      {dialogs}
    </>
  );
}

it("settles the real review on cancel or committed apply, and preserves it on failure", async () => {
  const harness = createEditorBrowserTestHarness();
  let impact:
    | ReturnType<typeof spendingClassificationReviewPreview.parse>
    | undefined;
  let attempts = 0;
  const restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "entity.connections") {
      return {
        ok: true,
        data: {
          id: (input as { id: string }).id,
          kind: "spendingCategory",
          groups: [],
        },
      };
    }
    if (operation === "spendingClassification.preview") {
      impact = spendingClassificationReviewPreview.parse({
        request: (input as { request: unknown }).request,
        fingerprint: "a".repeat(64),
        policyRevision: "test",
        expenseCount: 1,
        changedExpenseCount: 1,
        unpricedExpenseCount: 0,
        beforeUncategorizedExpenseCount: 0,
        afterUncategorizedExpenseCount: 0,
        categoryDeltas: [],
      });
      return { ok: true, data: impact };
    }
    if (operation === "spendingClassification.apply" && impact) {
      attempts++;
      if (attempts === 1) throw new Error("Synthetic save failure");
      return { ok: true, data: { applied: true, updatedRecords: 1, impact } };
    }
    throw new Error(`Unexpected synthetic operation ${operation}`);
  });
  try {
    const onResult = vi.fn();
    render(<Harness onResult={onResult} />, { wrapper: harness.wrapper });
    const openReview = async () => {
      fireEvent.click(
        await screen.findByRole("button", { name: "Stage merge" }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Merge" }));
      fireEvent.click(
        await screen.findByRole(
          "button",
          {
            name: "Preview historical impact",
          },
          { timeout: 5000 },
        ),
      );
      return screen.findByRole("button", { name: "Save reviewed change" });
    };
    await openReview();
    expect(onResult).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(false));

    fireEvent.click(await openReview());
    await screen.findByText(/Synthetic save failure/);
    expect(onResult.mock.calls).toEqual([[false]]);
    fireEvent.click(
      screen.getByRole("button", { name: "Save reviewed change" }),
    );
    await waitFor(() => expect(onResult.mock.calls).toEqual([[false], [true]]));
    expect(attempts).toBe(2);
    expect(
      screen.getByRole("dialog", { name: "Review spending category merge" }),
    ).toBeTruthy();
  } finally {
    restore();
    harness.dispose();
  }
}, 20_000);
