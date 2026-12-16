import type { Icon } from "~/ui/icon";
import { CookbookIcon } from "~/ui/icons/cookbook.gen";
import { FoodIcon } from "~/ui/icons/food.gen";
import { PersonIcon } from "~/ui/icons/person.gen";
import { ProductCategoryIcon } from "~/ui/icons/product-category.gen";

/**
 * Known tag prefixes with their display info
 * Tags can be:
 * - Prefixed: "cuisine:thai", "author:kenji", "cookbook:ottolenghi"
 * - Plain: "quick", "kid-approved", "make-ahead"
 */
type TagPrefix = "cuisine" | "author" | "cookbook" | "none";
interface ParsedTag {
  prefix: TagPrefix;
  value: string;
}

/**
 * Extract prefix and value from a tag string
 * "cuisine:thai" -> { prefix: "cuisine", value: "thai" }
 * "quick" -> { prefix: "none", value: "quick" }
 */
export function parseTag(tag: string): ParsedTag {
  const colonIndex = tag.indexOf(":");
  if (colonIndex === -1) {
    return { prefix: "none", value: tag };
  }

  const prefix = tag.slice(0, colonIndex).toLowerCase();
  const value = tag.slice(colonIndex + 1);

  if (isKnownPrefix(prefix)) {
    return { prefix, value };
  }

  return { prefix: "none", value: tag };
}

function isKnownPrefix(prefix: string): prefix is TagPrefix {
  return ["cuisine", "author", "cookbook"].includes(prefix);
}

/**
 * Color palette for tag prefixes, mapped onto Porcelain semantic tokens
 * (styles.css) rather than raw HSL so tags track the design system:
 * cuisine→warning, author→primary, cookbook→finance-domain magenta,
 * plain→graphite-secondary. Returned as
 * `var(--token)` strings for use in inline `color` / `borderColor`.
 */
const tagPrefixColors = {
  cuisine: "var(--warning)",
  author: "var(--primary)",
  cookbook: "var(--plum)",
  none: "var(--slate)",
} satisfies Record<TagPrefix, string>;

/**
 * Get the color for a tag prefix
 */
export const getTagColor = (prefix: TagPrefix): string =>
  tagPrefixColors[prefix];

/**
 * Faint background tint for a tag chip — the prefix color mixed down over the
 * surface via color-mix. (The previous `${color}15` alpha-concat produced
 * invalid CSS for both hsl() and var() values, so the tint never rendered.)
 */
export const getTagTint = (prefix: TagPrefix): string =>
  `color-mix(in oklch, ${tagPrefixColors[prefix]} 12%, transparent)`;

/**
 * Get the icon component for a tag prefix
 */
export const getTagIcon = (prefix: TagPrefix): Icon => {
  switch (prefix) {
    case "cuisine":
      return FoodIcon;
    case "author":
      return PersonIcon;
    case "cookbook":
      return CookbookIcon;
    case "none":
      return ProductCategoryIcon;
  }
};

/**
 * Get display label for a tag (removes prefix if present)
 */
export const getTagDisplayLabel = (tag: string): string => {
  const { value } = parseTag(tag);
  return value;
};

/**
 * Known prefixes for autocomplete suggestions
 */
export const TAG_PREFIXES: TagPrefix[] = ["cuisine", "author", "cookbook"];
