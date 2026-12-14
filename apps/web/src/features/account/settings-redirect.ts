import type { SettingsSection } from "./settings-page";

const sectionsByHash: Record<string, SettingsSection> = {
  profile: "account",
  "sign-in": "account",
  "detail-group-identity": "account",
  sessions: "access",
  "connected-apps": "access",
  "api-keys": "access",
  "detail-group-access": "access",
  appearance: "appearance",
  "detail-group-browser": "appearance",
  calendar: "connections",
  chatgpt: "connections",
  shop: "connections",
  parcel: "connections",
  "browser-companion": "connections",
  "detail-group-connections": "connections",
  "purchase-email": "purchases",
  "mail-import": "purchases",
  "purchase-agent": "purchases",
  "detail-group-purchases": "purchases",
  "member-logins": "household",
  "detail-group-household": "household",
  maintenance: "maintenance",
  "detail-group-maintenance": "maintenance",
};

/** Fragment information is only available after the browser loads the legacy URL. */
export function legacySettingsDestination(
  hash: string,
  hasPurchaseFeedback: boolean,
) {
  const fragment = hash.replace(/^#/, "");
  if (hasPurchaseFeedback)
    return { to: "/settings/purchases" as const, hash: "purchase-agent" };
  if (fragment === "ai-funding")
    return { to: "/system/infra" as const, hash: fragment };
  const section = sectionsByHash[fragment] ?? "account";
  return {
    to: `/settings/${section}` as `/settings/${SettingsSection}`,
    hash: fragment || undefined,
  };
}
