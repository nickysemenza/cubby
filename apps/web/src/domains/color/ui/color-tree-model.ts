import type { ColorTreeOut } from "@cubby/schemas/color";
import {
  productColorFamily,
  type ProductColorFamily,
} from "@cubby/schemas/product-color";
import { z } from "zod";

export type TreeWord = ColorTreeOut["words"][number];
export type TreeColor = ColorTreeOut["colors"][number];

/** The chart's family filter: one family, every family, or names without one. */
export const familyChoice = z.union([
  productColorFamily,
  z.enum(["All", "None"]),
]);
export type FamilyChoice = z.infer<typeof familyChoice>;

type TreeBranch = {
  /** First of this branch's rows, counted from the top of its family. */
  row: number;
  /** Rows it spans; one per brand color, or one for a word on its own. */
  rows: number;
} & (
  | { kind: "word"; word: TreeWord; colors: TreeColor[] }
  | { kind: "color"; color: TreeColor }
);

export interface FamilyTree {
  family: ProductColorFamily | null;
  hex: string | null;
  count: number;
  rows: number;
  branches: TreeBranch[];
}

const mainFamily = (item: TreeWord | TreeColor) =>
  item.shade.families[0] ?? null;

/** Without a choice the chart opens on the family with the most products. */
export function defaultFamily(tree: ColorTreeOut): FamilyChoice {
  const [first, ...rest] = tree.families;
  if (!first) return "All";
  const top = rest.reduce(
    (best, family) => (family.count > best.count ? family : best),
    first,
  );
  return top.count > 0 ? top.family : "All";
}

/**
 * One family as rows, a row per color: shared words first with the brands that
 * have their own version, then names that hang straight from the family. A brand
 * color that disagrees with its word about the family leaves the word.
 */
function familyTree(
  tree: ColorTreeOut,
  family: ProductColorFamily | null,
  belongs: (item: TreeWord | TreeColor) => boolean,
): FamilyTree {
  const words = tree.words.filter(belongs);
  const wordIds = new Set<string>(words.map((word) => word.id));
  const byWord = new Map<string, TreeColor[]>();
  const direct: TreeColor[] = [];
  for (const color of tree.colors) {
    if (!belongs(color)) continue;
    const { wordId } = color;
    if (!wordId || !wordIds.has(wordId)) direct.push(color);
    else byWord.set(wordId, [...(byWord.get(wordId) ?? []), color]);
  }
  let row = 0;
  const branches: TreeBranch[] = [];
  for (const word of words) {
    const colors = byWord.get(word.id) ?? [];
    const [only] = colors;
    // With no brand's own shade beside it, the word is the color.
    if (only && colors.length === 1 && !only.brand) {
      branches.push({ kind: "color", color: only, row, rows: 1 });
      row += 1;
      continue;
    }
    const rows = Math.max(1, colors.length);
    branches.push({ kind: "word", word, colors, row, rows });
    row += rows;
  }
  for (const color of direct) {
    branches.push({ kind: "color", color, row, rows: 1 });
    row += 1;
  }
  const fact = tree.families.find((entry) => entry.family === family);
  return {
    family,
    hex: fact?.hex ?? null,
    count:
      fact?.count ??
      tree.colors
        .filter(belongs)
        .reduce((sum, color) => sum + color.productCount, 0),
    rows: row,
    branches,
  };
}

/** Every family that has a color, then the names without one. */
function allFamilies(tree: ColorTreeOut): FamilyTree[] {
  return [...tree.families.map(({ family }) => family), null]
    .map((family) =>
      familyTree(tree, family, (item) => mainFamily(item) === family),
    )
    .filter(({ rows }) => rows > 0);
}

/** The families a choice draws. One family also lists its two-color names. */
export function chosenFamilies(
  tree: ColorTreeOut,
  choice: FamilyChoice,
): FamilyTree[] {
  if (choice === "All") return allFamilies(tree);
  const family = choice === "None" ? null : choice;
  const chosen = familyTree(tree, family, (item) =>
    family ? item.shade.families.includes(family) : mainFamily(item) === null,
  );
  return chosen.rows > 0 ? [chosen] : [];
}

/** Rows tall enough that a centered parent would start out of sight. */
const CENTERED_ROWS = 6;

/** The row a parent sits on: centered on a short branch, atop a long one. */
export const parentRow = (rows: number): number =>
  rows > CENTERED_ROWS ? 0 : (rows - 1) / 2;
