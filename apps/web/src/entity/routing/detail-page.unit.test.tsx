import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { ensureDetailRecord } from "./detail-loader";
import { detailPage } from "./detail-page";

let harness: ReturnType<typeof createBrowserTestHarness> | undefined;

afterEach(() => {
  harness?.dispose();
  harness = undefined;
});

describe("detailPage", () => {
  it("finishes route loading when the inspector releases its in-flight detail read", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const gate = Promise.withResolvers<{ id: string }>();
    const started = Promise.withResolvers<void>();
    const options = {
      queryKey: ["synthetic-detail"],
      queryFn: ({ signal }: { signal: AbortSignal }) => {
        signal.throwIfAborted();
        started.resolve();
        return gate.promise;
      },
    };
    const inspector = new QueryObserver(client, options);
    const closeInspector = inspector.subscribe(() => undefined);
    await started.promise;
    const navigation = ensureDetailRecord(client, options);
    const completed = navigation.catch((error: unknown) => error);
    closeInspector();
    gate.resolve({ id: "PRD-AAAA" });
    try {
      expect(await completed).toBeUndefined();
    } finally {
      client.clear();
    }
  });
  it("sends another entity's shortcode to its own page before querying", async () => {
    const client = new QueryClient();
    const queryFn = async () => {
      throw new Error("the purchase query must not see a Shop Order code");
    };
    const options = { queryKey: ["synthetic-purchase"], queryFn };
    const outcome = await ensureDetailRecord(client, options, {
      entity: "purchase",
      shortcode: "SHO-XKPEC",
      href: "/purchases/SHO-XKPEC?tab=lines#top",
    }).catch((error: unknown) => error);
    expect(outcome).toMatchObject({
      options: { href: "/SHO-XKPEC?tab=lines#top", replace: true },
    });
    expect(
      await ensureDetailRecord(client, options, {
        entity: "purchase",
        shortcode: "PUR-TOOLONG7",
        href: "/purchases/PUR-TOOLONG7",
      }).catch((error: unknown) => error),
    ).toMatchObject({ isNotFound: true });
  });
  it("transitions a refetched missing record into route not-found", async () => {
    const Detail = detailPage({
      query: () => ({
        queryKey: ["record"] as const,
        queryFn: async () => null,
      }),
      render: () => <div>record</div>,
      title: () => "Record",
    });
    const browserHarness = createBrowserTestHarness({
      initialPath: "/products/PRD-TEST",
      route: {
        path: "/products/$shortcode",
        component: Detail,
        notFoundComponent: () => <div>Record not found</div>,
      },
    });
    harness = browserHarness;
    browserHarness.queryClient.setQueryData(["record"], null);
    await act(async () => {
      await browserHarness.loadRouter();
    });

    render(<div />, { wrapper: browserHarness.routerWrapper });

    expect(screen.getByText("Record not found")).toBeVisible();
  });
});
