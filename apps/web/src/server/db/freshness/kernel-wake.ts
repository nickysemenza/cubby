/** The single pending future kernel wake (ADR 0029 section 7), as ISO-8601 UTC. */
export type KernelWakeMarker = { at: string; token?: string };

/**
 * An offer for `at` moves the pending wake when none is pending, the pending
 * one is due, or it is later than `at`. Repeating the winning offer with its
 * recovery token wins again, so a lost RPC response cannot drop its permit.
 */
export const kernelWakeOfferWins = (
  existing: KernelWakeMarker | undefined,
  offer: { at: string; token?: string },
  now: number,
): boolean =>
  !existing ||
  Date.parse(existing.at) <= now ||
  Date.parse(existing.at) > Date.parse(offer.at) ||
  (offer.token !== undefined && existing.token === offer.token);
