import pluralize from "pluralize";
import { z } from "zod";

const typeTerms = {
  "T-shirt": ["tee", "shirt", "top"],
  Shirt: ["top"],
  Blouse: ["shirt", "top"],
  "Polo shirt": ["polo", "shirt", "top"],
  "Tank top": ["tank", "sleeveless top", "shirt", "top"],
  "Spaghetti-strap tank": [
    "camisole",
    "cami",
    "tank",
    "tank top",
    "shirt",
    "top",
  ],
  "Crop top": ["shirt", "top"],
  Sweater: ["pullover", "knitwear", "top"],
  Cardigan: ["sweater", "knitwear", "top"],
  Sweatshirt: ["top"],
  Hoodie: ["hooded sweatshirt", "sweatshirt", "top"],
  Vest: ["top"],
  Blazer: ["jacket", "outerwear"],
  Jacket: ["outerwear"],
  Coat: ["outerwear"],
  Raincoat: ["coat", "jacket", "outerwear"],
  Dress: [],
  Jumpsuit: [],
  Romper: [],
  Jeans: ["denim", "pants", "trousers", "bottoms"],
  Pants: ["trousers", "bottoms"],
  Leggings: ["pants", "bottoms"],
  Shorts: ["bottoms"],
  Skirt: ["bottoms"],
  Skort: ["skirt", "shorts", "bottoms"],
  Swimwear: ["swimsuit", "bathing suit"],
  Underwear: [],
  Bra: ["underwear"],
  Socks: ["hosiery"],
  Tights: ["hosiery"],
  Pajamas: ["sleepwear", "pyjamas"],
  Sneaker: ["shoe", "footwear", "trainer", "sneakers"],
  Boot: ["shoe", "footwear", "boots"],
  Sandal: ["shoe", "footwear", "sandals"],
  "Flip-flop": ["sandal", "shoe", "footwear", "flip flops"],
  Loafer: ["shoe", "footwear"],
  Flat: ["shoe", "footwear"],
  Heel: ["shoe", "footwear"],
  Pump: ["heel", "shoe", "footwear", "pumps"],
  Clog: ["shoe", "footwear", "clogs"],
  Mule: ["shoe", "footwear", "mules"],
  "Dress shoe": ["oxford", "derby", "shoe", "footwear", "dress shoes"],
  Slipper: ["shoe", "footwear"],
  Hat: ["headwear"],
  Scarf: ["accessory"],
  Belt: ["accessory"],
  Gloves: ["accessory"],
} as const;

export const garmentType = z.enum(
  Object.keys(typeTerms) as [
    keyof typeof typeTerms,
    ...(keyof typeof typeTerms)[],
  ],
);

export function garmentSearchTerms(type: string | null): string[] {
  const parsed = garmentType.safeParse(type);
  return parsed.success ? [parsed.data, ...typeTerms[parsed.data]] : [];
}

export function garmentTermForms(term: string): string[] {
  return [...new Set([term, pluralize.singular(term), pluralize.plural(term)])];
}
