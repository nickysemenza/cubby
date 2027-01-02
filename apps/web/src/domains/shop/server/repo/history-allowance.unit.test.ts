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
