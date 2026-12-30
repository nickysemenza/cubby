import { testShortcode } from "@cubby/schemas/testing";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { expect, it } from "vite-plus/test";

import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { VendorMergeReview } from "./vendor-problem-actions";

it("invalidates a previously chosen Same order when a refetched preview marks the fold blocked", async () => {
  const harness = createBrowserTestHarness();
  let previewCalls = 0;
  const mergeCalls: unknown[] = [];
  const restore = overrideOperationDispatch(async (operation, input) => {
    if (operation === "vendor.previewMerge") {
      previewCalls += 1;
      return {
        ok: true,
        data: {
          orderChoices: [
            {
              survivor: "PUR-AAA2",
              absorbed: "PUR-BBB2",
              orderId: "ORD-100",
              choice: null,
            },
          ],
          blockedFolds: previewCalls === 1 ? [] : ["PUR-BBB2"],
        },
      };
    }
    if (operation === "vendor.merge") {
      mergeCalls.push(input);
      return { ok: true, data: { merged: 1, purchasesMoved: 0 } };
    }
    if (operation === "entity.list") {
      return { ok: true, data: { items: [], total: 0 } };
    }
    throw new Error(`Unexpected operation: ${operation}`);
  });

  try {
    render(
      <VendorMergeReview
        input={{
          keepId: testShortcode("vendor", "keep-a"),
          mergeIds: [testShortcode("vendor", "merge-b")],
        }}
        close={() => {}}
      />,
      { wrapper: harness.wrapper },
    );

    const sameOption = await screen.findByRole("button", {
      name: "Same order",
    });
    const mergeButton = screen.getByRole("button", { name: "Merge Vendors" });
    expect(mergeButton).toBeDisabled();

    fireEvent.click(sameOption);
    expect(mergeButton).toBeEnabled();

    await act(async () => {
      await invalidateOperationTags(harness.queryClient, ripple.vendor);
    });

    await waitFor(() =>
      expect(
        screen.getByText("These Purchases cannot be folded safely."),
      ).toBeVisible(),
    );
    expect(mergeButton).toBeDisabled();
    expect(mergeCalls).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Separate orders" }));
    expect(mergeButton).toBeEnabled();
  } finally {
    restore();
    harness.dispose();
  }
});
