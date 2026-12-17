import type {
  BrowserCommandObservation,
  PurchaseRepairRunInput,
} from "@cubby/schemas/browser-repair";
import { normalizeGtin } from "@cubby/schemas/external-id";
import type { ProductLabelNutrition } from "@cubby/schemas/nutrition";
import { z } from "zod";

const record = z.record(z.string(), z.unknown());
const printed = [
  ["calories", "kcal", "kcal"],
  ["proteinContent", "protein", "g"],
  ["carbohydrateContent", "carbs", "g"],
  ["fiberContent", "fiber", "g"],
  ["fatContent", "fat", "g"],
  ["saturatedFatContent", "saturated_fat", "g"],
  ["cholesterolContent", "cholesterol", "mg"],
  ["sodiumContent", "sodium", "mg"],
] as const;
const number = "(?:0|[1-9]\\d{0,5})(?:\\.\\d+)?";
function measure(raw: unknown, unit: string) {
  if (typeof raw !== "string") return;
  const match = new RegExp("^(" + number + ")\\s*" + unit + "$", "iu").exec(
    raw.trim(),
  );
  return match ? Number(match[1]) : undefined;
}
function barcode(node: Record<string, unknown>) {
  const ids = new Set<string>();
  for (const key of ["gtin", "gtin8", "gtin12", "gtin13", "gtin14"]) {
    const value = node[key];
    if (value === undefined) continue;
    if (
      typeof value !== "string" ||
      (key !== "gtin" && value.length !== Number(key.slice(4)))
    )
      return;
    const code = normalizeGtin(value);
    if (!code) return;
    ids.add(code);
  }
  if (ids.size === 1) return [...ids][0];
}
const sensitive =
  /[@:/\\<>]|\d{6}|\b(?:account|email|phone|token|address|password|customer|shipping|billing)\b/iu;
function details(node: Record<string, unknown>) {
  const gtin = barcode(node);
  const panel = record.safeParse(node.nutrition).data;
  if (
    !gtin ||
    !panel ||
    node.hasVariant ||
    node.isVariantOf ||
    typeof node.name !== "string" ||
    !node.name.trim() ||
    sensitive.test(node.name) ||
    node.name.length > 180
  )
    return;
  const servingGrams = measure(panel.servingSize, "g");
  if (!servingGrams) return;
  const nutrients: ProductLabelNutrition["nutrients"] = {};
  for (const [field, key, unit] of printed) {
    const amount = measure(panel[field], unit);
    if (amount !== undefined) nutrients[key] = amount;
  }
  if (!Object.keys(nutrients).length) return;
  const ingredients =
    typeof node.ingredients === "string" &&
    node.ingredients.length <= 500 &&
    !sensitive.test(node.ingredients)
      ? node.ingredients.trim()
      : undefined;
  const weight =
    typeof node.weight === "string"
      ? new RegExp("^(" + number + ")\\s*(g|kg|lb|oz)$", "iu").exec(
          node.weight.trim(),
        )
      : null;
  return {
    gtin,
    variant: node.name.trim(),
    ingredients,
    packageWeight: weight && Number(weight[1]) > 0 ? weight[0] : undefined,
    servingGrams,
    nutrients,
  };
}

// Never assemble a label across graph nodes or use a neighbouring variant's barcode.
export function capturedLabel(items: readonly unknown[]) {
  const products: Record<string, unknown>[] = [];
  function visit(item: unknown, depth: number) {
    if (depth > 10 || products.length > 1) return;
    if (Array.isArray(item)) {
      for (const child of item) visit(child, depth + 1);
      return;
    }
    const node = record.safeParse(item).data;
    if (!node) return;
    const type = node["@type"];
    if (
      typeof type === "string" &&
      /^(?:https?:\/\/schema\.org\/)?Product$/iu.test(type)
    )
      products.push(node);
    for (const key of [
      "@graph",
      "mainEntity",
      "itemListElement",
      "item",
      "hasVariant",
    ])
      visit(node[key], depth + 1);
  }
  visit(items, 0);
  return products.length === 1 && products[0]
    ? details(products[0])
    : undefined;
}

type Page = Pick<
  BrowserCommandObservation,
  | "labelEvidenceComplete"
  | "kind"
  | "incomplete"
  | "challenge"
  | "jsonLdSummary"
  | "finalUrl"
>;
// Treat repeated observations of identical evidence as one. Conflicting
// listings need the package itself. Never stage from investigation-only Runs.
export function repairLabel(
  input: PurchaseRepairRunInput,
  pages: readonly Page[],
  allowed: (url: string) => boolean,
) {
  if (
    input.targetKind !== "product" ||
    input.kind !== "purchase_repair" ||
    input.mode !== "repair" ||
    input.publicResearch
  )
    return;
  let found;
  for (const page of pages) {
    if (page.kind !== "product" || !allowed(page.finalUrl)) continue;
    if (
      !page.labelEvidenceComplete ||
      page.incomplete ||
      page.challenge.detected
    )
      return;
    if (!page.jsonLdSummary) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(page.jsonLdSummary);
    } catch {
      // SILENT: A clipped summary cannot prove a complete variant.
      return;
    }
    const candidate = capturedLabel([raw]);
    if (!candidate) return;
    if (found && JSON.stringify(found) !== JSON.stringify(candidate)) return;
    found = candidate;
  }
  return found
    ? { shortcode: input.productShortcode, label: found }
    : undefined;
}
