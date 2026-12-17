import type { ProductVariantComparison } from "@cubby/schemas/product-variant-comparison";

import {
  AttributeIcon,
  registerAttributeIcons,
} from "~/ui/domain/attribute-icon";
import { Facts } from "~/ui/domain/facts";
import { AppearanceIcon } from "~/ui/icons/appearance.gen";
import { LengthIcon } from "~/ui/icons/length.gen";
import { Disclosure } from "~/ui/surfaces/disclosure";

// Variant fact glyphs outside the eager core and entity sets.
registerAttributeIcons({ appearance: AppearanceIcon, length: LengthIcon });

/** Closed-choice relations plus the original source text, for human review. */
export function ProductVariantEvidence({
  comparison,
  firstLabel,
  secondLabel,
}: {
  comparison: ProductVariantComparison;
  firstLabel: string;
  secondLabel: string;
}) {
  return (
    <div className="min-w-0 text-xs">
      <Facts
        layout="inline"
        facts={(["color", "size"] as const).map((field) => {
          const relation = comparison[field].relation;
          return {
            label: field === "color" ? "Color" : "Size",
            icon: (
              <AttributeIcon
                name={field === "color" ? "appearance" : "length"}
              />
            ),
            tone: relation === "different" ? "warning" : undefined,
            value:
              relation === "same"
                ? "Titles agree"
                : relation === "different"
                  ? "Titles conflict — check evidence"
                  : "Unknown",
          };
        })}
      />
      <Disclosure summary="Original comparison text" className="mt-1">
        <p className="break-words">
          {firstLabel}: {comparison.evidence.firstTitle}
        </p>
        <p className="break-words">
          {secondLabel}: {comparison.evidence.secondTitle}
        </p>
      </Disclosure>
    </div>
  );
}
