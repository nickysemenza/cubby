import { expect, it } from "vite-plus/test";

import { calendarFeedOrigin } from "./client";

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
