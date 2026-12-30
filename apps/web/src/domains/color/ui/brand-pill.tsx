import type { ProductColorOut } from "@cubby/schemas/color";
import { type SyntheticEvent, useCallback, useState } from "react";

import { EntityPill } from "~/entity/components/entity-pill";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { MonogramTile } from "~/ui/domain/icon-tile";

export type ColorBrand = NonNullable<ProductColorOut["brand"]>;

/** Past this ratio a logo is a strip of unreadable lettering at pill size. */
const WIDE_LOGO = 2;

/**
 * A brand as the shared vendor pill. Its name always shows; a brand without a
 * logo, or with a wide wordmark, leads with its initials.
 */
export function BrandPill({
  brand,
  link = false,
}: {
  brand: ColorBrand;
  link?: boolean;
}) {
  const url = brand.displayImage?.url;
  const [wideUrl, setWideUrl] = useState<string>();
  const measure = useCallback(
    (image: HTMLImageElement) => {
      if (image.naturalWidth > image.naturalHeight * WIDE_LOGO) setWideUrl(url);
    },
    [url],
  );
  const measureCached = useCallback(
    (host: HTMLSpanElement | null) => {
      const image = host?.querySelector("img");
      if (image?.complete) measure(image);
    },
    [measure],
  );
  const props = {
    entity: "vendor" as const,
    id: brand.id,
    name: brand.name,
    displayImage: wideUrl && wideUrl === url ? null : brand.displayImage,
    fallback: (
      <MonogramTile
        label={brand.name}
        className="size-full rounded-chip border-0 bg-fill-3 text-2xs"
      />
    ),
  };
  return (
    <span
      ref={measureCached}
      className="flex max-w-full min-w-0"
      onLoadCapture={(event: SyntheticEvent) => {
        if (event.target instanceof HTMLImageElement) measure(event.target);
      }}
    >
      {link ? (
        <EntityRefLink {...props} />
      ) : (
        <EntityPill {...props} preview={false} />
      )}
    </span>
  );
}
