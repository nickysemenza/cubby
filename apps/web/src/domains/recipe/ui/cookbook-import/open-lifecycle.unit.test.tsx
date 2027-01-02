import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import type { CookbookExtractionWorker } from "./cookbook-worker";
import { CookbookImport, type CreateExtractionWorker } from "./index";

// The extraction worker loads lazily; a book removed (or a page left) before
// it arrives must neither open nor leak a live Dedicated Web Worker.
const openEpub = vi.fn();
const openPdf = vi.fn();
const close = vi.fn();
const stubWorker = {
  openEpub,
  openPdf,
  extract: vi.fn(),
  readImage: vi.fn(),
  cancel: vi.fn(),
  close,
} as unknown as CookbookExtractionWorker;

let release = () => {};
const createExtractionWorker: CreateExtractionWorker = () =>
  new Promise<CookbookExtractionWorker>((resolve) => {
    release = () => resolve(stubWorker);
  });

let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(() => {
  harness = createBrowserTestHarness();
  openEpub.mockReset();
  openPdf.mockReset();
  close.mockReset();
});
afterEach(() => {
  cleanup();
  harness.dispose();
});

function dropCookbook(container: HTMLElement, filename: string) {
  const input = container.querySelector<HTMLInputElement>(
    'input[accept*=".epub"]',
  );
  if (!input) throw new Error("Cookbook file input is missing");
  fireEvent.change(input, {
    target: {
      files: [new File([new Uint8Array([1])], filename)],
    },
  });
}

describe("cookbook worker open lifecycle", () => {
  it("does not open a book removed while its worker loads", async () => {
    const { container } = render(
      <CookbookImport createExtractionWorker={createExtractionWorker} />,
      {
        wrapper: harness.wrapper,
      },
    );
    dropCookbook(container, "example.epub");
    fireEvent.click(
      await screen.findByRole("button", { name: "Remove example" }),
    );
    await act(async () => {
      release();
      await Promise.resolve();
    });
    expect(openEpub).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not open a book after the page unmounts", async () => {
    const { container, unmount } = render(
      <CookbookImport createExtractionWorker={createExtractionWorker} />,
      {
        wrapper: harness.wrapper,
      },
    );
    dropCookbook(container, "example.epub");
    await screen.findByRole("button", { name: "Remove example" });
    unmount();
    await act(async () => {
      release();
      await Promise.resolve();
    });
    expect(openEpub).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes a worker whose archive open fails", async () => {
    openEpub.mockRejectedValue(new Error("Broken synthetic EPUB"));
    const { container } = render(
      <CookbookImport createExtractionWorker={createExtractionWorker} />,
      { wrapper: harness.wrapper },
    );
    dropCookbook(container, "broken.epub");
    await screen.findByRole("button", { name: "Remove broken" });
    await act(async () => release());
    expect(await screen.findByText("Broken synthetic EPUB")).toBeVisible();
    expect(close).toHaveBeenCalledExactlyOnceWith();
  });

  it("routes dropped .pdf cookbooks to worker.openPdf", async () => {
    openPdf.mockResolvedValue({
      outline: {
        source: {
          label: "example.pdf",
          sha256: "a".repeat(64),
          title: "Synthetic PDF Cookbook",
          authors: [],
          identifiers: [],
          subjects: [],
          spine_docs: 1,
          lines: 10,
          layout: "reflowable",
        },
        cover: undefined,
        chapters: ["Mains"],
        nav_recipe_titles: 1,
        chunks: 1,
        lines: 10,
      },
      sha256: "a".repeat(64),
    });
    const { container } = render(
      <CookbookImport createExtractionWorker={createExtractionWorker} />,
      {
        wrapper: harness.wrapper,
      },
    );
    dropCookbook(container, "example.pdf");
    await screen.findByRole("button", { name: "Remove example" });
    await act(async () => {
      release();
      await Promise.resolve();
    });
    expect(openPdf).toHaveBeenCalledTimes(1);
    expect(openEpub).not.toHaveBeenCalled();
  });

  it("revokes cover object URL on unmount when a book finishes opening", async () => {
    const createObjectURL = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:synthetic-cover");
    const revokeObjectURL = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    try {
      openPdf.mockResolvedValue({
        outline: {
          source: {
            label: "cover.pdf",
            sha256: "b".repeat(64),
            title: "Synthetic Cover Cookbook",
            authors: [],
            identifiers: [],
            subjects: [],
            spine_docs: 1,
            lines: 10,
            layout: "reflowable",
          },
          chapters: ["Mains"],
          nav_recipe_titles: 1,
          chunks: 1,
          lines: 10,
        },
        cover: {
          mime: "image/jpeg",
          bytes: new Uint8Array([1, 2, 3]),
        },
        sha256: "b".repeat(64),
      });
      const { container, unmount } = render(
        <CookbookImport createExtractionWorker={createExtractionWorker} />,
        { wrapper: harness.wrapper },
      );
      dropCookbook(container, "cover.pdf");
      await screen.findByRole("button", { name: "Remove cover" });
      await act(async () => {
        release();
        await Promise.resolve();
      });
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      unmount();
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:synthetic-cover");
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      createObjectURL.mockRestore();
      revokeObjectURL.mockRestore();
    }
  });
});
