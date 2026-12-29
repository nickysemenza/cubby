import { expect, it } from "vite-plus/test";

import { classifyFundingRefusal } from "./funding-refusal";

const now = Date.parse("2026-10-01T00:00:00Z");

it.each([now / 1_000 - 1, 9e20])(
  "uses a positive relative reset when the absolute timestamp is unusable (%s)",
  (resetsAt) => {
    const text = JSON.stringify({
      error: {
        code: "usage_limit_reached",
        resets_at: resetsAt,
        resets_in_seconds: 3600,
      },
    });
    expect(
      classifyFundingRefusal(
        { funding: "subscription", status: 429, text },
        now,
      ),
    ).toMatchObject({ kind: "plan_quota", until: now + 3_600_000 });
  },
);

it("applies the same status and code pairing to a stored HTTP refusal", () => {
  const text = '{"error":{"code":"usage_limit_reached"}}';
  const funding = "subscription";
  expect(
    classifyFundingRefusal({ funding, status: 400, text }, now),
  ).toBeNull();
  expect(
    classifyFundingRefusal({ funding, text: `HTTP 400: ${text}` }, now),
  ).toBeNull();
  expect(
    classifyFundingRefusal({ funding, text: `HTTP 429: ${text}` }, now),
  ).toMatchObject({ kind: "plan_quota" });
  expect(classifyFundingRefusal({ funding, text }, now)).toMatchObject({
    kind: "plan_quota",
  });
});
