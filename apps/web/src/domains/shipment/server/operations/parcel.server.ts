import { parseShortcodeFor } from "@cubby/schemas/identifiers";

import { isDirectMemberSession } from "~/domains/ledger-party/server/repo/target-member";
import { parcelContract } from "~/domains/shipment/parcel.contract";
import { createAppError } from "~/server/errors/app-error";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import { shipmentIdForShortcode } from "../repo/tracking-links";
import { shipmentTrackingRegistrations } from "../repo/tracking-registrations";
import {
  connectParcel,
  disconnectParcel,
  memberParcelAccount,
  memberParcelStatus,
  parcelAccount,
  parcelSummaryOut,
  setParcelHouseholdDefault,
} from "./parcel-account";
import {
  parcelMemberForShortcode,
  registerShipmentWithParcel,
  runParcelSync,
} from "./parcel-sync";

export const parcelHandlers = implementOperationDomain(parcelContract, {
  status: async (context, input) => {
    const { party, account } = await memberParcelAccount(
      context,
      input?.ledgerPartyId,
    );
    return memberParcelStatus(context.db, account, party.id);
  },
  connect: async (context, input) => {
    const { party, account } = await memberParcelAccount(
      context,
      input.ledgerPartyId,
    );
    return connectParcel(context.db, {
      ledgerPartyId: party.id,
      account,
      connect: input,
    });
  },
  setHouseholdDefault: async (
    context,
    { isHouseholdDefault, ledgerPartyId },
  ) => {
    const { party, account } = await memberParcelAccount(
      context,
      ledgerPartyId,
    );
    return setParcelHouseholdDefault(context.db, {
      ledgerPartyId: party.id,
      account,
      isHouseholdDefault,
    });
  },
  syncNow: async (context, input) => {
    const { party, account } = await memberParcelAccount(context);
    // An operator command names the member whose account tracks the Shipment.
    const member = input.ledgerPartyId
      ? await parcelMemberForShortcode(context.db, input.ledgerPartyId)
      : { id: party.id, shortcode: party.shortcode };
    if (!member)
      throw createAppError(
        "HOUSEHOLD_MEMBER_REQUIRED",
        `Member ${input.ledgerPartyId} not found.`,
      );
    const target = member.id === party.id ? account : parcelAccount(member.id);
    const state = await target?.getAccountState();
    if (!target || !state || state.provider !== "parcel" || !state.connected)
      throw createAppError(
        "PARCEL_NOT_CONNECTED",
        member.id === party.id
          ? "Connect Parcel before starting a sync."
          : `Member ${member.shortcode} has no Parcel account connected.`,
      );
    const [summary] = await runParcelSync(context.db, "manual", {
      ledgerPartyId: member.id,
    });
    const returnTargetStatus =
      member.id === party.id || isDirectMemberSession(context);
    return {
      summary: summary
        ? parcelSummaryOut(
            summary,
            parseShortcodeFor("ledgerParty", member.shortcode),
          )
        : null,
      status: returnTargetStatus
        ? await memberParcelStatus(context.db, target, member.id)
        : await memberParcelStatus(context.db, account, party.id),
    };
  },
  clearRateLimit: async (context, input) => {
    const { party, account } = await memberParcelAccount(
      context,
      input?.ledgerPartyId,
    );
    // The account object clears the gate and the cap pause in one transaction.
    await account.clearRateLimit();
    return memberParcelStatus(context.db, account, party.id);
  },
  disconnect: async (context, input) => {
    const { party, account } = await memberParcelAccount(
      context,
      input?.ledgerPartyId,
    );
    return disconnectParcel(context.db, { ledgerPartyId: party.id, account });
  },
  registerShipment: async (context, { shipmentId }) => {
    const id = await shipmentIdForShortcode(context.db, shipmentId);
    if (!id)
      throw createAppError(
        "SHIPMENT_NOT_FOUND",
        `Shipment ${shipmentId} not found.`,
      );
    const outcome = await registerShipmentWithParcel(context.db, id);
    const registrations = await shipmentTrackingRegistrations(context.db, id);
    return {
      ...outcome,
      registration:
        registrations.find((row) => row.provider === "parcel") ?? null,
    };
  },
});
