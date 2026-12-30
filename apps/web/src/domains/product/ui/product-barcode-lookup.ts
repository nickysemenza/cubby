import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import type { FieldValues, UseFormReturn } from "react-hook-form";

import { upc as upcLookup } from "~/integrations/tanstack-query/generated/domains/upc.gen";
import { barcodeForLookup } from "~/lib/barcode";

import type { useProductBrandIngress } from "./use-product-brand-ingress";

/**
 * Ask the provider about a barcode and fill the Product draft from its answer,
 * resolving its Brand claim to a Vendor reference. `keepExisting` fills only
 * blank fields this form edits, so a saved or typed value is never replaced.
 */
export async function applyBarcodeLookup({
  form,
  brands,
  barcode,
  keepExisting,
}: {
  form: UseFormReturn<FieldValues>;
  brands: ReturnType<typeof useProductBrandIngress>;
  barcode: string;
  keepExisting: boolean;
}) {
  const result = await upcLookup.lookup.call({
    upc: barcodeForLookup(barcode),
  });
  if (!result) return null;
  const filled: string[] = [];
  // Read when the answer arrives: the person may have typed while waiting.
  const open = (key: string) => {
    const values = form.getValues();
    return (
      !keepExisting ||
      (key in values && (values[key] == null || values[key] === ""))
    );
  };
  const fill = (key: string, label: string, value: string | number) => {
    form.setValue(key, value, { shouldDirty: true });
    filled.push(label);
  };
  if (result.name && open("name")) fill("name", "name", result.name);
  if (result.priceDollars !== null && open("price"))
    fill("price", "price", result.priceDollars);
  let brandError: string | null = null;
  if (open("brandId")) {
    try {
      const brandId = await brands.resolve(result.brand ?? result.manufacturer);
      if (brandId && open("brandId")) fill("brandId", "brand", brandId);
    } catch (error) {
      brandError = getErrorMessage(error);
    }
  }
  return { result, filled, brandError };
}
