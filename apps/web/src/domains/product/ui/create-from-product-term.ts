import { fieldValueOf } from "@cubby/schemas/field-envelope";
import type { ProductShortcode } from "@cubby/schemas/identifiers";
import { upc as upcSchema } from "@cubby/schemas/values/upc";
import type { QueryClient } from "@tanstack/react-query";

import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { product } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { toastMutationWarnings } from "~/lib/recompute-summary";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { showErrorToast } from "~/ui/primitives/error-details";

/** Only a barcode runs the lookup. A name still opens the ordinary create dialog. */
export async function createFromProductTerm(
  client: QueryClient,
  fallbackCreate: (name: string) => Promise<ComboboxItem<ProductShortcode>>,
  term: string,
): Promise<ComboboxItem<ProductShortcode>> {
  const trimmed = term.trim();
  const parsed = upcSchema.safeParse(trimmed);
  if (!parsed.success) return fallbackCreate(trimmed);
  try {
    const mutation = client.getMutationCache().build(
      client,
      product.findOrCreateByUPC.mutationOptions({
        onSuccess: () => {
          void invalidateOperationTags(client, ripple.productLookup);
        },
      }),
    );
    const { product: match, sideEffects } = await mutation.execute({
      upc: parsed.data,
    });
    toastMutationWarnings(sideEffects);
    const brandName = fieldValueOf(match.fields.brandName);
    return {
      id: match.id,
      name: brandName ? `${match.name} (${brandName})` : match.name,
    };
  } catch (error) {
    showErrorToast(error, "UPC lookup failed");
    throw error;
  }
}
