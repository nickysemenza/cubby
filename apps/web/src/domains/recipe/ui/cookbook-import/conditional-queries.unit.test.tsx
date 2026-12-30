import {
  cookbookRunReportSchema,
  type CookbookExtraction,
} from "@cubby/schemas/cookbook";
import { testShortcode } from "@cubby/schemas/testing";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";
import { startCountedProgress } from "~/ui/primitives/progress-eta";

import { BookGroupCard } from "./book-group-card";
import { CookbookImport } from "./index";
import { FailuresPanel } from "./run-report-panel";
import type { Book, BookHandlers } from "./types";

let harness: ReturnType<typeof createBrowserTestHarness>;

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  cleanup();
  harness.dispose();
});

const handlers: BookHandlers = {
  rename: vi.fn(),
  target: vi.fn(),
  toggleRecipe: vi.fn(),
  toggleAll: vi.fn(),
  toggleExpanded: vi.fn(),
  remove: vi.fn(),
  import: vi.fn(),
  retryPhoto: vi.fn(),
  bindOriginalEpub: vi.fn(),
  extract: vi.fn(),
  cancel: vi.fn(),
  retryExtraction: vi.fn(),
};

const emptyExtraction: CookbookExtraction = {
  contract: "cookbook/1",
  source: {
    label: "example.epub",
    sha256: "0".repeat(64),
    title: "Example cookbook",
    authors: [],
    identifiers: [],
    subjects: [],
  },
  chapters: [],
  edges: [],
};

describe("cookbook import conditional queries", () => {
  it("opens the EPUB importer without a source cookbook", () => {
    render(<CookbookImport />, { wrapper: harness.wrapper });
    expect(
      screen.getByText("Drop .epub, .pdf, or .cookbook files here"),
    ).toBeVisible();
    expect(harness.queryClient.isFetching()).toBe(0);
  });

  it("reopens an existing cookbook and tolerates clearing and restoring its name", async () => {
    const cookbookId = testShortcode("cookbook", "CKB-2345");
    const name = "Example cookbook";
    harness.queryClient.setDefaultOptions({
      queries: { retry: false, staleTime: Infinity },
    });
    harness.queryClient.setQueryData(
      recipe.getCookbookSource.queryKey({ cookbookId }),
      { id: cookbookId, name, cookbook: emptyExtraction, report: null },
    );
    harness.queryClient.setQueryData(
      recipe.getCookbookDiff.queryKey({ book: name }),
      [],
    );
    render(<CookbookImport loadCookbookId={cookbookId} />, {
      wrapper: harness.wrapper,
    });
    const input = await screen.findByRole("textbox", { name: "Book name" });
    expect(input).toHaveValue(name);
    const queries = harness.queryClient.getQueryCache().getAll();
    fireEvent.change(input, { target: { value: "" } });
    expect(input).toHaveValue("");
    expect(harness.queryClient.getQueryCache().getAll()).toEqual(queries);
    expect(harness.queryClient.isFetching()).toBe(0);
    fireEvent.change(input, { target: { value: name } });
    expect(input).toHaveValue(name);
    expect(harness.queryClient.isFetching()).toBe(0);
  });

  it.each(["", "   "])(
    "allows an empty book name (%j) while editing",
    (name) => {
      const book: Book = {
        source: "example.epub",
        name,
        extraction: emptyExtraction,
        selected: new Set(),
        results: new Map(),
        photos: new Map(),
        photoPreviewUrls: new Map(),
        extract: { status: "ready" },
        expanded: false,
      };
      render(
        <BookGroupCard book={book} handlers={handlers} importing={false} />,
        {
          wrapper: harness.wrapper,
        },
      );
      expect(screen.getByRole("textbox", { name: "Book name" })).toHaveValue(
        name,
      );
      expect(harness.queryClient.isFetching()).toBe(0);
    },
  );
});

