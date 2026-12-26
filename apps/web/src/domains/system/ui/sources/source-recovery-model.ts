import { DATA_SOURCES, dataSourceKey } from "@cubby/schemas/data-sources";
import type {
  ProviderGateState,
  ProviderGateStatus,
} from "@cubby/schemas/provider-gate";
import type { workDiagnostics } from "@cubby/schemas/work-status";
import type { z } from "zod";

export type DataSourceKey = z.infer<typeof dataSourceKey>;

/**
 * Every source represented in the unified Sources list: all declared data
 * sources plus internal processing/publishing sources (`attachments`,
 * `calendar_feed`), AI provider gates (`ai`), and a fallback `bank` row when
 * freshness statuses have not been recorded yet.
 */
export type SourceId =
  | DataSourceKey
  | "bank"
  | "attachments"
  | "calendar_feed"
  | "ai";

export type WorkDiagnosticsData = z.infer<typeof workDiagnostics>;
export type DiagnosticsGroup = WorkDiagnosticsData["groups"][number];
export type DiagnosticsFailure = WorkDiagnosticsData["failures"][number];

const DATA_SOURCE_KEYS = new Set<string>(dataSourceKey.options);

const SOURCE_ALIASES: Record<string, SourceId> = {
  mail: "gmail",
  email: "gmail",
  "google-calendar": "google_calendar",
  calendar: "calendar_feed",
  caldav: "calendar_feed",
};

export function normalizeSourceId(
  raw: string | null | undefined,
): SourceId | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed in SOURCE_ALIASES) return SOURCE_ALIASES[trimmed]!;
  if (
    DATA_SOURCE_KEYS.has(trimmed) ||
    trimmed === "bank" ||
    trimmed === "attachments" ||
    trimmed === "calendar_feed" ||
    trimmed === "ai"
  ) {
    return trimmed as SourceId;
  }
  return null;
}

export function focusKeyForGroup(type: string, kind: string, reason: string) {
  return `${type}:${kind}:${reason}`;
}

/** Map a `providerGates` provider key onto its unified source row. */
export function sourceIdForProviderGate(
  provider: ProviderGateState["provider"],
): SourceId {
  switch (provider) {
    case "gmail":
      return "gmail";
    case "shop":
      return "shop";
    case "parcel":
      return "parcel";
    case "caldav":
      return "calendar_feed";
    case "ai":
      return "ai";
  }
}

/**
 * Map a `workQueue.diagnostics` group/failure `kind` onto the source it belongs
 * to, or `null` when it is household-wide (integrity, maintenance, sweep, etc.).
 */
export function sourceIdForDiagnosticKind(kind: string): SourceId | null {
  if (kind.startsWith("provider:")) {
    const provider = kind.slice("provider:".length);
    if (provider === "gmail") return "gmail";
    if (provider === "shop") return "shop";
    if (provider === "parcel") return "parcel";
    if (provider === "caldav") return "calendar_feed";
    if (
      provider === "ai" ||
      provider === "openai" ||
      provider === "anthropic" ||
      provider === "google"
    ) {
      return "ai";
    }
    return null;
  }
  if (
    kind === "mail_import" ||
    kind === "mail_discovery" ||
    kind === "mail_search" ||
    kind === "mail_reclassify" ||
    kind === "account_sync"
  ) {
    return "gmail";
  }
  if (kind === "shop_sync" || kind.startsWith("shop_")) return "shop";
  if (kind === "parcel_sync" || kind.startsWith("parcel_")) return "parcel";
  if (kind === "calendar_sync" || kind.startsWith("google_calendar")) {
    return "google_calendar";
  }
  if (kind.startsWith("caldav")) return "calendar_feed";
  if (kind.startsWith("message_intake")) return "messages";
  if (kind === "photo_inventory" || kind.startsWith("attachment_")) {
    return "attachments";
  }
  if (kind === "file_import" || kind.startsWith("order_export")) {
    return "order_export";
  }
  if (kind.startsWith("browser_capture") || kind.startsWith("page_capture")) {
    return "browser_capture";
  }
  if (
    kind.startsWith("statement_import") ||
    kind.startsWith("transaction_import")
  ) {
    return "statement_import";
  }
  if (kind === "ai_refresh" || kind === "ai_suggest") return "ai";
  return null;
}

