import { readFileSync } from "node:fs";

import { describe, expect, it } from "vite-plus/test";

import {
  httpRouteTemplate,
  SERVER_FUNCTION_TRACE_ROUTE,
  UNMATCHED_TRACE_ROUTE,
} from "./http-route-template";

function routeExample(routePattern: string) {
  const concrete: string[] = [];
  const expected: string[] = [];
  for (const segment of routePattern.split("/").filter(Boolean)) {
    if (segment === "$") {
      concrete.push("private-splat", "tail");
      expected.push(":splat");
    } else if (segment.startsWith("$")) {
      const name = segment.slice(1);
      concrete.push(`private-${name}`);
      expected.push(`:${name}`);
    } else {
      concrete.push(segment);
      expected.push(segment);
    }
  }
  return {
    concrete: "/" + concrete.join("/"),
    expected: "/" + expected.join("/"),
  };
}

describe("httpRouteTemplate", () => {
  it("covers every generated route with its static or parameterized template", () => {
    const generatedTree = readFileSync(
      new URL("../routeTree.gen.ts", import.meta.url),
      "utf8",
    );
    const routePatterns = [
      ...generatedTree.matchAll(/fullPath: '([^']+)'/gu),
    ].map((match) => match[1]);

    expect(routePatterns.length).toBeGreaterThan(0);
    for (const routePattern of new Set(routePatterns)) {
      if (!routePattern) continue;
      const { concrete, expected } = routeExample(routePattern);
      // oxlint-disable-next-line vitest/valid-expect -- The second argument is an assertion label for this table-driven check.
      expect(httpRouteTemplate(concrete), routePattern).toBe(expected);
    }
  });

  it("redacts server-function ids and unknown paths", () => {
    expect(httpRouteTemplate("/_serverFn/private-function-id")).toBe(
      SERVER_FUNCTION_TRACE_ROUTE,
    );
    expect(httpRouteTemplate("/future/private-id/another-secret")).toBe(
      UNMATCHED_TRACE_ROUTE,
    );
  });

  it("parameterizes CalDAV discovery, collections, and resource filenames", () => {
    expect(httpRouteTemplate("/.well-known/caldav/")).toBe(
      "/.well-known/caldav",
    );
    expect(httpRouteTemplate("/api/caldav/")).toBe("/api/caldav");
    expect(httpRouteTemplate("/api/caldav/principals/me/")).toBe(
      "/api/caldav/principals/:principal",
    );
    expect(httpRouteTemplate("/api/caldav/calendars/me/")).toBe(
      "/api/caldav/calendars/:principal",
    );
    expect(
      httpRouteTemplate("/api/caldav/calendars/me/tasks/private.ics"),
    ).toBe("/api/caldav/calendars/:principal/:collection/:resource");
    expect(httpRouteTemplate("/api/caldav/calendars/me/meals/")).toBe(
      "/api/caldav/calendars/:principal/:collection",
    );
  });

  it("never exports calendar credentials", () => {
    expect(httpRouteTemplate("/api/calendar/secret-token/private-feed")).toBe(
      "/api/calendar/:token/:feed",
    );
  });

  it("recognizes the internal placed background endpoint", () => {
    expect(httpRouteTemplate("/__internal/background")).toBe(
      "/__internal/background",
    );
  });
});
