import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setCfEnv } from "~/server/cf-env";

import {
  createCalDavHandler,
  type CalDavHttpBackend,
} from "../service/caldav-http";
import { calendarFeedOrigin, handleCalDavRequest } from "./client";

afterEach(() => {
  setCfEnv(undefined);
  vi.restoreAllMocks();
});

it.each(["null", "invalid", "data:text/plain,test"])(
  "uses the host for an unusable Origin header (%s)",
  (origin) => {
    expect(
      calendarFeedOrigin(
        new Headers({
          origin,
          host: "calendar.example.test",
          "x-forwarded-proto": "https",
        }),
      ),
    ).toBe("https://calendar.example.test");
  },
);

it("keeps a usable HTTP origin", () => {
  expect(
    calendarFeedOrigin(
      new Headers({
        origin: "http://example.test:8080",
        host: "different.example.test",
      }),
    ),
  ).toBe("http://example.test:8080");
});

describe("handleCalDavRequest", () => {
  it("answers discovery OPTIONS and well-known redirects with explicit DAV headers without waking the DO", async () => {
    const getByName = vi.fn();
    setCfEnv(fromPartial<Env>({ CALENDAR_FEED: { getByName } }));

    for (const path of [
      "/api/caldav/",
      "/api/caldav/principals/me/",
      "/api/caldav/calendars/me/tasks/",
    ]) {
      const response = await handleCalDavRequest(
        new Request(`https://calendar.example.test${path}`, {
          method: "OPTIONS",
        }),
      );
      expect(response.status).toBe(204);
      expect(response.headers.get("DAV")).toBe("1, calendar-access");
      expect(response.headers.get("Allow")).toBe(
        "OPTIONS, PROPFIND, REPORT, GET, HEAD, PUT",
      );
      expect(response.headers.get("MS-Author-Via")).toBe("DAV");
    }

    const redirect = await handleCalDavRequest(
      new Request("https://calendar.example.test/.well-known/caldav", {
        method: "PROPFIND",
      }),
    );
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get("Location")).toBe(
      "https://calendar.example.test/api/caldav/",
    );
    expect(getByName).not.toHaveBeenCalled();
  });

  it("forwards invalid OPTIONS requests to the DO and pins concrete HTTP rejection statuses", async () => {
    const backend: CalDavHttpBackend = {
      authenticate: async () => null,
      ready: () => true,
      ctag: () => "1-1",
      list: () => [],
      listMetadata: () => [],
      get: () => null,
      getMetadata: () => null,
      write: async () => {
        throw new Error("Unexpected calendar write during OPTIONS");
      },
    };
    const remoteHandler = createCalDavHandler(backend);
    const fetch = vi.fn(async (req: Request) => remoteHandler(req));
    const getByName = vi.fn(() => ({ fetch }));
    setCfEnv(fromPartial<Env>({ CALENDAR_FEED: { getByName } }));

    const cases = [
      ["http://calendar.example.test/api/caldav/", 400],
      ["https://calendar.example.test/api/caldav/calendars/me/unknown/", 404],
      ["https://calendar.example.test/api/caldav/calendars/me/tasks/%ZZ", 400],
      [
        "https://calendar.example.test/api/caldav/calendars/me/tasks/a%2Fb.ics",
        400,
      ],
    ] as const;

    for (const [url, expectedStatus] of cases) {
      const response = await handleCalDavRequest(
        new Request(url, { method: "OPTIONS" }),
      );
      expect(response.status).toBe(expectedStatus);
    }
    expect(getByName).toHaveBeenCalledTimes(cases.length);
    expect(fetch).toHaveBeenCalledTimes(cases.length);
  });
});
