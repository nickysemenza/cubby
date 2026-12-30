import { type LocationType, locationType } from "@cubby/schemas/location";

import { getLocationGlyph, getLocationTypeColor } from "./location-type-theme";

/**
 * Enough of a location to draw it. `furniture` (a location that IS a Product)
 * takes its glyph from the SKU's category — see `getLocationGlyph`.
 */
interface LocationGlyphSource {
  type: LocationType | null;
  product: Parameters<typeof getLocationGlyph>[0]["product"];
}

interface LocationIconProps extends LocationGlyphSource {
  className?: string;
  size?: number;
  /** Apply the type-specific color */
  colored?: boolean;
}

export function LocationIcon({
  type,
  product,
  className,
  size = 16,
  colored,
}: LocationIconProps) {
  const IconComponent = getLocationGlyph({ type, product });
  return (
    // oxlint-disable-next-line react/static-components -- resolves a stable component from a module-level registry
    <IconComponent
      className={className}
      size={size}
      style={colored ? { color: getLocationTypeColor(type) } : undefined}
    />
  );
}

/**
 * Location type options with colored icons for dropdowns and the tint the
 * generic enum pill uses. The shared static
 * picker suppresses its fallback swatch when an option already has an icon.
 */
export const locationTypeOptionsWithTheme = locationType.options.map(
  (type) => ({
    value: type,
    label: type,
    color: getLocationTypeColor(type),
    icon: <LocationIcon type={type} product={null} size={14} colored />,
  }),
);
