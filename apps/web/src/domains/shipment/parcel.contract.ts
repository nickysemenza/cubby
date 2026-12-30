import { shortcodeSchema } from "@cubby/schemas/identifiers";
import {
  parcelConnectInput,
  parcelRegisterOutcome,
  parcelStatusOut,
  parcelSyncSummaryOut,
  shipmentTrackingRegistrationSummary,
} from "@cubby/schemas/parcel";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

const change = <Input extends z.ZodTypeAny>(input: Input, note: string) =>
  mutation({ input, output: parcelStatusOut, note });

const targetParcelMemberInput = z
  .strictObject({
    ledgerPartyId: shortcodeSchema("ledgerParty").optional(),
  })
  .optional();

/**
 * The calling member's Parcel (`parcelapp.net`) tracking account: connect a
 * key, pick the household default, sync, clear the gate, disconnect, and
 * register one Shipment. The API key goes in and never comes back out.
 */
export const parcelContract = defineContract(
  "parcel",
  {
    status: query({
      description:
        "Read a household member's Parcel connection (ledgerPartyId is optional and direct-session only; omitted defaults to the calling member): connected, household default, recent delivery count against the 200 cap, burst polling, rate-limit retryAfterMs, read/add quota use and last sync. Never returns the API key.",
      exposure: "capability",
      input: targetParcelMemberInput,
      output: parcelStatusOut,
      cache: { profile: "live-status" },
    }),
    connect: mutation({
      exposure: "internal",
      note: "Stores a member's Parcel API key after a live read check; credentials stay browser/system only",
      input: parcelConnectInput,
      output: parcelStatusOut,
    }),
    setHouseholdDefault: change(
      z.strictObject({
        isHouseholdDefault: z.boolean(),
        ledgerPartyId: shortcodeSchema("ledgerParty").optional(),
      }),
      "Member account preference in Account Settings; browser/native only",
    ),
    syncNow: mutation({
      exposure: "capability",
      openWorld: true,
      description:
        "Pull one member's recent Parcel deliveries into Shipment evidence now and auto-register eligible Shipments under that account. ledgerPartyId names the member whose account to sync (default: the calling member). Returns the sync summary and refreshed connection status (the target member's for direct household sessions; the calling member's otherwise).",
      command: {
        label: "Sync Parcel now",
        confirmation: null,
        success: "Parcel synced",
        affectedEntities: ["shipment"],
      },
      input: z.strictObject({
        ledgerPartyId: shortcodeSchema("ledgerParty").optional(),
      }),
      output: z.object({
        summary: parcelSyncSummaryOut.nullable(),
        status: parcelStatusOut,
      }),
      invalidates: ["shipment"],
    }),
    clearRateLimit: change(
      targetParcelMemberInput,
      "Settings shortcut to clear the member's Parcel gate and cap pause; MCP uses maintenance.clearProviderGate",
    ),
    disconnect: change(
      targetParcelMemberInput,
      "Member account disconnect; browser/native only",
    ),
    registerShipment: mutation({
      exposure: "capability",
      openWorld: true,
      description:
        "Register one undelivered Shipment's tracking number with Parcel now, under its purchaser's connected account or the household default. Amazon Logistics (amzlus) is never added. Returns what happened (registered, already_registered, ineligible, rejected, paused_cap, deferred or no_account) with its detail, and the Shipment's Parcel registration.",
      command: {
        label: "Register in Parcel",
        confirmation: null,
        success: "Registered with Parcel",
        affectedEntities: ["shipment"],
      },
      input: z.object({ shipmentId: shortcodeSchema("shipment") }),
      output: z.object({
        status: parcelRegisterOutcome,
        detail: z.string(),
        registration: shipmentTrackingRegistrationSummary.nullable(),
      }),
      invalidates: ["shipment"],
    }),
  },
  { exposure: "view", mcpToolGroup: "shipments" },
);
