import {
  calendarCredentialOut,
  clearCalendarUncertainWriteInput,
  calendarFeedOut,
  calendarDetailInput,
  calendarOverviewOut,
  calendarRangeInput,
  calendarWindowInput,
  calendarRangeOut,
  calendarTimelineOut,
  calendarScheduleOut,
  calendarRevokeCredentialOut,
  calendarRotateCredentialOut,
  calendarRotateFeedOut,
  listGoogleCalendarsOut,
  syncGoogleCalendarsInput,
  syncGoogleCalendarsOut,
  updateGoogleCalendarInput,
} from "@cubby/schemas/calendar";
import { calendarFeedInspectionOut } from "@cubby/schemas/calendar-feed-inspection";
import { plantingFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/planting";
import { taskFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/task";
import { ledgerPartyShortcode } from "@cubby/schemas/identifiers";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

const calendarScheduleEnvelopeOut = calendarScheduleOut.extend({
  tasks: z.array(taskFieldEnvelopeSchemas.detail),
  plantings: z.array(plantingFieldEnvelopeSchemas.detail),
});

export const calendarContract = defineContract(
  "calendar",
  {
    range: query({
      native: true,
      exposure: "capability",
      description:
        "Read the unified household calendar window (meals, tasks, spending, projects, garden plantings, shipment deliveries/ETAs, outings, and read-only Google Calendar events) with per-day summaries. Supports optional kinds/kindsExclude and members/membersExclude (household member LPY- shortcodes plus 'shared'). Google Calendar events (kind 'event') also take calendars/calendarsExclude (GoogleCalendarSource ids), includeTimed and includeRecurring (both default true).",
      // Clients use entity.list for per-source filters; the public/MCP wire
      // carries the bounded calendar window, kinds, and member filters.
      operationWire: { input: calendarWindowInput, output: calendarRangeOut },
      input: calendarRangeInput,
      output: calendarRangeOut,
      cache: {
        tags: [
          ["calendar", "range"],
          ["calendar", "events"],
        ],
      },
    }),
    schedule: query({
      exposure: "capability",
      description:
        "Read dated and undated tasks and garden plantings for the schedule timeline over a calendar window.",
      operationWire: {
        input: calendarWindowInput,
        output: calendarScheduleEnvelopeOut,
      },
      input: calendarRangeInput,
      output: calendarScheduleEnvelopeOut,
      cache: { tags: [["calendar", "range"]] },
    }),
    // Web-only views of the same records. Native and MCP keep `range` and
    // `schedule`; these carry no public wire and change neither.
    overview: query({
      note: "Compact long-period calendar: day figures, drawable records and counts",
      input: calendarRangeInput,
      output: calendarOverviewOut,
      cache: {
        tags: [
          ["calendar", "range"],
          ["calendar", "events"],
        ],
      },
    }),
    detail: query({
      note: "Full records for days inside an overview window, under its roll-forward rules",
      input: calendarDetailInput,
      output: calendarRangeOut,
      cache: {
        tags: [
          ["calendar", "range"],
          ["calendar", "events"],
        ],
      },
    }),
    timeline: query({
      note: "Lean tasks and plantings for the Schedule timeline",
      input: calendarRangeInput,
      output: calendarTimelineOut,
      cache: { tags: [["calendar", "range"]] },
    }),
    getFeed: query({
      note: "Subscribable calendar feed URL",
      input: z.undefined(),
      output: calendarFeedOut,
      cache: { tags: [["calendar", "feed"]] },
    }),
    // Credentials and live operational state.
    getCredential: query({
      input: z
        .strictObject({ member: ledgerPartyShortcode.optional() })
        .optional(),
      output: calendarCredentialOut,
      cache: { tags: [["calendar", "credential"]], profile: "live-status" },
    }),
    inspectFeed: query({
      exposure: "capability",
      note: "Feed delivery diagnostics",
      description:
        "Inspect one calendar feed’s delivery diagnostics, including the last uncertain write. Use this before clearing uncertainty; it does not retry or change the feed.",
      input: z.undefined(),
      output: calendarFeedInspectionOut,
      cache: { tags: [["calendar", "feed"]], profile: "live-status" },
    }),
    clearUncertainWrite: mutation({
      exposure: "capability",
      description:
        "Clear the uncertain-write marker for a calendar feed so delivery can proceed. Inspect the feed first; clearing the marker does not replay the write.",
      input: clearCalendarUncertainWriteInput,
      output: z.discriminatedUnion("cleared", [
        z.object({ cleared: z.literal(true) }),
        z.object({ cleared: z.literal(false), waitingFor: z.string() }),
      ]),
      invalidates: ["calendarFeed"],
    }),
    // Google Calendar sources: read-only import from connected Google accounts.
    listGoogleCalendars: query({
      native: true,
      exposure: "view",
      note: "Connected Google accounts and their calendars",
      input: z.undefined(),
      output: listGoogleCalendarsOut,
      cache: { tags: [["calendar", "google"]] },
    }),
    listEditableGoogleCalendars: query({
      note: "Connected household Google accounts including disabled calendars editable in Settings",
      input: z.undefined(),
      output: listGoogleCalendarsOut,
      cache: { tags: [["calendar", "google"]] },
    }),
    discoverGoogleCalendars: mutation({
      note: "Refresh the calendar list of a member's connected Google accounts",
      input: z
        .strictObject({ member: ledgerPartyShortcode.optional() })
        .optional(),
      output: listGoogleCalendarsOut,
      invalidates: ["calendarGoogle", "calendarEvents"],
    }),
    updateGoogleCalendar: mutation({
      note: "Enable a Google calendar or assign it to a member",
      input: updateGoogleCalendarInput,
      output: listGoogleCalendarsOut,
      invalidates: ["calendarGoogle", "calendarEvents"],
    }),
    refreshStale: mutation({
      exposure: "internal",
      note: "Refresh stale calendars for this viewer when opening the calendar",
      input: syncGoogleCalendarsInput.pick({ sourceIds: true }),
      output: z.object({ changed: z.boolean() }),
      invalidates: ["calendarGoogle"],
    }),
    syncGoogle: mutation({
      native: true,
      exposure: "view",
      note: "Sync enabled Google calendars now; an interactive refresh, not an agent action",
      input: syncGoogleCalendarsInput,
      output: syncGoogleCalendarsOut,
      invalidates: ["calendarGoogle", "calendarEvents"],
    }),
    rotateFeed: mutation({
      input: z.undefined(),
      output: calendarRotateFeedOut,
      invalidates: ["calendarFeed"],
    }),
    rotateCredential: mutation({
      input: z
        .strictObject({ member: ledgerPartyShortcode.optional() })
        .optional(),
      output: calendarRotateCredentialOut,
      invalidates: ["calendarCredential"],
    }),
    revokeCredential: mutation({
      input: z
        .strictObject({ member: ledgerPartyShortcode.optional() })
        .optional(),
      output: calendarRevokeCredentialOut,
      invalidates: ["calendarCredential"],
    }),
  },
  { exposure: "internal" },
);
