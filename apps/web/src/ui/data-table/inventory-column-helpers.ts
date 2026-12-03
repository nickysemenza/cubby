import type { EntityFieldEnvelopeRead } from "@cubby/schemas/entity-field-envelopes";

import type { InlineRefLinkProps } from "~/entity/components/ref-link/inline";

export type InventoryEntryBase = {
  id: string;
  fields: Pick<
    EntityFieldEnvelopeRead<"inventory", "list">["fields"],
    "amount"
  >;
};
export type InventoryRelatedEntity =
  | {
      entity: "location";
      data: Extract<InlineRefLinkProps, { entity: "location" }>["data"];
    }
  | {
      entity: "product";
      data: Extract<InlineRefLinkProps, { entity: "product" }>["data"];
    };
