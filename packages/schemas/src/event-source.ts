import { z } from "zod";

import {
  type AuditChannel,
  type WriteSource,
  writeSourceLabels,
} from "./context";
import type { CrossPlatformIconName } from "./values/icons";

/** Every glyph a source draws, so web can bundle exactly these icons. */
const EVENT_SOURCE_ICONS = [
  "agent",
  "automation",
  "calendar",
  "camera",
  "device",
  "email",
  "expense",
  "financialAccount",
  "integration",
  "purchase",
  "shipment",
  "shopOrder",
  "textMessage",
  "undo",
  "web",
] as const satisfies readonly CrossPlatformIconName[];
const eventSourceIcon = z
  .enum(EVENT_SOURCE_ICONS)
  .meta({ id: "EventSourceIcon" });
export type EventSourceIcon = z.infer<typeof eventSourceIcon>;

/**
 * Where a dated event came from: the feed, message, record or app that told
 * Cubby. The server words it once; every client draws the icon and label.
 */
export const eventSource = z
  .object({
    icon: eventSourceIcon,
    label: z.string().min(1),
    /** The record that holds the evidence, when there is one to open. */
    ref: z
      .object({ entity: z.string().min(1), id: z.string().min(1) })
      .optional(),
    url: z.httpUrl().optional(),
  })
  .meta({ id: "EventSource" });
export type EventSource = z.infer<typeof eventSource>;

const WRITE_SOURCE_ICON = {
  capture: "camera",
  pi_repair: "agent",
  repair_undo: "undo",
  bank_booking: "financialAccount",
} as const satisfies Record<WriteSource, EventSourceIcon>;

const CHANNEL_SOURCE = {
  web: { icon: "web", label: "Web" },
  api: { icon: "integration", label: "API" },
  mcp: { icon: "agent", label: "MCP" },
  caldav: { icon: "calendar", label: "CalDAV" },
  system: { icon: "automation", label: "Cubby" },
} as const satisfies Record<AuditChannel, EventSource>;

/**
 * What made an audited change: the workflow (with the app that ran it) first, then the app the client
 * reported (it says more than the OAuth client that relayed it), that OAuth
 * client, the device, and last the channel.
 */
export function auditEventSource(entry: {
  writeSource?: WriteSource | null | undefined;
  clientName?: string | null | undefined;
  oauthClient: { name: string | null } | null;
  device: { id: string; name: string | null } | null;
  channel: AuditChannel;
}): EventSource {
  if (entry.writeSource)
    return {
      icon: WRITE_SOURCE_ICON[entry.writeSource],
      label: [writeSourceLabels[entry.writeSource], entry.clientName]
        .filter(Boolean)
        .join(" · "),
    };
  if (entry.clientName) return { icon: "agent", label: entry.clientName };
  if (entry.oauthClient)
    return { icon: "agent", label: entry.oauthClient.name || "OAuth client" };
  if (entry.device)
    return { icon: "device", label: entry.device.name || entry.device.id };
  return CHANNEL_SOURCE[entry.channel];
}
