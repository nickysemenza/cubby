import { describe, expect, it } from "vite-plus/test";

import {
  isPipeTableMetadata,
  normalizeRecipeName,
  normalizeTitle,
} from "./recipe-normalization";

describe("normalizeRecipeName", () => {
  const cases: Array<[string, string]> = [
    // Tartine Book No. 3
    ["SABLÉ COOKIES", "Sablé Cookies"],
    ["50/50 SABLÉ COOKIES", "50/50 Sablé Cookies"],
    ["CRÈME FRAÎCHE", "Crème Fraîche"],
    ["ÉCLAIRS", "Éclairs"],
    ["PÂTE À CHOUX", "Pâte à Choux"],
    ["SWEET PÂTE À CHOUX DOUGH", "Sweet Pâte à Choux Dough"],
    ["GOUGÈRES", "Gougères"],
    ["RENÉ’S RYE", "René’s Rye"],
    ["BAKER’S BREAD", "Baker’s Bread"],
    ["S’MORES", "S’mores"],
    ["CROQUANT D’AMANDES", "Croquant d’Amandes"],
    ["CANARD À L’ORANGE", "Canard à l’Orange"],
    ["D’ARTAGNAN TART", "D’Artagnan Tart"],
    ["O’BRIEN POTATOES", "O’Brien Potatoes"],
    ["APPLE-WALNUT TEA CAKE", "Apple-Walnut Tea Cake"],
    [
      "WHITE-WHEAT BLEND (ODE TO BOURDON)",
      "White-Wheat Blend (Ode to Bourdon)",
    ],
    ["SPROUTED BUCKWHEAT–EINKORN", "Sprouted Buckwheat–Einkorn"],
    ["EMMER/EINKORN", "Emmer/Einkorn"],
    ["MAPLE SUGAR–GLAZED BRIOCHE", "Maple Sugar–Glazed Brioche"],
    [
      "BUCKWHEAT WITH TOASTED GROATS & CRÈME FRAÎCHE",
      "Buckwheat with Toasted Groats & Crème Fraîche",
    ],
    ["PETS DE NONNES", "Pets de Nonnes"],
    [
      "BUCKWHEAT, BERGAMOT & BLOOD ORANGE CHIFFON CAKE",
      "Buckwheat, Bergamot & Blood Orange Chiffon Cake",
    ],
    // Dishoom
    ["VICEROY’S NEW BREAKFAST", "Viceroy’s New Breakfast"],
    ["MEMSAHIB’S MESS", "Memsahib’s Mess"],
    ["“MAGIC” MASALA", "“Magic” Masala"],
    // Acronyms and numerals
    ["BBQ PORK RIBS", "BBQ Pork Ribs"],
    ["BLT", "BLT"],
    ["PB&J SANDWICH", "PB&J Sandwich"],
    ["PART II: SOURDOUGH", "Part II: Sourdough"],
    ["LA-STYLE GALBI", "LA-Style Galbi"],
    ["TARTE À LA CRÈME", "Tarte à la Crème"],
    ["CACIO E PEPE", "Cacio e Pepe"],
    // Whitespace
    ["  SABLÉ\n  COOKIES\t", "Sablé Cookies"],
    ["", ""],
    ["   ", ""],
  ];

  it.each(cases)("%j → %j", (input, expected) => {
    expect(normalizeRecipeName(input)).toBe(expected);
  });

  it.each([
    "BUTTER GARLIC CRAB (First dinner)",
    "Crème fraîche Tart",
    "mac and cheese",
    "Chicken Ruby",
    "50/50",
  ])("keeps non-ALL-CAPS title %j as written", (input) => {
    expect(normalizeRecipeName(input)).toBe(input);
  });

  it("collapses whitespace on mixed-case titles", () => {
    expect(normalizeRecipeName("  Chicken \n Ruby ")).toBe("Chicken Ruby");
  });

  it.each([...cases.map(([input]) => input), "ΣΟΥΒΛΑΚΙ ΧΟΙΡΙΝΟΣ", "İSTANBUL"])(
    "keeps the normalizeTitle invariant for %j",
    (input) => {
      expect(normalizeRecipeName(input).toLowerCase()).toBe(
        normalizeTitle(input),
      );
    },
  );
});

describe("normalizeTitle", () => {
  it("trims, collapses, and lowercases", () => {
    expect(normalizeTitle("  RENÉ’S \n RYE ")).toBe("rené’s rye");
  });
});

describe("isPipeTableMetadata", () => {
  it.each([
    ["WATER (850 g) | BAKER’S %: 85%", true],
    ["BAKER’S %", true],
    ["bakers percentage", true],
    ["a | b", true],
    ["water", false],
    ["baker's yeast", false],
    ["2% milk", false],
  ])("%j → %j", (input, expected) => {
    expect(isPipeTableMetadata(input)).toBe(expected);
  });
});
