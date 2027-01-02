import type { ComponentPropsWithoutRef, ComponentType, Ref } from "react";

/**
 * Cubby's icon contract. Call sites import a semantic icon module
 * (`~/ui/icons/<name>.gen`, generated from `packages/schemas/src/values/icons.ts`)
 * and type icon slots with `Icon`; only this file and the generated modules
 * know how SVG glyphs are rendered.
 */
export type IconWeight = "regular" | "bold" | "fill";

export type IconProps = ComponentPropsWithoutRef<"svg"> & {
  ref?: Ref<SVGSVGElement>;
  size?: number | string;
  weight?: IconWeight;
  color?: string;
  mirrored?: boolean;
};

export type Icon = ComponentType<IconProps>;

/** Shared SVG attributes for build-time Iconify icon components. */
export function iconSvgProps(
  viewBox: string,
  { size = 24, color, mirrored, style, ...props }: Omit<IconProps, "weight">,
): ComponentPropsWithoutRef<"svg"> & { ref?: Ref<SVGSVGElement> } {
  const mergedStyle =
    mirrored || color !== undefined
      ? {
          ...(color !== undefined ? { color } : undefined),
          ...(mirrored ? { transform: "scaleX(-1)" } : undefined),
          ...style,
        }
      : style;
  const hasAccessibleName =
    props["aria-label"] !== undefined || props["aria-labelledby"] !== undefined;
  const a11yProps = hasAccessibleName
    ? { role: props.role ?? "img" }
    : { "aria-hidden": props["aria-hidden"] ?? true };
  return {
    xmlns: "http://www.w3.org/2000/svg",
    viewBox,
    width: size,
    height: size,
    fill: color ?? "currentColor",
    ...(mergedStyle !== undefined ? { style: mergedStyle } : undefined),
    ...props,
    ...a11yProps,
  };
}
