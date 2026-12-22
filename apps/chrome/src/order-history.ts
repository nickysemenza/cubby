export type TrackingOriginChoice = "on" | "off" | undefined;

/**
 * Truth table for tracking-origin enablement across rollback and re-enroll:
 * - `"off"` -> always disabled (browser-wide opt-out wins).
 * - `"on"` -> when a grant-scoped legacy list exists, honor rollback removal
 *   from `trackingOrigins:<grant>`; otherwise keep the explicit opt-in on
 *   across grant rotation.
 * - `undefined` -> enabled if present in the legacy list or automatic defaults.
 */
export function resolveTrackingOriginEnabled(input: {
  origin: string;
  choice: TrackingOriginChoice;
  hasLegacyList: boolean;
  inLegacyList: boolean;
  inAutomatic: boolean;
}): boolean {
  if (input.choice === "off") return false;
  if (input.choice === "on") {
    return input.hasLegacyList ? input.inLegacyList : true;
  }
  return input.inLegacyList || input.inAutomatic;
}
