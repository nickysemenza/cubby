import {
  getCronGateStub,
  readCronGateSetting,
  writeCronGateSetting,
} from "~/server/machinery/cron-gate/client";

const KEY = "parcelHouseholdDefaultPartyId";

/**
 * The one member whose Parcel account registers Shipments that have no
 * purchaser account of their own. The household singleton (`CronGateDO`)
 * holds it, so two members' account objects never race over a flag each.
 */
export type ParcelHouseholdDefault = {
  get(): Promise<string | null>;
  set(ledgerPartyId: string): Promise<void>;
  /** Clears the default only while it is still this member. */
  clearIf(ledgerPartyId: string): Promise<void>;
};

export const cronGateParcelHouseholdDefault: ParcelHouseholdDefault = {
  get: () => readCronGateSetting(getCronGateStub(), KEY),
  set: async (ledgerPartyId) => {
    await writeCronGateSetting(getCronGateStub(), KEY, ledgerPartyId);
  },
  clearIf: async (ledgerPartyId) => {
    await writeCronGateSetting(getCronGateStub(), KEY, null, {
      ifCurrent: ledgerPartyId,
    });
  },
};
