import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { AppFooter, SidebarBuildPopover } from "./app-footer";

const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
const originalClipboard = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard",
);

beforeEach(() => {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
});

afterEach(() => {
  if (originalClipboard) {
    Object.defineProperty(navigator, "clipboard", originalClipboard);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
});

const fullCommit = "0123456789abcdef0123456789abcdef01234567";
const metadata = {
  branch: "example",
  commit: fullCommit.slice(0, 7),
  date: "2025-12-21T12:00:00Z",
  sentryRelease: "cubby@0123456",
};

it("opens the sidebar build details and copies the full commit", async () => {
  const anchor = createRef<HTMLDivElement>();
  render(
    <div ref={anchor}>
      <SidebarBuildPopover
        anchor={anchor}
        metadata={{ ...metadata, fullCommit }}
        expanded
      />
    </div>,
  );

  const trigger = screen.getByTestId("build-metadata");
  trigger.focus();
  fireEvent.click(trigger);

  const details = within(
    await screen.findByRole("dialog", { name: "Cubby build" }),
  );
  expect(details.getByText("example")).toBeVisible();
  expect(details.getByText("Dec 21")).toBeVisible();
  expect(details.getByRole("link", { name: "0123456" })).toHaveAttribute(
    "href",
    `https://github.com/nickysemenza/cubby/commit/${fullCommit}`,
  );
  expect(details.getByRole("link", { name: /repository/ })).toHaveAttribute(
    "href",
    "https://github.com/nickysemenza/cubby",
  );

  fireEvent.click(
    details.getByRole("button", { name: "Copy full commit SHA" }),
  );
  expect(writeText).toHaveBeenCalledWith(fullCommit);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => expect(trigger).toHaveFocus());
});

it("labels an abbreviated commit accurately when the rail has no full SHA", async () => {
  const anchor = createRef<HTMLDivElement>();
  render(
    <div ref={anchor}>
      <SidebarBuildPopover
        anchor={anchor}
        metadata={metadata}
        expanded={false}
      />
    </div>,
  );

  const trigger = screen.getByRole("button", {
    name: "Build details for example@0123456",
  });
  expect(trigger).toHaveTextContent(/^$/);
  fireEvent.click(trigger);
  fireEvent.click(
    await screen.findByRole("button", { name: "Copy short commit SHA" }),
  );
  expect(writeText).toHaveBeenCalledWith(metadata.commit);
});

it("keeps a direct build link in the anonymous footer", () => {
  render(<AppFooter metadata={metadata} />);
  const footer = within(screen.getByRole("contentinfo"));
  expect(footer.getByTestId("build-metadata")).toHaveTextContent(
    "example@0123456",
  );
  expect(footer.getByRole("link", { name: "0123456" })).toHaveAttribute(
    "href",
    "https://github.com/nickysemenza/cubby/commit/0123456",
  );
});
