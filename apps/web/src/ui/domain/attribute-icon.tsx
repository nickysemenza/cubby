import type { AttributeSection } from "@cubby/schemas/entity-projection-types";
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import { cn } from "cn";
import { useSyncExternalStore } from "react";

import type { Icon } from "~/ui/icon";
import { TextIcon } from "~/ui/icons/text.gen";

/**
 * Attribute glyphs by cross-platform icon name
 * (`packages/schemas/src/values/icons.ts`). Shared UI stays independent of
 * entity code, so the entity layer seeds it: `~/entity/metadata-loader`
 * registers the eager core and entity glyphs on import, and each entity's
 * metadata admission adds its own leaves (`attribute-icon-data.<entity>.gen`).
 */
const registry = new Map<string, Icon>();
let version = 0;
const listeners = new Set<() => void>();

/** Admits an entity's attribute glyphs; already-known names are kept. */
export function registerAttributeIcons(
  icons: Readonly<Record<string, Icon>>,
): void {
  let added = false;
  for (const [name, icon] of Object.entries(icons)) {
    if (registry.has(name)) continue;
    registry.set(name, icon);
    added = true;
  }
  if (!added) return;
  version += 1;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const snapshot = () => version;

/** The registered glyph for a name, else null. */
const attributeIconFor = (name: CrossPlatformIconName): Icon | null =>
  registry.get(name) ?? null;

/**
 * A field's muted, decorative attribute glyph. An unregistered name draws
 * the text glyph rather than nothing, so labels stay aligned.
 */
export function AttributeIcon({
  name,
  className,
}: {
  /** The attribute's icon; a name no module registered draws the text glyph. */
  name: CrossPlatformIconName;
  className?: string;
}) {
  useSyncExternalStore(subscribe, snapshot, snapshot);
  const Glyph = attributeIconFor(name) ?? TextIcon;
  return (
    // oxlint-disable-next-line react/static-components -- resolves a stable component from a module-level registry
    <Glyph
      aria-hidden="true"
      data-attribute-icon={name}
      className={cn("size-3.5 shrink-0 text-muted-foreground", className)}
    />
  );
}

const SECTION_ORDER = [
  { key: "core", label: "Core" },
  { key: "related", label: "Related records" },
  { key: "dates", label: "Dates" },
  { key: "quality", label: "Quality & diagnostics" },
] as const satisfies readonly { key: AttributeSection; label: string }[];

/** Long attribute menus split into sections; short ones stay one list. */
export const ATTRIBUTE_SECTION_THRESHOLD = 8;

/**
 * Attribute choices in menu sections (Core, Related records, Dates, Quality
 * & diagnostics), empty sections omitted, declaration order kept within each.
 */
export function attributeSections<T extends { section: AttributeSection }>(
  items: readonly T[],
): { key: AttributeSection; label: string; items: T[] }[] {
  return SECTION_ORDER.map(({ key, label }) => ({
    key,
    label,
    items: items.filter((item) => item.section === key),
  })).filter((section) => section.items.length > 0);
}
