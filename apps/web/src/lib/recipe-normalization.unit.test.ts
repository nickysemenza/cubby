import { describe, expect, it } from "vitest";

import {
  isCookbookTableHeaderLine,
  isPipeTableMetadata,
  normalizeIngredientLine,
  normalizeRecipeName,
  normalizeTitle,
  stripBakersPercentColumns,
  unglueEpubMixedFractions,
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

describe("isCookbookTableHeaderLine", () => {
  it.each([
    "BAKER’S % | WEIGHT",
    "FLOUR | BAKER’S % | WEIGHT",
    "ADDITIONS | BAKER’S % | WEIGHT",
    "INGREDIENT | BAKER'S % | WEIGHT",
    "Ingredient | Weight (g) | Baker’s %",
  ])("drops %j", (line) => {
    expect(isCookbookTableHeaderLine(line)).toBe(true);
  });

  it.each([
    "WATER (850 g) | BAKER’S %: 85%",
    "Whole-grain Kamut flour | BAKER’S %: 60%",
    "FLOUR",
    "BAKER’S %",
    "1 cup flour",
    "WATER | 85%",
    "Rye flour | WEIGHT",
  ])("keeps %j", (line) => {
    expect(isCookbookTableHeaderLine(line)).toBe(false);
  });
});

describe("stripBakersPercentColumns", () => {
  it.each([
    ["WATER (850 g) | BAKER’S %: 85%", "WATER (850 g)"],
    ["FINE SEA SALT (25 g) | BAKER’S %: 2.5%", "FINE SEA SALT (25 g)"],
    ["LEAVEN (500 g) | 50%", "LEAVEN (500 g)"],
    ["Yeast (2 g) | 0.2%", "Yeast (2 g)"],
    [
      "Overnight poolish (see page 58) (250 g) | 25%",
      "Overnight poolish (see page 58) (250 g)",
    ],
    ["Whole-grain Kamut flour | BAKER’S %: 60%", "Whole-grain Kamut flour"],
    ["GRANULATED SUGAR | 10%", "GRANULATED SUGAR"],
    ["Buttermilk | BAKER’S %: 36%", "Buttermilk"],
    ["Crème fraîche | BAKER’S %: 7%", "Crème fraîche"],
    ["Rye flour | BAKER'S %: 20% | 20%", "Rye flour"],
  ])("%j → %j", (input, expected) => {
    expect(stripBakersPercentColumns(input)).toBe(expected);
  });

  it.each([
    "454 g/22/3 cups chopped bittersweet chocolate (70%), preferably Valrhona",
    "2% milk",
    "Flour (500 g | 4 cups)",
    "1 cup flour",
  ])("leaves %j alone", (input) => {
    expect(stripBakersPercentColumns(input)).toBe(input);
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

describe("unglueEpubMixedFractions", () => {
  it.each([
    ["212 g/11/2 cups Kamut flour", "212 g/1 1/2 cups Kamut flour"],
    [
      "272 g/21/3 cups whole-grain barley flour",
      "272 g/2 1/3 cups whole-grain barley flour",
    ],
    [
      "255 g/22/3 cups walnuts, toasted and finely chopped",
      "255 g/2 2/3 cups walnuts, toasted and finely chopped",
    ],
    ["300 ml/11/3 cups water", "300 ml/1 1/3 cups water"],
    [
      "680 g/43/4 cups whole-grain Kamut flour",
      "680 g/4 3/4 cups whole-grain Kamut flour",
    ],
    ["21/4 t baking powder", "2 1/4 t baking powder"],
    ["11/4 t baking powder", "1 1/4 t baking powder"],
    ["13/4 t fine sea salt", "1 3/4 t fine sea salt"],
    ["11/2 t minced fresh thyme leaves", "1 1/2 t minced fresh thyme leaves"],
    [
      "37 g/2 T plus 11/2 t Same-Day Poolish (page 58)",
      "37 g/2 T plus 1 1/2 t Same-Day Poolish (page 58)",
    ],
    [
      "226 g/13/4 cups plus 2 T raw pistachios",
      "226 g/1 3/4 cups plus 2 T raw pistachios",
    ],
    [
      "454 g/22/3 cups chopped bittersweet chocolate (70%), preferably Valrhona",
      "454 g/2 2/3 cups chopped bittersweet chocolate (70%), preferably Valrhona",
    ],
    ["11/2-inch piece ginger", "1 1/2-inch piece ginger"],
  ])("%j → %j", (input, expected) => {
    expect(unglueEpubMixedFractions(input)).toBe(expected);
  });

  it.each([
    "1 pound 90/10 ground beef",
    "3 to 6 pounds fresh large shrimp in the shells (preferably 16/20 per pound)",
    "50/50 Sablé Cookies",
    "1/2 cup sugar",
    "1 1/2 cups flour",
    "10/2",
    "12/4",
    "12/3/2026",
    "Serve on 11/2",
  ])("leaves %j alone", (input) => {
    expect(unglueEpubMixedFractions(input)).toBe(input);
  });
});

describe("normalizeIngredientLine", () => {
  it("strips the % column, unglues the fraction, and collapses spaces", () => {
    expect(
      normalizeIngredientLine("  Whole-grain   flour  (212 g/11/2 cups) | 60%"),
    ).toBe("Whole-grain flour (212 g/1 1/2 cups)");
  });
});