/** Parse `${type}:${kind}:${reason}` (allowing `:` inside `kind`, e.g. `provider:openai`). */
export function sourceIdForFocusKey(
  focusKey: string | null | undefined,
): SourceId | null {
  if (!focusKey) return null;
  const firstColon = focusKey.indexOf(":");
  const lastColon = focusKey.lastIndexOf(":");
  if (firstColon <= 0 || lastColon <= firstColon) return null;
  const type = focusKey.slice(0, firstColon);
  if (type === "integrity" || type === "recompute") return null;
  const kind = focusKey.slice(firstColon + 1, lastColon);
  return sourceIdForDiagnosticKind(kind);
}

/** Route destination for a stuck diagnostic group from Work or Pipelines. */
export function recoveryDestinationForGroup(group: {
  type: string;
  kind: string;
  reason: string;
}):
  | {
      to: "/system/sources";
      search: { source: SourceId; focus: string };
      sourceId: SourceId;
    }
  | {
      to: "/system/pipelines";
      search: { focus: string };
      sourceId: null;
    } {
  const focus = focusKeyForGroup(group.type, group.kind, group.reason);
  const sourceId =
    group.type === "integrity" ? null : sourceIdForDiagnosticKind(group.kind);
  if (sourceId) {
    return {
      to: "/system/sources",
      search: { source: sourceId, focus },
      sourceId,
    };
  }
  return {
    to: "/system/pipelines",
    search: { focus },
    sourceId: null,
  };
}

const UNTIL_ISO_RE =
  /\buntil\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\b/u;

/** Extract an ISO-8601 UTC timestamp from a provider-block diagnostic message. */
export function parseRetryUntilIso(
  text: string | null | undefined,
): string | null {
  if (!text) return null;
  const match = UNTIL_ISO_RE.exec(text);
  if (!match?.[1]) return null;
  const parsed = Date.parse(match[1]);
  return Number.isFinite(parsed) ? match[1] : null;
}

/** True while a rate-limit or retry window is still ahead of `nowMs`. */
export function isRetryWindowActive(
  untilIso: string | null | undefined,
  nowMs: number,
): boolean {
  if (!untilIso) return false;
  const untilMs = Date.parse(untilIso);
  return Number.isFinite(untilMs) && untilMs > nowMs;
}

/**
 * Provider rate limits and funding waits must be respected while active.
 * Only an expired rate-limit gate that failed to lift on its own is eligible
 * to be manually cleared.
 */
export function canClearProviderBlock({
  status,
  failureClass,
  blockedUntil,
  nowMs,
}: {
  status?: ProviderGateStatus;
  failureClass?: string | null;
  blockedUntil?: string | null;
  nowMs: number;
}): boolean {
  if ((status ?? failureClass) !== "rate_limited" || !blockedUntil)
    return false;
  if (failureClass === "funding_wait") return false;
  const expiresAt = Date.parse(blockedUntil);
  return Number.isFinite(expiresAt) && expiresAt <= nowMs;
}

interface SourceSetupAction {
  label: string;
  to:
    | "/settings/purchases"
    | "/settings/connections"
    | "/transaction-imports"
    | "/work"
    | "/system/infra";
  hash?: string;
  search?: Record<string, string>;
}

export interface SourceSetupMeta {
  /** Whether private per-member credentials live in Settings. */
  privateConnection: boolean;
  /** Short member-boundary note shown in the expanded source detail. */
  boundaryNote: string;
  /** Optional note when Google OAuth spans multiple sources. */
  sharedAuthNote?: string;
  /** Real member-scoped setup or workflow links. */
  links: readonly SourceSetupAction[];
}

