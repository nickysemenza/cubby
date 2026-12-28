import {
  QueryClient,
  QueryClientProvider,
  useMutation,
} from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { useInspectorDraft } from "~/entity/fields/explanation/inspector-draft";
import { spendingClassification } from "~/integrations/tanstack-query/generated/domains/spendingClassification.gen";

import { ChangeSpending } from "./change-spending";

function Draft({ save }: { save: () => Promise<never> }) {
  const apply = useMutation({
    mutationKey: spendingClassification.apply.mutationOptions().mutationKey,
    mutationFn: save,
  });
  useInspectorDraft(true);
  return (
    <>
      <button type="button" onClick={() => apply.mutate()}>
        Apply
      </button>
      {apply.isError ? <p>Could not save</p> : null}
    </>
  );
}

describe("ChangeSpending", () => {
  it("stays open while a change saves, then asks before dropping the draft", async () => {
    let fail: (error: Error) => void = () => undefined;
    const save = () =>
      new Promise<never>((_resolve, reject) => {
        fail = reject;
      });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ChangeSpending>
          <Draft save={save} />
        </ChangeSpending>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Change spending" }));
    fireEvent.click(await screen.findByRole("button", { name: "Apply" }));
    const close = screen.getByRole("button", { name: "Close" });
    await waitFor(() => expect(close).toBeDisabled());
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByText("Discard unsaved edits?")).toBeNull();
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fail(new Error("Synthetic failure"));
    expect(await screen.findByText("Could not save")).toBeInTheDocument();
    await waitFor(() => expect(close).toBeEnabled());
    fireEvent.click(close);
    expect(
      await screen.findByText("Discard unsaved edits?"),
    ).toBeInTheDocument();
  });
});
