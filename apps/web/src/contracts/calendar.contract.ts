import {
  calendarCredentialOut,
  clearCalendarUncertainWriteInput,
  calendarFeedOut,
  calendarFeedInspectionOut,
  calendarRangeInput,
  calendarWindowInput,
  calendarRangeOut,
  calendarScheduleOut,
  calendarRevokeCredentialOut,
  calendarRotateCredentialOut,
  calendarRotateFeedOut,
} from "@cubby/schemas/calendar";
import { plantingFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/planting";
import { taskFieldEnvelopeSchemas } from "@cubby/schemas/compiler/generated/entity-field-envelopes/task";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

export const calendarContract = defineContract(
  "calendar",
  {
    range: query({
      native: true,
      exposure: "capability",
      description:
        "Read the unified household calendar window (meals, tasks, spending, projects, garden plantings, and shipment deliveries/ETAs) with per-day summaries. Supports optional kinds/kindsExclude and members/membersExclude (household member LPY- shortcodes plus 'shared').",
      // Clients use entity.list for per-source filters; the public/MCP wire
      // carries the bounded calendar window, kinds, and member filters.
      operationWire: { input: calendarWindowInput, output: calendarRangeOut },
      input: calendarRangeInput,
      output: calendarRangeOut,
    }),
    schedule: query({
      exposure: "capability",
      description:
        "Read dated and undated tasks and garden plantings for the schedule timeline over a calendar window.",
      operationWire: {
        input: calendarWindowInput,
        output: calendarScheduleOut.extend({
          tasks: z.array(taskFieldEnvelopeSchemas.detail),
          plantings: z.array(plantingFieldEnvelopeSchemas.detail),
        }),
      },
      input: calendarRangeInput,
      output: calendarScheduleOut.extend({
        tasks: z.array(taskFieldEnvelopeSchemas.detail),
        plantings: z.array(plantingFieldEnvelopeSchemas.detail),
      }),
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
      input: z.undefined(),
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
    rotateFeed: mutation({
      input: z.undefined(),
      output: calendarRotateFeedOut,
      invalidates: ["calendarFeed"],
    }),
    rotateCredential: mutation({
      input: z.undefined(),
      output: calendarRotateCredentialOut,
      invalidates: ["calendarCredential"],
    }),
    revokeCredential: mutation({
      input: z.undefined(),
      output: calendarRevokeCredentialOut,
      invalidates: ["calendarCredential"],
    }),
  },
  { exposure: "internal" },
);