export const SOURCE_SETUP_META: Record<SourceId, SourceSetupMeta> = {
  gmail: {
    privateConnection: true,
    boundaryNote:
      "Household health is shared here. Each member manages their own Google sign-in and mailbox switches in personal Settings.",
    sharedAuthNote:
      "Google access is shared between Gmail and Google Calendar. Disconnecting or reauthorizing Google affects both.",
    links: [
      {
        label: "Manage Google & Gmail",
        to: "/settings/purchases",
        hash: "purchase-email",
      },
      {
        label: "Mail import settings",
        to: "/settings/purchases",
        hash: "mail-import",
      },
    ],
  },
  shop: {
    privateConnection: true,
    boundaryNote:
      "Household sync health is shared here. Each member manages their own Shop sign-in in personal Settings.",
    links: [
      {
        label: "Manage your Shop connection",
        to: "/settings/connections",
        hash: "shop",
      },
    ],
  },
  parcel: {
    privateConnection: true,
    boundaryNote:
      "Household delivery sync health is shared here. Each member manages their own Parcel API key and household default in personal Settings.",
    links: [
      {
        label: "Manage your Parcel connection",
        to: "/settings/connections",
        hash: "parcel",
      },
    ],
  },
  tracking_links: {
    privateConnection: false,
    boundaryNote:
      "Automatic across household shipments; no private member account is required.",
    links: [],
  },
  google_calendar: {
    privateConnection: true,
    boundaryNote:
      "Calendar sync health is shared here. Each member chooses which calendars sync in personal Settings.",
    sharedAuthNote:
      "Google Calendar shares Google OAuth with Gmail, but calendar-only sync errors do not affect mail import.",
    links: [
      {
        label: "Manage Calendar settings",
        to: "/settings/connections",
        hash: "calendar",
      },
    ],
  },
  messages: {
    privateConnection: true,
    boundaryNote:
      "Forwarded receipt texts are shared once received. Each member controls the iPhone forwarding shortcut on their own device.",
    links: [],
  },
  health: {
    privateConnection: true,
    boundaryNote:
      "Only you see this. Other household members cannot view your Apple Health status or health records.",
    links: [],
  },
  browser_capture: {
    privateConnection: true,
    boundaryNote:
      "Each member manages their own Chrome Browser Companion and approved stores in personal Settings.",
    links: [
      {
        label: "Manage Browser Companion",
        to: "/settings/connections",
        hash: "browser-companion",
      },
    ],
  },
  order_export: {
    privateConnection: false,
    boundaryNote:
      "By-hand retailer export uploaded by a household member from Work.",
    links: [
      {
        label: "Import order history",
        to: "/work",
        search: { tab: "laptop" },
      },
    ],
  },
  monarch: {
    privateConnection: false,
    boundaryNote:
      "By-hand household bank sync. Imported transactions reconcile with shared accounts and purchases.",
    links: [
      {
        label: "Transaction imports",
        to: "/transaction-imports",
      },
    ],
  },
  statement_import: {
    privateConnection: false,
    boundaryNote:
      "By-hand household statement file import. Uploaded statements reconcile with shared accounts and purchases.",
    links: [
      {
        label: "Transaction imports",
        to: "/transaction-imports",
      },
    ],
  },
  bank: {
    privateConnection: false,
    boundaryNote:
      "Household bank and card statement imports reconcile with shared accounts and purchases.",
    links: [
      {
        label: "Transaction imports",
        to: "/transaction-imports",
      },
    ],
  },
  home_assistant: {
    privateConnection: false,
    boundaryNote: "By-hand monthly household utility export.",
    links: [],
  },
  water_portal: {
    privateConnection: false,
    boundaryNote: "By-hand monthly household water usage export.",
    links: [],
  },
  utility_bills: {
    privateConnection: false,
    boundaryNote: "By-hand monthly household utility bill archive.",
    links: [],
  },
  attachments: {
    privateConnection: false,
    boundaryNote:
      "Automatic household indexing for photos, PDF markdown, and record search vectors.",
    links: [],
  },
  calendar_feed: {
    privateConnection: true,
    boundaryNote:
      "Durable Object feed health is shared here. Personal CalDAV credentials and feed tokens live in personal Settings.",
    links: [
      {
        label: "Manage Calendar feeds",
        to: "/settings/connections",
        hash: "calendar",
      },
    ],
  },
  ai: {
    privateConnection: true,
    boundaryNote:
      "Household AI provider gates pause background work when rate-limited or waiting on funding.",
    links: [
      {
        label: "Manage AI plan",
        to: "/settings/connections",
        hash: "chatgpt",
      },
      {
        label: "Open Infra",
        to: "/system/infra",
      },
    ],
  },
};

const INTERNAL_SOURCE_LABELS: Record<
  Exclude<SourceId, DataSourceKey>,
  string
> = {
  bank: "Bank & card imports",
  attachments: "Attachment search",
  calendar_feed: "Calendar feed",
  ai: "AI providers",
};

export function sourceDisplayLabel(id: SourceId): string {
  if (id in DATA_SOURCES) {
    return DATA_SOURCES[id as DataSourceKey].label;
  }
  return INTERNAL_SOURCE_LABELS[id as Exclude<SourceId, DataSourceKey>];
}
