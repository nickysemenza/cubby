import { productQuantityUnits } from "@cubby/schemas/expense-fields";
import { uniq } from "es-toolkit";

import { formatUnits, MINUS } from "~/lib/number-format";
import {
  proposeSizesFromTitles,
  type TitleSizeProposal,
} from "~/server/lib/title-unit-size";
import { wasm } from "~/server/wasm";

type Weight = { value: number; unit: string };

/** One purchase or exit line of a Product, signed by its direction. */
export interface QuantityLine {
  name: string | null;
  /** Null when the record states no quantity. */
  quantity: number | null;
  /** A weight unit; null when the quantity counts packs. */
  unit: string | null;
}

export type PackSizes = ReadonlyMap<string, TitleSizeProposal | null>;

export const EACH_UNIT = "each";

export const weightText = ({ value, unit }: Weight): string =>
  `${formatUnits(value)} ${unit}`;

/** Pack sizes stated by the counted lines' own names, read in one WASM call. */
export function packSizesFromLines(lines: Iterable<QuantityLine>): PackSizes {
  const names = uniq(
    Array.from(lines).flatMap(({ name, quantity, unit }) =>
      name && quantity && unit === null ? [name] : [],
    ),
  );
  if (names.length === 0) return new Map();
  const sizes = proposeSizesFromTitles(names);
  return new Map(names.map((name, index) => [name, sizes[index] ?? null]));
}

const pounds = ({ value, unit }: Weight): number | null => {
  if (value === 0) return 0;
  const mass = wasm.mass_to_lb(Math.abs(value), unit);
  return mass === undefined ? null : Math.sign(value) * mass;
};

/** Add weights in `unit`; null when any part is not a weight. */
function sumWeights(parts: readonly Weight[], unit: string): Weight | null {
  if (parts.every((part) => part.unit === unit))
    return { value: parts.reduce((sum, { value }) => sum + value, 0), unit };
  const perUnit = pounds({ value: 1, unit });
  if (!perUnit) return null;
  let total = 0;
  for (const part of parts) {
    const mass = pounds(part);
    if (mass === null) return null;
    total += mass;
  }
  return { value: total / perUnit, unit };
}

/**
 * How much of a Product its records add up to.
 *
 * Pack sizes vary between purchases of one Product, so a pack's weight comes
 * only from that purchase's own name, never from the Product's unit mapping.
 * One counted line without a size leaves the whole total unstated.
 *
 * - packs only: `3 (6 oz)`, or `3` when a size is missing
 * - packs and weight: `3.92 oz`, or `7 + 2.15 lb` when a size is missing
 * - weight only: `0.07 lb`
 */
export function quantityLabel({
  units,
  lines,
  sizes,
  complete,
  countText = formatUnits,
}: {
  /** Net packs, including any that came in kits. */
  units: number;
  /** The Product's own lines, oldest first. */
  lines: readonly QuantityLine[];
  sizes: PackSizes;
  /** False when other lines, such as a kit's, also contribute. */
  complete: boolean;
  countText?: (units: number) => string;
}): string {
  const weighed: Weight[] = [];
  const packs: Weight[] = [];
  let sized = complete;
  let counted = units !== 0;
  for (const { name, quantity, unit } of lines) {
    if (quantity === null) {
      sized = false;
    } else if (unit !== null) {
      weighed.push({ value: quantity, unit });
    } else if (quantity !== 0) {
      counted = true;
      const size = name ? sizes.get(name)?.amount : undefined;
      if (size) packs.push({ value: quantity * size.value, unit: size.unit });
      else sized = false;
    }
  }

  const firstWeighed = weighed[0];
  const measured = firstWeighed
    ? sumWeights(
        weighed,
        weighed.every(({ unit }) => unit === firstWeighed.unit)
          ? firstWeighed.unit
          : productQuantityUnits.pound,
      )
    : null;
  if (measured && !counted) return weightText(measured);

  const firstPack = packs[0];
  const total =
    sized && firstPack
      ? sumWeights([...packs, ...weighed], firstPack.unit)
      : null;
  // A volume is not a weight, even when every pack states the same one.
  const weight =
    total && total.value > 0 && pounds(total) !== null
      ? weightText(total)
      : null;
  const count = countText(units);
  if (!measured) return weight && units > 0 ? `${count} (${weight})` : count;
  return (
    weight ??
    `${count} ${measured.value < 0 ? MINUS : "+"} ${weightText({ ...measured, value: Math.abs(measured.value) })}`
  );
}

/** Stock as recorded: `2`, `1 oz`, or `1 + 1 oz`. Null when nothing is recorded. */
export function onHandLabel(
  entries: readonly { amount: Weight }[],
  locationCount: number,
): string | null {
  if (entries.length === 0 && locationCount === 0) return null;
  const byUnit = new Map<string, number>();
  if (locationCount > 0) byUnit.set(EACH_UNIT, locationCount);
  for (const { amount } of entries)
    byUnit.set(amount.unit, (byUnit.get(amount.unit) ?? 0) + amount.value);
  const each = byUnit.get(EACH_UNIT);
  byUnit.delete(EACH_UNIT);
  return [
    ...(each === undefined ? [] : [formatUnits(each)]),
    ...Array.from(byUnit, ([unit, value]) => weightText({ value, unit })),
  ].join(" + ");
}