it("loads a second stored source on the same mounted importer", async () => {
  const first = testShortcode("cookbook", "CKB-2345");
  const second = testShortcode("cookbook", "CKB-2346");
  harness.queryClient.setDefaultOptions({ queries: { staleTime: Infinity } });
  for (const [cookbookId, name] of [
    [first, "First source"],
    [second, "Second source"],
  ] as const) {
    harness.queryClient.setQueryData(
      recipe.getCookbookSource.queryKey({ cookbookId }),
      {
        id: cookbookId,
        name,
        cookbook: {
          ...emptyExtraction,
          source: { ...emptyExtraction.source, label: name },
        },
        report: null,
      },
    );
    harness.queryClient.setQueryData(
      recipe.getCookbookDiff.queryKey({ book: name }),
      [],
    );
  }
  const { rerender } = render(<CookbookImport loadCookbookId={first} />, {
    wrapper: harness.wrapper,
  });
  await screen.findByDisplayValue("First source");
  rerender(<CookbookImport loadCookbookId={second} />);
  expect(await screen.findByDisplayValue("Second source")).toBeVisible();
});

it("renders a warning for an incomplete report with no chunk or title details", () => {
  const report = cookbookRunReportSchema.parse({
    run_id: "synthetic",
    started_at: "2026-01-01T00:00:00Z",
    finished_at: "2026-01-01T00:00:01Z",
    book: { ...emptyExtraction.source, layout: "reflowable", spine_docs: 1 },
    crosscheck: { nav_titles: 0, matched: 0, missing: [], phantom: [] },
    wall_ms: 1000,
    incomplete: true,
    cancelled: false,
    total_cost_usd: 0,
    cost_complete: true,
  });
  render(<FailuresPanel report={report} canRetry={false} onRetry={vi.fn()} />);
  expect(screen.getByText("Extraction incomplete")).toBeVisible();
});

it("renders one segment per import outcome while keeping settled labels", () => {
  const progress = {
    ...startCountedProgress(5),
    done: 2,
    failed: 1,
    active: 1,
  };
  const book: Book = {
    source: "example.epub",
    name: "Example cookbook",
    selected: new Set(),
    results: new Map(),
    photos: new Map(),
    photoPreviewUrls: new Map(),
    extract: { status: "opened" },
    expanded: true,
    importProgress: progress,
    photoProgress: progress,
  };
  render(<BookGroupCard book={book} handlers={handlers} importing />, {
    wrapper: harness.wrapper,
  });
  for (const [label, unit] of [
    ["Importing 2 of 5", "recipes"],
    ["Adding photos 2 of 5", "photos"],
  ] as const) {
    expect(screen.getByText(new RegExp(label))).toBeVisible();
    const meter = screen.getByRole("progressbar", {
      name: new RegExp(`of 5 ${unit}`),
    });
    const segments = [...meter.children].map((segment) =>
      segment.className
        .split(" ")
        .find((className) => /^(bg-|ring-queued)/.test(className)),
    );
    expect({ label, segments }).toEqual({
      label,
      segments: [
        "bg-progress-done",
        "bg-destructive",
        "bg-running",
        "bg-transparent",
        "bg-transparent",
      ],
    });
  }
});

it("names and exposes the original cookbook picker for keyboard users", () => {
  const selected = "soup";
  const book: Book = {
    source: "example.cookbook",
    name: "Example cookbook",
    selected: new Set([selected]),
    results: new Map(),
    photos: new Map(),
    photoPreviewUrls: new Map(),
    extract: { status: "opened" },
    expanded: true,
    extraction: {
      ...emptyExtraction,
      chapters: [
        {
          id: "main",
          items: [
            {
              kind: "recipe",
              id: selected,
              title: "Soup",
              name: "Soup",
              meta: { description: [], equipment: [] },
              span: { start: 0, end: 1, doc_path: "soup.xhtml" },
              sections: [],
              notes: [],
              photos: [{ path: "soup.jpg", mime: "image/jpeg" }],
            },
          ],
        },
      ],
    },
    bundleManifest: {
      format: "cookbook-bundle",
      version: 1,
      extraction: "extraction.json",
      preview: "preview.html",
      run_id: "example",
      incomplete: false,
      source_sha256: "0".repeat(64),
      images: [],
    },
  };
  render(<BookGroupCard book={book} handlers={handlers} importing={false} />, {
    wrapper: harness.wrapper,
  });
  const input = screen.getByLabelText("Choose original .cookbook");
  expect(input).toHaveAccessibleName("Choose original .cookbook");
  expect(input).not.toHaveClass("hidden");
  input.focus();
  expect(input).toHaveFocus();
});
