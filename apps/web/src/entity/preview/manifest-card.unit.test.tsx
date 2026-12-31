import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { PreviewIdentityHeader } from "./manifest-card";
import { PreviewQuery } from "./preview-query";

afterEach(cleanup);

describe("PreviewQuery", () => {
  it("preserves known identity across PreviewQuery loading, deleted, and failed states with Retry", () => {
    const refetch = vi.fn(async () => ({}));
    const identity = (
      <PreviewIdentityHeader
        icon={<span aria-hidden>P</span>}
        title="Olive oil"
        tag="Product"
      />
    );

    const { rerender } = render(
      <PreviewQuery
        label="Product"
        identity={identity}
        query={{
          data: undefined,
          isLoading: true,
          isError: false,
          refetch,
        }}
      >
        {() => null}
      </PreviewQuery>,
    );
    expect(screen.getByText("Olive oil")).toBeVisible();
    expect(screen.getByText("Loading record…")).toBeVisible();

    rerender(
      <PreviewQuery
        label="Product"
        identity={identity}
        query={{
          data: undefined,
          isLoading: false,
          isError: false,
          refetch,
        }}
      >
        {() => null}
      </PreviewQuery>,
    );
    expect(screen.getByText("Olive oil")).toBeVisible();
    expect(screen.getByText("Product (deleted)")).toBeVisible();

    rerender(
      <PreviewQuery
        label="Product"
        identity={identity}
        query={{
          data: undefined,
          isLoading: false,
          isError: true,
          error: new Error("Preview timed out"),
          refetch,
        }}
      >
        {() => null}
      </PreviewQuery>,
    );
    expect(screen.getByText("Olive oil")).toBeVisible();
    expect(screen.getByText("Couldn't load Product.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetch).toHaveBeenCalledOnce();
  });
});
