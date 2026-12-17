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
  let product: Record<string, unknown> | undefined;
  let remaining = 2000;
  function visit(value: unknown, depth: number): boolean {
    if (--remaining < 0 || depth > 16) return false;
    if (!value || typeof value !== "object") return true;
    if (Array.isArray(value))
      return value.every((child) => visit(child, depth + 1));
    const node = value as Record<string, unknown>;
    const type = node["@type"];
    const types = Array.isArray(type) ? type : [type];
    for (const entry of types) {
      if (typeof entry !== "string") continue;
      if (/^(?:https?:\/\/schema\.org\/)?ProductGroup$/iu.test(entry))
        return false;
      if (/^(?:https?:\/\/schema\.org\/)?Product$/iu.test(entry)) {
        if (product || typeof type !== "string") return false;
        product = node;
      }
    }
    return Object.values(node).every((child) => visit(child, depth + 1));
  }
  return visit(items, 0) && product ? details(product) : undefined;
}
