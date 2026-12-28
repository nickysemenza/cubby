import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { expect, it } from "vite-plus/test";

import { PageNotice, PageNoticeProvider } from "./page-notice";

function Section() {
  const [draft, setDraft] = useState("");
  return (
    <section aria-label="Work">
      <PageNotice>
        <input
          aria-label="Reply"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
      </PageNotice>
    </section>
  );
}

function Page({ hidden }: { hidden: boolean }) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  return (
    <PageNoticeProvider value={host}>
      <div ref={setHost} data-testid="host" />
      <div hidden={hidden}>
        <Section />
      </div>
    </PageNoticeProvider>
  );
}

it("draws a section's notice in the page's place and keeps its reply when the section is hidden", () => {
  const { rerender } = render(<Page hidden={false} />);
  const host = within(screen.getByTestId("host"));
  fireEvent.change(host.getByLabelText("Reply"), {
    target: { value: "Synthetic reply" },
  });
  expect(
    within(screen.getByRole("region", { name: "Work" })).queryByLabelText(
      "Reply",
    ),
  ).toBeNull();
  rerender(<Page hidden />);
  expect(host.getByLabelText("Reply")).toHaveValue("Synthetic reply");
});

it("draws in place outside a record page", () => {
  render(<Section />);
  expect(
    within(screen.getByRole("region", { name: "Work" })).getByLabelText(
      "Reply",
    ),
  ).toBeVisible();
});
