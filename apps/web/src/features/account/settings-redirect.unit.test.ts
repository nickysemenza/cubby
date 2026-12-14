import { describe, expect, it } from "vite-plus/test";

import { legacySettingsDestination } from "./settings-redirect";

describe("legacy Settings URLs", () => {
  it.each([
    ["profile", "account"],
    ["sign-in", "account"],
    ["detail-group-identity", "account"],
    ["sessions", "access"],
    ["connected-apps", "access"],
    ["api-keys", "access"],
    ["detail-group-access", "access"],
    ["appearance", "appearance"],
    ["detail-group-browser", "appearance"],
    ["calendar", "connections"],
    ["chatgpt", "connections"],
    ["shop", "connections"],
    ["parcel", "connections"],
    ["browser-companion", "connections"],
    ["detail-group-connections", "connections"],
    ["purchase-email", "purchases"],
    ["mail-import", "purchases"],
    ["purchase-agent", "purchases"],
    ["detail-group-purchases", "purchases"],
    ["member-logins", "household"],
    ["detail-group-household", "household"],
    ["maintenance", "maintenance"],
    ["detail-group-maintenance", "maintenance"],
  ])("opens %s in %s and preserves the fragment", (hash, section) => {
    expect(legacySettingsDestination(`#${hash}`, false)).toEqual({
      to: `/settings/${section}`,
      hash,
    });
  });

  it("keeps purchase OAuth feedback visible even with an unrelated hash", () => {
    expect(legacySettingsDestination("sign-in", true)).toEqual({
      to: "/settings/purchases",
      hash: "purchase-agent",
    });
  });
  it("opens funding at its real panel", () => {
    expect(legacySettingsDestination("ai-funding", false)).toEqual({
      to: "/system/infra",
      hash: "ai-funding",
    });
  });
  it("keeps missing and unknown fragments readable on Account", () => {
    expect(legacySettingsDestination("", false)).toEqual({
      to: "/settings/account",
      hash: undefined,
    });
    expect(legacySettingsDestination("unknown", false)).toEqual({
      to: "/settings/account",
      hash: "unknown",
    });
  });
});
