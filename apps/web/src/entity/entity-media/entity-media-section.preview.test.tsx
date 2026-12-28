import type { DisplayImageSummary } from "@cubby/schemas/display-images";
import { testShortcode } from "@cubby/schemas/testing";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { BorrowedMediaGallery } from "./entity-media-section";

const SVG_DATA = (label: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160"><rect width="160" height="160" fill="#d9e4dd"/><text x="80" y="88" font-size="24" text-anchor="middle" fill="#161614">${label}</text></svg>`,
  )}`;

const CAT_ID = testShortcode("productCategory", "borrowed-preview-cat");
const OWNER_MULTI = testShortcode("product", "borrowed-preview-multi");

function buildImages(): DisplayImageSummary[] {
  return [
    {
      id: testShortcode("image", "borrowed-img-m1"),
      url: SVG_DATA("M1"),
      sourceClass: "subject-evidence",
      ownerRef: { entityKind: "product", entityId: OWNER_MULTI },
      ownerLabel: "Synthetic Dual Photo Grinder With Extra Long Product Title",
      observedAt: "2026-04-01",
      caption: "Front angle",
    },
    {
      id: testShortcode("image", "borrowed-img-m2"),
      url: SVG_DATA("M2"),
      sourceClass: "subject-evidence",
      ownerRef: { entityKind: "product", entityId: OWNER_MULTI },
      ownerLabel: "Synthetic Dual Photo Grinder With Extra Long Product Title",
      observedAt: "2026-04-02",
      caption: "Side angle",
    },
    ...Array.from({ length: 14 }, (_, i) => ({
      id: testShortcode("image", `borrowed-img-s-${i}`),
      url: SVG_DATA(`S${i + 1}`),
      sourceClass: "subject-evidence" as const,
      ownerRef: {
        entityKind: "product" as const,
        entityId: testShortcode("product", `borrowed-prd-s-${i}`),
      },
      ownerLabel: `Synthetic Single Photo Item ${i + 1} With Long Descriptive Label`,
      observedAt: `2026-03-${String(i + 10).padStart(2, "0")}`,
    })),
  ];
}

const fallbackImage: DisplayImageSummary = {
  id: testShortcode("image", "borrowed-img-fb"),
  url: SVG_DATA("FB"),
  sourceClass: "context",
  ownerRef: {
    entityKind: "location",
    entityId: testShortcode("location", "borrowed-loc-fb"),
  },
  ownerLabel: "Synthetic Pantry Shelf",
  observedAt: "2026-02-01",
};

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;
let restore: (() => void) | undefined;

afterEach(() => {
  cleanup();
  restore?.();
  harness?.dispose();
});

it("renders one flat grid for single-photo owners, groups 2+ owners, caps at 12 with Show all, and preserves full viewer order", async () => {
  await page.viewport(1280, 900);
  harness = createBrowserTestHarness();
  restore = overrideOperationDispatch(async (operation) => {
    if (operation === "entityMedia.displayImages")
      return { ok: true, data: {} };
    return { ok: true, data: {} };
  });
  const images = buildImages();

  const { container } = render(
    <div className="w-[820px] p-4">
      <BorrowedMediaGallery
        entity="productCategory"
        recordId={CAT_ID}
        images={images}
        fallbacks={[fallbackImage]}
        coverImageId={images[0]?.id ?? null}
        coverMode="auto"
      />
    </div>,
    { wrapper: harness.wrapper },
  );

  // 12 tiles visible initially: 2 in the one multi-photo owner group + 10 in one flat grid.
  expect(container.querySelectorAll("[data-borrowed-tile]")).toHaveLength(12);
  expect(
    container.querySelectorAll("[data-borrowed-owner-group]"),
  ).toHaveLength(1);
  expect(container.querySelectorAll("[data-borrowed-flat-grid]")).toHaveLength(
    1,
  );

  // Every caption stays on one line (<= 26px tall) and preserves owner links.
  const captions = Array.from(
    container.querySelectorAll<HTMLElement>("[data-borrowed-caption]"),
  );
  expect(captions).toHaveLength(12);
  for (const caption of captions) {
    expect(caption.getBoundingClientRect().height).toBeLessThanOrEqual(26);
  }
  const ownerLink = screen.getByRole("link", {
    name: images[2]!.ownerLabel!,
  });
  expect(ownerLink).toHaveAttribute(
    "href",
    `/products/${images[2]?.ownerRef?.entityId}`,
  );

  // Opening the 12th tile opens the viewer over the full 16-photo set at Photo 12 of 16.
  const twelfthButton = screen.getByRole("button", {
    name: `View ${images[11]?.ownerLabel}`,
  });
  await userEvent.click(twelfthButton);
  await waitFor(() => expect(screen.getByText(/Photo 12 of 16/)).toBeVisible());
  await userEvent.click(screen.getByRole("button", { name: "Next image" }));
  await waitFor(() => expect(screen.getByText(/Photo 13 of 16/)).toBeVisible());
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByText(/Photo 13 of 16/)).toBeNull());

  // Clicking Show all reveals all 16 tiles and keeps fallback sources accessible.
  await userEvent.click(screen.getByRole("button", { name: "Show all (16)" }));
  expect(container.querySelectorAll("[data-borrowed-tile]")).toHaveLength(16);
  await userEvent.click(
    screen.getByRole("button", { name: /Fallback cover context/i }),
  );
  expect(
    screen.getByRole("link", { name: "Synthetic Pantry Shelf" }),
  ).toBeVisible();
});

it("keeps Why this cover accessible when no cover exists", async () => {
  await page.viewport(800, 600);
  harness = createBrowserTestHarness();
  restore = overrideOperationDispatch(async (operation) => {
    if (operation === "fieldExplanation.imageChain") {
      return {
        ok: true,
        data: {
          coverMode: "none",
          levels: [],
        },
      };
    }
    return { ok: true, data: {} };
  });

  render(
    <div className="w-[600px] p-4">
      <BorrowedMediaGallery
        entity="productCategory"
        recordId={CAT_ID}
        images={[]}
        fallbacks={[]}
        coverImageId={null}
        coverMode="none"
      />
    </div>,
    { wrapper: harness.wrapper },
  );

  expect(screen.getByText("Cover is hidden for this record.")).toBeVisible();
  const trigger = screen.getByRole("button", { name: "Why this cover" });
  expect(trigger).toBeVisible();
  await userEvent.click(trigger);
  await waitFor(() => expect(screen.getByText("Reset to auto")).toBeVisible());
});
