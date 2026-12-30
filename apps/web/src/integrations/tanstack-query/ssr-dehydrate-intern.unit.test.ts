import { QueryClient } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { setupRouterSsrQueryIntegration } from "@tanstack/react-router-ssr-query";
import { attachRouterServerSsrUtils } from "@tanstack/react-router/ssr/server";
import { describe, expect, it } from "vite-plus/test";

import {
  installSsrQueryDeduplication,
  internDehydratedData,
} from "./ssr-dehydrate-intern";

describe("internDehydratedData", () => {
  it("shares references for structurally identical objects and arrays while keeping values equal", () => {
    const rows = Array.from({ length: 2 }, (_, index) => ({
      id: `PRJ-${String(index).padStart(4, "0")}`,
      name: `Synthetic Project ${index}`,
      displayCover: { image: null, count: 0, coverMode: "auto" },
      fields: {
        dataQuality: {
          current: {
            assignment: null,
            controls: { kind: "readonly", reason: "computed" },
          },
          result: { kind: "missing" },
        },
        taskProgress: {
          current: {
            assignment: null,
            controls: { kind: "readonly", reason: "computed" },
          },
          result: {
            kind: "live",
            decision: {
              outcome: { kind: "empty", reason: "unset" },
              provenance: { kind: "computed" },
            },
          },
        },
      },
      actions: [
        { id: "edit", enabled: true, reason: null },
        { id: "delete", enabled: true, reason: null },
      ],
    }));

    const interned = internDehydratedData(rows);

    expect(interned).toEqual(rows);
    expect(interned[0]?.displayCover).toBe(interned[1]?.displayCover);
    expect(interned[0]?.actions).toBe(interned[1]?.actions);
    expect(interned[0]?.fields.dataQuality).toBe(
      interned[1]?.fields.dataQuality,
    );
    expect(interned[0]?.fields.taskProgress).toBe(
      interned[1]?.fields.taskProgress,
    );
    expect(interned[0]?.fields.dataQuality.current.controls).toBe(
      interned[0]?.fields.taskProgress.current.controls,
    );
  });

  it("distinguishes undefined, null, -0, 0, NaN, Dates, null-prototype objects, and cycles", () => {
    const createdAt = new Date("2026-01-15T00:00:00.000Z");
    const nullProto = Object.assign(
      Object.create(null) as Record<string, number>,
      {
        a: 1,
      },
    );
    const plain = { a: 1 };
    const cyclic: Record<string, unknown> = { label: "loop" };
    const links = [cyclic];
    cyclic.self = cyclic;
    cyclic.links = links;

    const input = {
      undef: { v: undefined },
      nil: { v: null },
      posZero: { v: 0 },
      negZero: { v: -0 },
      nanA: { v: Number.NaN },
      nanB: { v: Number.NaN },
      createdAt,
      nullProto,
      plain,
      cyclic,
      links,
    };

    const output = internDehydratedData(input);

    expect(output.undef).not.toBe(output.nil);
    expect(output.posZero).not.toBe(output.negZero);
    expect(Object.is(output.negZero.v, -0)).toBe(true);
    expect(output.nanA).toBe(output.nanB);
    expect(output.createdAt).toBe(createdAt);
    expect(Object.getPrototypeOf(output.nullProto)).toBeNull();
    expect(output.nullProto).not.toBe(output.plain);
    expect(output.cyclic.label).toBe("loop");
    expect(output.cyclic.self).toBe(output.cyclic);
    expect(output.cyclic.links).toBe(output.links);
    expect(output.links[0]).toBe(output.cyclic);
    expect(output.cyclic).not.toBe(cyclic);
  });
});

describe("installSsrQueryDeduplication", () => {
  it("deduplicates initial and streamed query payloads without altering hydrated results", async () => {
    const server = new QueryClient();
    const browser = new QueryClient();
    const makeRouter = (isServer: boolean, queryClient: QueryClient) => {
      const router = createRouter({
        routeTree: createRootRoute(),
        history: createMemoryHistory(),
        origin: "https://synthetic.invalid",
        isServer,
      });
      setupRouterSsrQueryIntegration({ router, queryClient });
      installSsrQueryDeduplication(router);
      return router;
    };
    const serverRouter = makeRouter(true, server);
    const browserRouter = makeRouter(false, browser);
    attachRouterServerSsrUtils({ router: serverRouter, manifest: undefined });

    const makePage = (prefix: string) => ({
      items: [
        {
          id: `${prefix}-1`,
          controls: { kind: "readonly", reason: "computed" },
        },
        {
          id: `${prefix}-2`,
          controls: { kind: "readonly", reason: "computed" },
        },
      ],
    });

    try {
      server.setQueryData(["list", "initial"], makePage("INI"));
      const state = await serverRouter.options.dehydrate?.();
      if (!state) throw new Error("Missing dehydrated query state");

      const initialData = state.query.initial[0]?.state.data as ReturnType<
        typeof makePage
      >;
      expect(initialData.items[0]?.controls).toBe(
        initialData.items[1]?.controls,
      );

      await browserRouter.options.hydrate?.(state);
      expect(browser.getQueryData(["list", "initial"])).toEqual(
        makePage("INI"),
      );

      await server.fetchQuery({
        queryKey: ["list", "streamed"],
        queryFn: async () => makePage("STR"),
      });
      serverRouter.serverSsr?.setRenderFinished();

      await new Promise((resolve) => setTimeout(resolve, 20));
      const streamed = browser.getQueryData<ReturnType<typeof makePage>>([
        "list",
        "streamed",
      ]);
      expect(streamed).toEqual(makePage("STR"));
      expect(streamed?.items[0]?.controls).toBe(streamed?.items[1]?.controls);
    } finally {
      serverRouter.serverSsr?.cleanup();
      server.clear();
      browser.clear();
    }
  });
});
