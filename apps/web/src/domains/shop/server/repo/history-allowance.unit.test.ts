import { testEntityId } from "@cubby/schemas/testing";
import { expect, it } from "vite-plus/test";

import {
  evaluateShopHistoryPageAttempt,
  type ShopHistoryAllowanceState,
} from "./history-allowance";

const party = testEntityId("ledgerParty", "shop-history");
const now = new Date("2026-03-08T07:59:00Z");
const state: ShopHistoryAllowanceState = {
  day: "2026-03-07",
  firstTrackedDay: "2026-03-06",
  lastThrottledDay: null,
  accounts: { [party]: { attempts: 2, secondAttemptAt: now.toISOString() } },
};
const checks = {
  priorDayHad429: false,
  freshOrdersCurrent: true,
  freshOrdersAfterSecondAttempt: true,
};

it.each([{ firstTrackedDay: state.day }, { lastThrottledDay: "2026-03-06" }])(
  "keeps the two-page cap without a clean prior day (%j)",
  (history) => {
    expect(
      evaluateShopHistoryPageAttempt(
        { ...state, ...history },
        party,
        now,
        checks,
      ),
    ).toMatchObject({
      allowed: false,
      reason: "daily_limit_reached",
      dailyCap: 2,
      retryAt: new Date("2026-03-08T14:00:00Z"),
    });
  },
);

it("honors earlier receipt evidence even with a clean snapshot", () => {
  expect(
    evaluateShopHistoryPageAttempt(state, party, now, {
      ...checks,
      priorDayHad429: true,
    }),
  ).toMatchObject({
    allowed: false,
    reason: "daily_limit_reached",
    dailyCap: 2,
  });
});

it("prioritizes a household refusal over exhausted attempts and missing fresh orders", () => {
  expect(
    evaluateShopHistoryPageAttempt(
      { ...state, lastThrottledDay: state.day },
      party,
      now,
      { ...checks, freshOrdersCurrent: false },
    ),
  ).toMatchObject({
    allowed: false,
    reason: "shop_refused_today",
    attempts: 2,
  });
});

it("holds a third attempt until both fresh-order checks pass", () => {
  expect(
    evaluateShopHistoryPageAttempt(state, party, now, {
      ...checks,
      freshOrdersCurrent: false,
    }),
  ).toMatchObject({ allowed: false, reason: "awaiting_fresh_orders" });
  expect(
    evaluateShopHistoryPageAttempt(state, party, now, {
      ...checks,
      freshOrdersAfterSecondAttempt: false,
    }),
  ).toMatchObject({
    allowed: false,
    reason: "awaiting_fresh_orders_for_third_page",
  });
  expect(
    evaluateShopHistoryPageAttempt(state, party, now, checks),
  ).toMatchObject({ allowed: true, attemptNumber: 3, dailyCap: 3 });
});
