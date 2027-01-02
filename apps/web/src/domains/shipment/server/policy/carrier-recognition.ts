import type { EmailTrackingKeys } from "@cubby/schemas/email-fields";
import {
  ONTRAC_TRACKING_NUMBER_PATTERN,
  PREFIXED_CARRIER_TRACKING,
  USPS_INTERNATIONAL_TRACKING_PATTERN,
  USPS_TRACKING_NUMBER_PATTERN,
  UPS_TRACKING_NUMBER_PATTERN,
} from "@cubby/schemas/shipment-fields";

type Carrier = EmailTrackingKeys[number]["carrier"];

const UPS_NUMBER = UPS_TRACKING_NUMBER_PATTERN;
export const USPS_NUMBER = USPS_TRACKING_NUMBER_PATTERN;
const USPS_INTERNATIONAL = USPS_INTERNATIONAL_TRACKING_PATTERN;
const ONTRAC_NUMBER = ONTRAC_TRACKING_NUMBER_PATTERN;

const PREFIXED = PREFIXED_CARRIER_TRACKING.map((format) => ({
  ...format,
  exact: new RegExp(`^${format.pattern}$`, "u"),
}));

/** A carrier the number's own format proves, else null. */
export function carrierFromNumber(number: string): Carrier {
  if (UPS_NUMBER.test(number)) return "UPS";
  if (USPS_NUMBER.test(number) || USPS_INTERNATIONAL.test(number))
    return "USPS";
  if (ONTRAC_NUMBER.test(number)) return "OnTrac";
  return (
    PREFIXED.find((format) => !format.contextual && format.exact.test(number))
      ?.carrier ?? null
  );
}
