import { defineEntityFilters } from "../definition.js";
import { booleanOptions, presenceOptions } from "../filter-helpers";

export const runFilters = defineEntityFilters({
  descriptors: [
    {
      columnId: "retirementReason",
    },
    {
      columnId: "cause",
    },
    {
      columnId: "status",
      schemaFromRead: true,
    },
    {
      columnId: "purpose",
      schemaFromRead: true,
    },
    {
      columnId: "trigger",
      placeholder: "Filter by trigger...",
      schemaFromRead: true,
    },
    {
      columnId: "needsAttention",
      kind: "boolean",
      placeholder: "Needs attention",
      derived: true,
      options: booleanOptions("Needs attention", "No attention needed"),
    },
    {
      columnId: "stalled",
      placeholder: "Stalled",
      derived: true,
      options: booleanOptions("Stalled", "Not stalled"),
    },
    {
      columnId: "routine",
      field: "routine",
      placeholder: "Filter routine runs...",
      schemaDescription:
        "Filter scheduled runs that completed without finding anything",
      options: booleanOptions("Routine", "Not routine"),
    },
    {
      columnId: "ledgerPartyId",
      placeholder: "Filter by member...",
      currentMember: true,
    },
    {
      columnId: "vendorId",
    },
    {
      columnId: "parentRunId",
      placeholder: "Filter by parent Run...",
    },
    {
      columnId: "startedAt",
      label: "Started",
      stored: true,
      placeholder: "Filter by start time...",
    },
    {
      columnId: "endedAt",
      label: "Ended",
      stored: true,
      wire: {
        kind: "range",
        from: "endedAtFrom",
        to: "endedAtTo",
        presence: "endedAtPresenceFilter",
      },
      placeholder: "Filter by end time...",
      options: presenceOptions("Has ended"),
    },
    {
      columnId: "retiredAt",
      label: "Retired",
      stored: true,
      wire: {
        kind: "range",
        from: "retiredAtFrom",
        to: "retiredAtTo",
        presence: "retiredAtPresenceFilter",
      },
      placeholder: "Filter by retirement time...",
      options: presenceOptions("Retired"),
    },
    {
      columnId: "coordinatorStartedAt",
      label: "Coordinator started",
      stored: true,
      wire: {
        kind: "range",
        from: "coordinatorStartedAtFrom",
        to: "coordinatorStartedAtTo",
        presence: "coordinatorStartedAtPresenceFilter",
      },
      placeholder: "Filter by coordinator start...",
      options: presenceOptions("Coordinator started"),
    },
    {
      columnId: "auditedAt",
      label: "Audited",
      stored: true,
      wire: {
        kind: "range",
        from: "auditedAtFrom",
        to: "auditedAtTo",
        presence: "auditedAtPresenceFilter",
      },
      placeholder: "Filter by audit time...",
      options: presenceOptions("Audited"),
    },
    {
      columnId: "createdAt",
      label: "Created",
      stored: true,
      placeholder: "Filter by created date...",
    },
    {
      columnId: "updatedAt",
      label: "Updated",
      stored: true,
      placeholder: "Filter by updated date...",
    },
  ],
});
