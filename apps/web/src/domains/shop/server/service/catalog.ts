import { z } from "zod";

import { scrubRecord, scrubText } from "../policy/scrub";
import { ShopMcpClient } from "./mcp-client";

const optionalText = z.string().nullish();
const media = z
  .array(z.object({ type: z.string(), url: z.string() }))
  .nullish();
const product = z.object({
  title: z.string(),
  media,
  url: optionalText,
  variants: z.array(
    z.object({
      id: z.string(),
      title: optionalText,
      sku: optionalText,
      gtin: optionalText,
      barcode: optionalText,
      barcodes: z
        .array(z.object({ type: z.string(), value: z.string() }))
        .nullish(),
      url: optionalText,
      media,
      seller: z.object({ name: optionalText }).nullish(),
      price: z.object({ amount: z.int(), currency: z.string() }).nullish(),
      inputs: z
        .array(
          z.object({ id: z.string(), match: z.enum(["exact", "featured"]) }),
        )
        .optional(),
    }),
  ),
});
const catalog = z.object({ products: z.array(product) });

/**
 * The identifier as the catalog receives it (a public URL is scrubbed), so a
 * caller can match a variant's `inputs` back to what it asked for.
 */
export function catalogInputIdentifier(id: string) {
  if (!/^https?:/iu.test(id)) return id;
  const url = new URL(id);
  if (url.username || url.password)
    throw new Error("Use a public product URL without credentials.");
  return scrubText(id);
}

export async function lookupShopifyVariants(ids: string[]) {
  const identifiers = [...new Set(ids.map(catalogInputIdentifier))].slice(
    0,
    50,
  );
  if (!identifiers.length)
    throw new Error(
      "No Shopify variant, GTIN or public URL is recorded on this Product.",
    );
  const result = await new ShopMcpClient(null).lookupCatalog(identifiers);
  const { products } = catalog.parse(scrubRecord(result));
  return {
    variants: products.flatMap((item) =>
      item.variants.map((variant) => ({
        variantId: variant.id,
        title: item.title,
        vendor: variant.seller?.name ?? null,
        variantTitle: variant.title ?? null,
        sku: variant.sku ?? null,
        gtin:
          variant.barcodes?.find((code) =>
            /^(?:GTIN|UPC|EAN|JAN)$/iu.test(code.type),
          )?.value ??
          variant.gtin ??
          variant.barcode ??
          null,
        price: variant.price?.amount ?? null,
        currency: variant.price?.currency ?? null,
        imageUrls: [
          ...new Set(
            [...(variant.media ?? []), ...(item.media ?? [])]
              .filter(
                (media) =>
                  media.type === "image" &&
                  z.httpUrl().safeParse(media.url).success,
              )
              .map((media) => media.url),
          ),
        ],
        productUrl: variant.url ?? item.url ?? null,
        inputs: variant.inputs ?? [],
      })),
    ),
  };
}
