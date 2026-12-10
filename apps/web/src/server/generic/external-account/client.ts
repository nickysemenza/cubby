import { getExternalAccountNamespace } from "~/server/cf-env";

import {
  EXTERNAL_ACCOUNT_LOCATION_HINT,
  type ExternalAccountProvider,
} from "./rpc";

/** The object name for one member's provider account. */
export const externalAccountName = (
  provider: ExternalAccountProvider,
  ledgerPartyId: string,
) => `${provider}:${ledgerPartyId}`;

type ExternalAccountNamespace = NonNullable<
  ReturnType<typeof getExternalAccountNamespace>
>;

/**
 * The member's provider account object, or null where the binding is absent
 * (unit tests). Shop and Parcel accounts are separate objects per member.
 */
export function externalAccountStub(
  provider: ExternalAccountProvider,
  ledgerPartyId: string,
  namespace:
    | ExternalAccountNamespace
    | undefined = getExternalAccountNamespace(),
) {
  return (
    namespace?.getByName(externalAccountName(provider, ledgerPartyId), {
      locationHint: EXTERNAL_ACCOUNT_LOCATION_HINT,
    }) ?? null
  );
}
