/**
 * The oldest Apple build allowed to write through the shared operation route;
 * older builds get HTTP 426. Raise it only when an older build's writes would
 * be unsafe; a changed read or wire shape alone does not require it.
 *
 * Dispatch TestFlight on main and confirm compatible builds are available
 * on iOS and macOS before raising the minimum in a separate change.
 */
export const APPLE_CLIENT_MINIMUM_VERSION = "2.72.0";

/**
 * The marketing version TestFlight builds carry; each upload gets a new build
 * number, so a routine release needs no change here. Must not be older than
 * {@link APPLE_CLIENT_MINIMUM_VERSION}.
 */
export const APPLE_MARKETING_VERSION = "2.72.0";
