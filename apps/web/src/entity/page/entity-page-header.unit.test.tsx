import { testShortcode } from "@cubby/schemas/testing";
import { render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";

import { RecordTitleBar } from "./entity-page-header";

let harness: ReturnType<typeof createEditorBrowserTestHarness> | undefined;

afterEach(() => {
  harness?.dispose();
  harness = undefined;
});

describe("RecordTitleBar", () => {
  it("passes heroNo to DetailBreadcrumb so parent links and ancestor crumbs do not claim aria-current=page", () => {
    harness = createEditorBrowserTestHarness();
    const locationId = testShortcode("location", "parent-shelf");
    const productId = testShortcode("product", "detail-item");

    render(
      <RecordTitleBar
        entity="product"
        heroNo={productId}
        title="Synthetic oat milk"
        rawData={{
          id: productId,
          breadcrumb: [
            { entity: "location", id: locationId, name: "Pantry shelf" },
          ],
        }}
      />,
      { wrapper: harness.wrapper },
    );

    const nav = screen.getByRole("navigation", { name: "Breadcrumb" });
    const links = within(nav).getAllByRole("link");
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link).not.toHaveAttribute("aria-current", "page");
    }
    expect(nav.querySelector('[aria-current="page"]')).toBeNull();
  });

  it("also suppresses aria-current=page on the hub/list link when a detail record has no ancestor crumbs", () => {
    harness = createEditorBrowserTestHarness();
    const productId = testShortcode("product", "detail-no-crumbs");

    render(
      <RecordTitleBar
        entity="product"
        heroNo={productId}
        title="Synthetic flour"
        rawData={{ id: productId }}
      />,
      { wrapper: harness.wrapper },
    );

    const nav = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(nav.querySelector('[aria-current="page"]')).toBeNull();
  });
});
