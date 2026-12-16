import { IconContext } from "@phosphor-icons/react/dist/lib/context";
import {
  createElement,
  type ComponentPropsWithoutRef,
  type ComponentType,
  type ReactNode,
  type Ref,
} from "react";

/**
 * Cubby's icon contract. Call sites import a semantic icon module
 * (`~/ui/icons/<name>.gen`, generated from `packages/schemas/src/values/icons.ts`) and
 * type icon slots with `Icon`; only this file and the generated modules know
 * the glyph library.
 *
 * The weights match `PHOSPHOR_WEIGHTS` in `apps/web/vite.config.ts`, which
 * strips every other weight from the bundle.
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

const ICON_DEFAULTS = { size: 24, weight: "regular" } as const;

/** Default size and weight for every icon below it. */
export function IconProvider({ children }: { children: ReactNode }) {
  return createElement(
    IconContext.Provider,
    { value: ICON_DEFAULTS },
    children,
  );
}
