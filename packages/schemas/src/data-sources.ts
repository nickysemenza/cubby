import { z } from "zod";

/** Sources whose freshness every member may see. */
export const householdDataSourceKey = z.enum([
  "gmail",
  "shop",
  "parcel",
  "tracking_links",
  "google_calendar",
  "messages",
  "browser_capture",
  "order_export",
  "monarch",
  "statement_import",
  "home_assistant",
  "water_portal",
  "utility_bills",
]);
/** Sources whose freshness only their own member may see. */
const memberDataSourceKey = z.enum(["health"]);

/**
 * Where Cubby's data comes from. Not an `ExternalSource`, which is a namespace
 * for identifiers (ADR 0007).
 */
export const dataSourceKey = z.enum([
  ...householdDataSourceKey.options,
  ...memberDataSourceKey.options,
]);

type DataSource<Visibility extends "household" | "member"> = {
  label: string;
  arrival: "automatic" | "by_hand";
  /** Days between expected syncs. Null is no expectation, so never overdue. */
  rhythmDays: number | null;
  visibility: Visibility;
  /** How it arrives, in one line. */
  description: string;
};

/** Catalog of where Cubby's data comes from and how each source syncs. */
export const DATA_SOURCES: Record<
  z.infer<typeof householdDataSourceKey>,
  DataSource<"household">
> &
  Record<z.infer<typeof memberDataSourceKey>, DataSource<"member">> = {
  gmail: {
    label: "Gmail",
    arrival: "automatic",
    rhythmDays: null,
    visibility: "household",
    description: "Cubby reads each connected mailbox.",
  },
  shop: {
    label: "Shop",
    arrival: "automatic",
    rhythmDays: null,
    visibility: "household",
    description: "Cubby reads orders from each connected Shop account.",
  },
  parcel: {
    label: "Parcel",
    arrival: "automatic",
    rhythmDays: null,
    visibility: "household",
    description: "Cubby reads deliveries from each connected Parcel account.",
  },
  tracking_links: {
    label: "Tracking links",
    arrival: "automatic",
    rhythmDays: null,
    visibility: "household",
    description: "Cubby opens the tracking links saved on shipments.",
  },
  google_calendar: {
    label: "Google Calendar",
    arrival: "automatic",
    rhythmDays: null,
    visibility: "household",
    description: "Cubby reads the calendars a member turned on.",
  },
  messages: {
    label: "Messages",
    arrival: "automatic",
    rhythmDays: null,
    visibility: "household",
    description: "A shortcut on a member's iPhone forwards matching texts.",
  },
  health: {
    label: "Apple Health",
    arrival: "automatic",
    rhythmDays: null,
    visibility: "member",
    description: "Your iPhone shares the health data you allowed.",
  },
  browser_capture: {
    label: "Browser capture",
    arrival: "by_hand",
    rhythmDays: null,
    visibility: "household",
    description: "A member sends the page open in their browser.",
  },
  order_export: {
    label: "Order export",
    arrival: "by_hand",
    rhythmDays: null,
    visibility: "household",
    description: "A member imports an order history file from a store.",
  },
  monarch: {
    label: "Monarch",
    arrival: "by_hand",
    rhythmDays: 7,
    visibility: "household",
    description: "A member asks an agent to copy new bank transactions.",
  },
  statement_import: {
    label: "Statement files",
    arrival: "by_hand",
    rhythmDays: null,
    visibility: "household",
    description: "A member imports a statement file from a bank or card.",
  },
  home_assistant: {
    label: "Home Assistant",
    arrival: "by_hand",
    rhythmDays: 30,
    visibility: "household",
    description:
      "A member asks an agent to load daily electricity and gas use.",
  },
  water_portal: {
    label: "Water portal",
    arrival: "by_hand",
    rhythmDays: 30,
    visibility: "household",
    description: "A member exports daily water use for an agent to load.",
  },
  utility_bills: {
    label: "Utility bills",
    arrival: "by_hand",
    rhythmDays: 30,
    visibility: "household",
    description: "A member downloads utility bill PDFs for an agent to record.",
  },
};

/** How order evidence reached Cubby, as recorded by its entry point. */
export const evidenceRoute = z.enum([
  "order_export",
  "browser_capture",
  "pi_browser_read",
  "agent_page",
  "message_receipt",
]);
export type EvidenceRoute = z.infer<typeof evidenceRoute>;

const evidenceRouteLabels: Record<EvidenceRoute, string> = {
  order_export: "Order export",
  browser_capture: "Browser capture",
  pi_browser_read: "Page read by Pi",
  agent_page: "Page read by an agent",
  message_receipt: "Text message receipt",
};

/** @public Read by the record trace, which lands separately. */
export const evidenceRouteLabel = (route: EvidenceRoute | null): string =>
  route === null ? "Route not recorded" : evidenceRouteLabels[route];
