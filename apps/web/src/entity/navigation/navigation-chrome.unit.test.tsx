import { render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { BottomNav } from "./bottom-nav";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restoreDispatch: (() => void) | undefined;
afterEach(() => {
  restoreDispatch?.();
  harness?.dispose();
  harness = undefined;
});

function mount(node: React.ReactNode, initialPath: string) {
  restoreDispatch = overrideOperationDispatch(
    async () => new Promise<never>(() => {}),
  );
  harness = createBrowserTestHarness({ initialPath });
  return render(node, { wrapper: harness.wrapper });
}

const links = (container: HTMLElement) =>
  within(container)
    .getAllByRole("link")
    .map((link) => link.textContent);

describe("phone tab bar", () => {
  it("keeps workspace links off public pages, even signed in", () => {
    mount(<BottomNav authed workspace={false} />, "/docs");
    const bar = screen.getByRole("navigation", { name: "Main navigation" });
    expect(links(bar)).toEqual(["Today", "Docs"]);
  });

  it("offers Home and Sign in when signed out", () => {
    mount(<BottomNav authed={false} workspace={false} />, "/docs");
    const bar = screen.getByRole("navigation", { name: "Main navigation" });
    expect(links(bar)).toEqual(["Home", "Docs", "Sign in"]);
  });
});
