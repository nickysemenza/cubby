import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { outing } from "~/integrations/tanstack-query/generated/domains/outing.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { OutingLineup } from "./outing-lineup";

const OUTING_ID = testShortcode("outing", "OUT-2AAA");
const SET_A_ID = "00000000-0000-4000-8000-0000000000a1";

function makeOutingRecord(): DetailRecordOf<"outing"> {
  return {
    id: OUTING_ID,
    name: "Synthetic Festival",
    startDate: "2026-08-10",
    sets: [
      {
        id: SET_A_ID,
        date: "2026-08-10",
        sortOrder: 0,
        setType: "live",
        stage: "Main Stage",
        placeOverrideId: null,
        placeOverrideName: null,
        placeholderLabel: "Synthetic Opener",
        publicSlug: null,
        artists: [],
        attendances: [],
      },
    ],
    attendances: [],
  } as unknown as DetailRecordOf<"outing">;
}

describe("OutingLineup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preserves a newly opened draft and reports the submitted set toast when an earlier save resolves", async ({
    onTestFinished,
  }) => {
    const harness = createBrowserTestHarness();
    const toastSuccess = vi
      .spyOn(toast, "success")
      .mockImplementation(() => "");
    let resolveSave!: (value: unknown) => void;
    const baseOptions = outing.upsertSet.mutationOptions();
    vi.spyOn(outing.upsertSet, "mutationOptions").mockReturnValue({
      ...baseOptions,
      mutationFn: async () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }) as never,
    });
    onTestFinished(() => {
      harness.dispose();
    });

    render(
      <OutingLineup
        outingRecord={makeOutingRecord()}
        memberOptions={[]}
        defaultMemberId={null}
      />,
      { wrapper: harness.wrapper },
    );

    // Open Edit for set A and submit save.
    fireEvent.click(await screen.findByRole("button", { name: "Edit set" }));
    expect(await screen.findByDisplayValue("Synthetic Opener")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Save set" }));
    await waitFor(() => expect(resolveSave).toBeTypeOf("function"));

    // While set A save is in flight, open Add set (new draft) and type into it.
    fireEvent.click(screen.getByRole("button", { name: "Add set" }));
    const placeholderInput = screen.getByPlaceholderText("e.g. Secret guest");
    fireEvent.change(placeholderInput, {
      target: { value: "Synthetic Late Guest" },
    });

    // Resolve set A's save.
    resolveSave({ setId: SET_A_ID, outing: makeOutingRecord() });

    await waitFor(() => {
      expect(toastSuccess).toHaveBeenCalledWith("Set updated");
    });
    // The new draft opened while set A was saving must remain intact.
    expect(screen.getByDisplayValue("Synthetic Late Guest")).toBeVisible();
  });

  it("requires confirmation before deleting a set", async ({
    onTestFinished,
  }) => {
    const harness = createBrowserTestHarness();
    const deleteFn = vi.fn().mockResolvedValue({ outing: makeOutingRecord() });
    const baseOptions = outing.deleteSet.mutationOptions();
    vi.spyOn(outing.deleteSet, "mutationOptions").mockReturnValue({
      ...baseOptions,
      mutationFn: deleteFn as never,
    });
    onTestFinished(() => {
      harness.dispose();
    });

    render(
      <OutingLineup
        outingRecord={makeOutingRecord()}
        memberOptions={[]}
        defaultMemberId={null}
      />,
      { wrapper: harness.wrapper },
    );

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Remove Synthetic Opener set",
      }),
    );
    expect(deleteFn).not.toHaveBeenCalled();
    expect(
      await screen.findByRole("heading", { name: "Remove Synthetic Opener?" }),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Remove set" }));
    await waitFor(() => {
      expect(deleteFn).toHaveBeenCalledTimes(1);
    });
  });
});
