import { describe, expect, it } from "vite-plus/test";

import { isSurfaceFinishOnly, productFinish, withoutFinish } from "./finish";

const finish = (
  name: string,
  {
    color = null,
    filedUnder = [],
  }: { color?: string | null; filedUnder?: string[] } = {},
) => productFinish({ name, color, filedUnder });

describe("productFinish", () => {
  it.each([
    ["PLA Matte Filament, Slate", "Matte"],
    ["Galaxy Black PETG 1 kg", "Sparkle"],
    ["Clear PETG Filament", "Translucent"],
    ["Interior Paint, Flat White, 1 gal", "Matte"],
    ["Interior Paint, Semi-Gloss, 1 qt", "Semi-gloss"],
    ["Clear Satin Polyurethane, 1 qt", "Satin"],
    ["Protective Enamel Spray, Gloss Red", "Gloss"],
    ["Cabinet Knob, Satin Nickel", "Satin"],
  ])("reads %s as %s", (name, expected) => {
    expect(finish(name)).toBe(expected);
  });

  it.each([
    "Leather Ballet Flats",
    "Percale Flat Sheet, Queen",
    "Stain Resistant Flat Sheet",
    "Clear Storage Boxes, 6 pack",
    "Clear Filament Storage Box",
    "Satin Pillowcase, Ivory",
    "Lip Gloss, Rose",
    "Flat Paint Brush, 2 in",
    "Primer for Metal, White",
    "Flat Metal Hinge",
    "Clear Acrylic Knob",
    "Flat Head Wood Screws",
    "Stainless Mixing Bowl, Flat Base",
    "Galaxy Phone Case",
  ])("reads no finish from %s", (name) => {
    expect(finish(name)).toBeNull();
  });

  it("takes only unmistakable words from other goods' color text", () => {
    expect(finish("Stoneware Mug", { color: "Matte Black" })).toBe("Matte");
    expect(finish("Slip Dress", { color: "Satin Ivory" })).toBeNull();
    expect(finish("Storage Box", { color: "Clear" })).toBeNull();
    expect(finish("Side Table", { color: "Eggshell" })).toBeNull();
    expect(finish("Cabinet Knob", { color: "Flat Black" })).toBe("Matte");
  });

  it("uses what a product is filed under when its name does not say", () => {
    expect(finish("Matte Slate, 1 kg")).toBeNull();
    expect(finish("Matte Slate, 1 kg", { filedUnder: ["Filament"] })).toBe(
      "Matte",
    );
    expect(finish("Flat Washer", { filedUnder: ["Hardware"] })).toBeNull();
  });
});

describe("withoutFinish", () => {
  it("drops every finish word", () => {
    expect(withoutFinish("Matte Flat Black")).toBe("Black");
    expect(withoutFinish("Satin Clear Matte Gold")).toBe("Gold");
    expect(withoutFinish("Flatiron Gray")).toBe("Flatiron Gray");
  });
});

describe("isSurfaceFinishOnly", () => {
  it.each([
    ["Gloss", true],
    ["High-Gloss", true],
    ["Semi-Gloss", true],
    ["Matte", true],
    ["Satin", true],
    ["Matte Metallic", true],
    ["Sparkle", true],
    ["Clear", false],
    ["Translucent", false],
    ["Transparent", false],
    ["Matte Clear", false],
    ["Gloss White", false],
    ["", false],
  ])("%s -> %s", (text, want) => {
    expect(isSurfaceFinishOnly(text)).toBe(want);
  });
});
