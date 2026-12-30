import { act, render, screen, waitFor } from "@testing-library/react";
import * as React from "react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { CommandMenuHost } from "~/domains/shell/ui/root-shell";

import { createCommandMenuLoader } from "./command-menu-loader";

type CommandMenuModule = typeof import("./command-menu");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("command menu loader retry recovery", () => {
  it("evicts a rejected preload so a subsequent load retries and caches on success", async () => {
    const fakeComponent = (() =>
      null) as unknown as CommandMenuModule["GlobalCommandMenu"];
    const importer = vi
      .fn<() => Promise<CommandMenuModule>>()
      .mockRejectedValueOnce(new Error("offline chunk failure"))
      .mockResolvedValue({ GlobalCommandMenu: fakeComponent });

    const loader = createCommandMenuLoader(importer);

    loader.preload();
    await Promise.resolve();
    await Promise.resolve();
    expect(importer).toHaveBeenCalledTimes(1);

    const loaded = await loader.load();
    expect(loaded.default).toBe(fakeComponent);
    expect(importer).toHaveBeenCalledTimes(2);

    // Subsequent loads reuse the resolved module cache.
    const cached = await loader.load();
    expect(cached.default).toBe(fakeComponent);
    expect(importer).toHaveBeenCalledTimes(2);
  });

  it("recovers after a mounted lazy load failure and opens on the next attempt", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const toastError = vi.spyOn(toast, "error").mockImplementation(() => "");
    const fakeMenu = ({ open }: { open: boolean }) =>
      open ? <dialog open>Synthetic Command Menu</dialog> : null;

    const importer = vi
      .fn<() => Promise<CommandMenuModule>>()
      .mockRejectedValueOnce(new Error("transient chunk failure"))
      .mockResolvedValue({
        GlobalCommandMenu:
          fakeMenu as unknown as CommandMenuModule["GlobalCommandMenu"],
      });

    const loader = createCommandMenuLoader(importer);
    const ref = React.createRef<{ open: () => void }>();

    render(<CommandMenuHost ref={ref} load={loader.load} />);

    act(() => {
      ref.current?.open();
    });

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(importer).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();

    act(() => {
      ref.current?.open();
    });

    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "Synthetic Command Menu",
    );
    expect(importer).toHaveBeenCalledTimes(2);
    consoleError.mockRestore();
  });
});
