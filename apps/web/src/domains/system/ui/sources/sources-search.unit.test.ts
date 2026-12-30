import { describe, expect, it } from "vite-plus/test";

import {
  resolveHistorySource,
  resolveSourcesView,
  sourcesSearchSchema,
} from "./sources-search";

const parse = (search: Record<string, string>) =>
  sourcesSearchSchema.parse(search);

describe("resolveHistorySource", () => {
  it.each([
    [{}, "shop"],
    [{ historySource: "messages" }, "messages"],
    [{ source: "google_calendar" }, "google_calendar"],
    [{ source: "google-calendar" }, "google_calendar"],
    [{ historySource: "parcel", source: "messages" }, "parcel"],
    // Neither a stale value nor a source without receipts leaves History blank.
    [{ historySource: "fax" }, "shop"],
    [{ source: "water_portal" }, "shop"],
  ])("reads %o as %s", (search, source) => {
    expect(resolveHistorySource(parse(search))).toBe(source);
  });

  it("opens History for a link that names only its source", () => {
    expect(resolveSourcesView(parse({ historySource: "parcel" }))).toBe(
      "history",
    );
    expect(resolveSourcesView(parse({ source: "parcel" }))).toBe("overview");
  });
});
