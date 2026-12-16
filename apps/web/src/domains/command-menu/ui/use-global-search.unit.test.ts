import { describe, expect, it } from "vite-plus/test";

import { computeIsGlobalSearchEmpty } from "./use-global-search";

const settledEmptyBase = {
  isSettled: true,
  shouldSearch: true,
  isLoading: false,
  isRelatedLoading: false,
  isFetching: false,
  hasError: false,
  hasMediaIssue: false,
  mediaExpected: true,
  mediaDebouncing: false,
  mediaPending: false,
  photoCount: 0,
  documentCount: 0,
  resultCount: 0,
  relatedCount: 0,
  actionCount: 0,
};

describe("computeIsGlobalSearchEmpty", () => {
  it("returns true when all lanes settled empty without errors or media issues", () => {
    expect(computeIsGlobalSearchEmpty(settledEmptyBase)).toBe(true);
  });

  it("returns false when photo or PDF media search failed or is unavailable", () => {
    expect(
      computeIsGlobalSearchEmpty({
        ...settledEmptyBase,
        hasMediaIssue: true,
      }),
    ).toBe(false);
  });
});
