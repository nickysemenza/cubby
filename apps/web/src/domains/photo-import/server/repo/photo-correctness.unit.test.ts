import { imageShortcode } from "@cubby/schemas/values/shortcode-named";
import { expect, it } from "vite-plus/test";

import {
  correctnessTokens,
  photoFieldCrossCheck,
  photoSizeConflict,
  photoStockBlock,
} from "./photo-correctness";
import { recheckPhotoFacts } from "./run/photo-evidence-recheck";

// Retrieval intentionally drops these tokens; correctness must distinguish sizes and widths.
it("keeps short, numeric, decimal and fractional identity tokens", () => {
  expect(correctnessTokens("US 10½ D · 10.5 / M / 7 / XL")).toEqual([
    "us",
    "10½",
    "d",
    "10.5",
    "m",
    "7",
    "xl",
  ]);
  const marks = photoFieldCrossCheck(
    {
      name: "Synthetic boot US 10 D",
      brandName: "Forge",
      model: "X7",
      identifiers: ["ABC-100"],
    },
    ["Synthetic boot US 9 D Forge X7 ABC-100"],
    {
      color: { relation: "same" },
      size: { relation: "different" },
      evidence: { firstTitle: "", secondTitle: "" },
    },
  );
  expect(
    marks
      .find((field) => field.field === "name")
      ?.tokens.find((token) => token.text === "10")?.mark,
  ).toBe("disagree-or-missing");
  expect(marks.find((field) => field.field === "model")?.mark).toBe("agree");
  expect(marks.find((field) => field.field === "color")?.mark).toBe("unknown");
  expect(marks.find((field) => field.field === "size")?.mark).toBe(
    "disagree-or-missing",
  );
  expect(
    photoFieldCrossCheck(
      {
        name: "Synthetic boot",
        brandName: null,
        model: null,
        identifiers: [],
      },
      [],
    ).every((field) => field.mark === "unknown"),
  ).toBe(true);
});

// A shorter catalog name must not hide printed size and width tokens.
it("marks label size and width missing from the Product name", () => {
  const marks = photoFieldCrossCheck(
    {
      name: "Synthetic boot",
      brandName: "Forge",
      model: null,
      identifiers: [],
    },
    ["Forge Synthetic boot US 10 D"],
  );
  const name = marks.find((field) => field.field === "name");
  expect(name?.mark).toBe("disagree-or-missing");
  expect(name?.tokens).toEqual(
    expect.arrayContaining([
      { text: "10", mark: "disagree-or-missing" },
      { text: "d", mark: "disagree-or-missing" },
    ]),
  );
});

// Ordinary label prose and OCR fragments must not become Product-name corrections.
it("compares a shoe size and routes an unknown style code away from name noise", () => {
  const marks = photoFieldCrossCheck(
    { name: "Acme Men's Harbor Penny Loafer, Black, Size 9", identifiers: [] },
    ["MEN'S / 9M / C33223 / MADE IN VIETNAM / Bather and Manmade"],
  );
  expect(marks.find((field) => field.field === "size")).toMatchObject({
    source: "deterministic",
    mark: "agree",
    labelValue: "9M",
    productValue: "9",
    suggestion: null,
  });
  expect(marks.find((field) => field.field === "name")?.mark).not.toBe(
    "disagree-or-missing",
  );
  expect(marks.find((field) => field.field === "identifiers")).toMatchObject({
    mark: "disagree-or-missing",
    labelValue: "C33223",
    productValue: null,
    suggestion: null,
  });
  expect(
    marks.filter((field) => field.suggestion?.kind === "add_to_name"),
  ).toEqual([]);
});

it("keeps absent catalog colours unknown and ignores repeated label boilerplate", () => {
  const marks = photoFieldCrossCheck(
    {
      name: "Acme Gazelle Indoor — Beige/White",
      brandName: "Acme",
      model: "HQ5154",
      identifiers: [],
    },
    [
      "acme",
      "acme",
      "ath laster",
      "GAZELLE INDOOR",
      "ORIGINALS",
      "ORIGINALS",
      "HQ5154",
      "MALE",
    ],
  );
  expect(marks.find((field) => field.field === "brandName")?.mark).toBe(
    "agree",
  );
  expect(marks.find((field) => field.field === "model")?.mark).toBe("agree");
  expect(marks.find((field) => field.field === "name")?.tokens).toEqual([
    { text: "acme", mark: "agree" },
    { text: "gazelle", mark: "agree" },
    { text: "indoor", mark: "agree" },
    { text: "beige/white", mark: "unknown" },
  ]);
  expect(
    marks.filter((field) => field.suggestion?.kind === "add_to_name"),
  ).toEqual([]);
});

it.each(["US 9", "32x30", "Blue"])(
  "suggests only the printed missing variant term %s",
  (printed) => {
    const marks = photoFieldCrossCheck(
      { name: "Acme Harbor", identifiers: [] },
      [
        `Acme Harbor / ${printed} / ${printed} / originals authentic style art color / leather manmade synthetic textile cotton / men's women's male female unisex / and the of in / ath laster`,
      ],
    );
    const name = marks.find((field) => field.field === "name");
    expect(name).toMatchObject({
      mark: "disagree-or-missing",
      suggestion: { kind: "add_to_name", value: printed },
    });
    expect(
      name?.tokens.filter((token) => token.mark === "disagree-or-missing"),
    ).toHaveLength(1);
  },
);

it("reports an explicit size contradiction without suggesting another size in the name", () => {
  const marks = photoFieldCrossCheck(
    { name: "Acme Harbor Size 9", identifiers: [] },
    ["Acme Harbor / Size 10"],
  );
  expect(marks.find((field) => field.field === "size")).toMatchObject({
    source: "deterministic",
    mark: "disagree-or-missing",
    labelValue: "Size 10",
    productValue: "9",
    suggestion: null,
  });
  expect(marks.find((field) => field.field === "name")?.suggestion).toBeNull();
});

it("normalizes a prefixed printed size to the catalog size", () => {
  const marks = photoFieldCrossCheck(
    { name: "Acme Harbor, Size 9", identifiers: [] },
    ["US 9", "us 9"],
  );
  expect(marks.find((field) => field.field === "size")).toMatchObject({
    mark: "agree",
    labelValue: "US 9",
    productValue: "9",
    suggestion: null,
  });
  expect(marks.find((field) => field.field === "name")?.mark).not.toBe(
    "disagree-or-missing",
  );
});

it("compares fractional sizes and punctuation-insensitive identifiers without duplicate warnings", () => {
  const marks = photoFieldCrossCheck(
    {
      name: "Acme Harbor US 10.5 D",
      model: "ZQ-2468",
      identifiers: ["AB-7654"],
    },
    ["ACME HARBOR / 10½ D / ZQ2468 / AB7654", "10½ D"],
  );
  expect(marks.find((field) => field.field === "size")?.mark).toBe("agree");
  expect(marks.find((field) => field.field === "model")?.mark).toBe("agree");
  expect(marks.find((field) => field.field === "identifiers")?.mark).toBe(
    "agree",
  );
  expect(marks.filter((field) => field.suggestion)).toEqual([]);
});

it("does not infer a printed code's type from an already populated model", () => {
  const marks = photoFieldCrossCheck(
    { name: "Acme Harbor", model: "ZQ-2468", identifiers: [] },
    ["ZQ2468 / AB7654 / AB7654"],
  );
  expect(marks.find((field) => field.field === "identifiers")).toMatchObject({
    labelValue: "AB7654",
    suggestion: null,
  });
});

it("keeps model-only agreement unknown and model-only differences unverified", () => {
  const marks = photoFieldCrossCheck(
    { name: "Acme Harbor Size 9 Blue", identifiers: [] },
    [],
    {
      color: { relation: "same" },
      size: { relation: "different" },
      evidence: { firstTitle: "", secondTitle: "" },
    },
  );
  expect(marks.find((field) => field.field === "color")).toMatchObject({
    source: "model",
    mark: "unknown",
    labelValue: null,
    suggestion: null,
  });
  expect(marks.find((field) => field.field === "size")).toMatchObject({
    source: "model",
    mark: "disagree-or-missing",
    labelValue: null,
    suggestion: null,
  });
  expect(
    marks.filter((field) => field.source === "model" && field.mark === "agree"),
  ).toEqual([]);
});

it("treats a hyphenated style code as an identifier rather than a numeric size", () => {
  const marks = photoFieldCrossCheck({ name: "Acme Harbor", identifiers: [] }, [
    "AB-123 / 100% cotton / MADE IN NEW ZEALAND",
  ]);
  expect(marks.find((field) => field.field === "identifiers")).toMatchObject({
    labelValue: "AB-123",
    suggestion: null,
  });
  expect(marks.find((field) => field.field === "size")?.mark).toBe("unknown");
  expect(marks.find((field) => field.field === "name")?.mark).toBe("unknown");
});

it("ignores sentence punctuation around an otherwise equal size", () => {
  const marks = photoFieldCrossCheck(
    { name: "Acme Harbor Size 9.", identifiers: [] },
    ["US 9."],
  );
  expect(marks.find((field) => field.field === "size")).toMatchObject({
    source: "deterministic",
    mark: "agree",
    productValue: "9",
  });
});

it("matches punctuation-separated name and brandName words in either direction", () => {
  const marks = photoFieldCrossCheck(
    { name: "Acme Harbor-Indoor", brandName: "Acme Works", identifiers: [] },
    ["ACME-WORKS / HARBOR INDOOR"],
  );
  expect(marks.find((field) => field.field === "brandName")).toMatchObject({
    mark: "agree",
    labelValue: "acme-works",
    productValue: "Acme Works",
  });
  expect(marks.find((field) => field.field === "name")?.mark).toBe("agree");
});

it("does not compare possessive gender suffixes as apparel sizes", () => {
  const marks = photoFieldCrossCheck(
    { name: "Acme Men's Shirt Size M", identifiers: [] },
    ["MEN’S / M / 100% COTTON"],
  );
  expect(marks.find((field) => field.field === "size")?.mark).toBe("agree");
  expect(marks.find((field) => field.field === "name")?.mark).not.toBe(
    "disagree-or-missing",
  );
});

it("ignores provenance on its line without swallowing a colour on the next OCR line", () => {
  const marks = photoFieldCrossCheck({ name: "Acme Harbor", identifiers: [] }, [
    "MADE IN IVORY COAST",
    "BLUE",
    "BLUE",
  ]);
  expect(marks.find((field) => field.field === "color")).toMatchObject({
    labelValue: "BLUE",
    suggestion: { kind: "add_to_name", value: "BLUE" },
  });
});

it("does not treat an unclassified printed code as a model contradiction", () => {
  const marks = photoFieldCrossCheck(
    {
      name: "Synthetic shell jacket blue XL",
      brandName: "Synthetic Outfitters",
      model: "SJ-999",
      identifiers: [],
    },
    ["Synthetic Outfitters\nSJ-104\nSynthetic shell jacket blue XL"],
  );
  const model = marks.find((field) => field.field === "model");
  expect(model).toMatchObject({
    mark: "unknown",
    labelValue: null,
    productValue: "SJ-999",
    suggestion: null,
  });
  expect(
    marks.find((field) => field.field === "identifiers")?.suggestion,
  ).toBeNull();
});

const label = (text: string) => ({ purpose: "label" as const, text });

it.each([
  // [saved size, system, label text, conflict]
  ["Medium", null, "M", null],
  [
    "L",
    null,
    "Machine wash 30°C, size M",
    "Size L conflicts with the label (M)",
  ],
  ["32", null, "Machine wash 30\n98% cotton 2% elastane\nStyle 40", null],
  ["8", "US", "M", null],
  ["42", "EU", "US 9 / EU 42 / UK 8.5", null],
  [
    "43",
    "EU",
    "US 9 / EU 42",
    "Size EU 43 conflicts with the label (EU 42, US 9)",
  ],
  ["32", null, "W32 L30", null],
  ["34x30", null, "32x30", "Size 34x30 conflicts with the label (32x30)"],
  ["L", null, "MEN'S\nMADE IN PERU", null],
])(
  "compares saved size %s (%s) with a label",
  (size, sizeSystem, text, want) => {
    expect(
      photoSizeConflict({ name: "Synthetic shirt M", size, sizeSystem }, [
        label(text),
      ]),
    ).toBe(want);
  },
);

it("compares photos separately and allows an unknown size", () => {
  const unknown = { name: "Synthetic shirt" };
  expect(photoSizeConflict(unknown, [label("Size M")])).toBeNull();
  expect(photoSizeConflict(unknown, [label("Size M"), label("L")])).toBe(
    "Labels show different sizes (L, M)",
  );
  expect(
    photoSizeConflict({ ...unknown, size: "M" }, [label("M"), label("L")]),
  ).toBe("Size M conflicts with the label (L)");
  // A lone letter on the garment itself is a graphic, not its size.
  expect(
    photoSizeConflict({ ...unknown, size: "M" }, [
      { purpose: "item", text: "L" },
    ]),
  ).toBeNull();
});

it("cross-checks the structured size and color, not the name", () => {
  const marks = photoFieldCrossCheck(
    {
      name: "Synthetic shirt M White",
      size: "L",
      color: "Navy",
      identifiers: [],
    },
    ["Size M\nNavy"],
  );
  expect(marks.find((field) => field.field === "size")).toMatchObject({
    mark: "disagree-or-missing",
    labelValue: "M",
    productValue: "L",
  });
  expect(marks.find((field) => field.field === "color")).toMatchObject({
    mark: "agree",
    productValue: "Navy",
  });
});

it.each([
  ["32x30", "US", "W32 L30", null],
  ["34x30", "US", "W32 L30", "Size 34x30 conflicts with the label (32x30)"],
  ["9", null, "US 9", null],
  ["9", "numeric", "US 9", null],
  ["9", "numeric", "US 10", "Size 9 conflicts with the label (US 10)"],
  ["9", null, "US 10", "Size 9 conflicts with the label (US 10)"],
  ["US 10.5", null, "Size 10 1/2", null],
  ["10.5", "US", "US 10 1/2", null],
  ["9", "US", "Size 10 1/2", "Size US 9 conflicts with the label (10.5)"],
  ["M", null, "Size US M", null],
  ["L", null, "Size US M", "Size L conflicts with the label (M)"],
  ["M", null, "US M / EU M / UK M", null],
  ["XL", null, "US M / EU M / UK M", "Size XL conflicts with the label (M)"],
  ["M", null, "US XL", "Size M conflicts with the label (XL)"],
  ["M", null, "L/S Crewneck Tee\nSize M", null],
  ["M", null, "S/S Polo", null],
  ["M", null, "S/N 12345\nM/N 12345", null],
  ["L", null, "S/N 12345", null],
  ["M", null, "S/M", null],
  ["XL", null, "S/M", "Size XL conflicts with the label (M, S)"],
  ["X-Small", null, "Size M", "Size XS conflicts with the label (M)"],
  ["X-Large", null, "Size M", "Size XL conflicts with the label (M)"],
  ["XX-Large", null, "Size M", "Size XXL conflicts with the label (M)"],
  ["XXX-Large", null, "Size M", "Size XXXL conflicts with the label (M)"],
  ["M", null, "Size X-Small", "Size M conflicts with the label (XS)"],
  ["M", null, "X-Large", "Size M conflicts with the label (XL)"],
  ["M", null, "XX-Large", "Size M conflicts with the label (XXL)"],
  ["M", null, "XXXLarge", "Size M conflicts with the label (XXXL)"],
  ["M", null, "Size 3XS", "Size M conflicts with the label (XXXS)"],
  ["XL", null, "X-Large", null],
  ["Extra-Large", null, "XL", null],
  ["One-Size", null, "OS", null],
  ["32", "Waist", "US 32", null],
  ["32", "US", "W32 L30", null],
  ["32", "Waist", "W32 L30", null],
  ["32", "Waist", "EU 48", null],
  ["32", "Waist", "EU 32", "Size 32 conflicts with the label (EU 32)"],
  ["32", "US", "EU 32", "Size US 32 conflicts with the label (EU 32)"],
  ["32", "Waist", "W34 L30", "Size 32 conflicts with the label (34x30)"],
  [
    "US W 8",
    null,
    "US W 8 Wide",
    "Size US W 8 conflicts with the label (US W 8 wide)",
  ],
  [
    "US W 8",
    null,
    "US W 8 Wide.",
    "Size US W 8 conflicts with the label (US W 8 wide)",
  ],
  [
    "US W 8",
    null,
    "US W 8 X-Wide",
    "Size US W 8 conflicts with the label (US W 8 4e)",
  ],
  ["US W 8 Wide", null, "US W 8 Wide", null],
  ["US 9 EE", null, "US 9 2E", null],
])(
  "relates saved size %s (%s) to printed %s",
  (size, sizeSystem, text, want) => {
    expect(
      photoSizeConflict({ name: "Synthetic shirt", size, sizeSystem }, [
        label(text),
      ]),
    ).toBe(want);
  },
);

// A dual size stays backed by the label that prints one of its letters.
it("keeps a dual size that a remaining label supports", () => {
  const facts = { size: "M/L" };
  const kept = imageShortcode.parse("IMG-2222");
  const gone = imageShortcode.parse("IMG-3333");
  const uncertain = recheckPhotoFacts({
    groupKey: "shirt",
    facts,
    images: [{ id: kept, purpose: "label" }],
    memberFields: new Set(),
    sources: [
      {
        groupKey: "shirt",
        existing: false,
        facts: { size: "M/L" },
        memberFields: new Set(),
        images: new Map([
          [kept, "label"],
          [gone, "label"],
        ]),
      },
    ],
    photos: new Map([
      [kept, { printed: "Size M", description: "" }],
      [gone, { printed: "Size M/L", description: "" }],
    ]),
    brands: [],
  });
  expect(facts.size).toBe("M/L");
  expect(uncertain).toEqual([]);
});

it("rechecks visual facts when an item photo becomes packaging, keeping member-entered and still-supported facts", () => {
  const only = imageShortcode.parse("IMG-2222");
  const backup = imageShortcode.parse("IMG-4444");
  const baseFacts = () => ({
    name: "Tan tote",
    color: "tan",
    model: "K-400",
    notes: "Tan pebbled leather with brass clasp.\nModel K-400 stamped inside.",
    tags: ["tan", "everyday"],
  });
  const basePhotos = new Map([
    [
      only,
      {
        printed: "Model K-400",
        description: "Tan pebbled leather tote bag with brass clasp",
      },
    ],
    [
      backup,
      {
        printed: "",
        description: "Tan leather tote bag in studio light",
      },
    ],
  ]);

  // 1. Sole item photo flips to packaging: drop visual-only color/notes/tags,
  // flag visual-only name, keep printed-text-backed model and note line.
  const soleFacts = baseFacts();
  const soleUncertain = recheckPhotoFacts({
    groupKey: "tote",
    facts: soleFacts,
    images: [{ id: only, purpose: "packaging" }],
    memberFields: new Set(),
    sources: [
      {
        groupKey: "tote",
        existing: false,
        facts: baseFacts(),
        memberFields: new Set(),
        images: new Map([[only, "item"]]),
      },
    ],
    photos: basePhotos,
    brands: [],
  });
  expect(soleFacts.color).toBeUndefined();
  expect(soleFacts.model).toBe("K-400");
  expect(soleFacts.notes).toBe("Model K-400 stamped inside.");
  expect(soleFacts.tags).toEqual(["everyday"]);
  expect(soleUncertain).toContain("name Tan tote");

  // 2. Member-entered fields stay untouched with no concern.
  const memberFacts = baseFacts();
  const memberUncertain = recheckPhotoFacts({
    groupKey: "tote",
    facts: memberFacts,
    images: [{ id: only, purpose: "packaging" }],
    memberFields: new Set(["color", "name"]),
    sources: [
      {
        groupKey: "tote",
        existing: false,
        facts: baseFacts(),
        memberFields: new Set(["color", "name"]),
        images: new Map([[only, "item"]]),
      },
    ],
    photos: basePhotos,
    brands: [],
  });
  expect(memberFacts.color).toBe("tan");
  expect(memberFacts.name).toBe("Tan tote");
  expect(memberUncertain).toEqual([]);

  // 3. Another staying item photo still supports color and name.
  const supportedFacts = baseFacts();
  const supportedUncertain = recheckPhotoFacts({
    groupKey: "tote",
    facts: supportedFacts,
    images: [
      { id: only, purpose: "packaging" },
      { id: backup, purpose: "item" },
    ],
    memberFields: new Set(),
    sources: [
      {
        groupKey: "tote",
        existing: false,
        facts: baseFacts(),
        memberFields: new Set(),
        images: new Map([
          [only, "item"],
          [backup, "item"],
        ]),
      },
    ],
    photos: basePhotos,
    brands: [],
  });
  expect(supportedFacts.color).toBe("tan");
  expect(supportedFacts.name).toBe("Tan tote");
  expect(supportedUncertain).toEqual([]);
});

it("keeps visual facts backed by photos promoted to item in simultaneous role swaps while keeping strict label rules", () => {
  const dustBag = imageShortcode.parse("IMG-2222");
  const tote = imageShortcode.parse("IMG-4444");

  // 1. dustBag goes item -> packaging while tote goes label -> item in one save.
  // Tote's description supports color/notes/tags/name; printed-only size still
  // obeys strict label recheck because tote left label status.
  const swapFacts = {
    name: "Tan tote",
    color: "tan",
    size: "L",
    notes: "Tan pebbled leather tote.\nModel K-400 stamped inside.",
    tags: ["tan", "everyday"],
  };
  const swapUncertain = recheckPhotoFacts({
    groupKey: "tote",
    facts: swapFacts,
    images: [
      { id: dustBag, purpose: "packaging" },
      { id: tote, purpose: "item" },
    ],
    memberFields: new Set(),
    sources: [
      {
        groupKey: "tote",
        existing: false,
        facts: { ...swapFacts, tags: [...swapFacts.tags] },
        memberFields: new Set(),
        images: new Map([
          [dustBag, "item"],
          [tote, "label"],
        ]),
      },
    ],
    photos: new Map([
      [
        dustBag,
        {
          printed: "",
          description: "Tan cotton drawstring dust bag",
        },
      ],
      [
        tote,
        {
          printed: "Size L\nModel K-400",
          description: "Tan pebbled leather tote bag",
        },
      ],
    ]),
    brands: [],
  });
  expect(swapFacts.color).toBe("tan");
  expect(swapFacts.notes).toContain("Tan pebbled leather tote.");
  expect(swapFacts.tags).toEqual(["tan", "everyday"]);
  expect(swapUncertain).not.toContain("name Tan tote");
  expect(swapUncertain).not.toContain("color tan");
  expect(swapUncertain).toContain("size L");

  // 2. Same swap, but the newly promoted item photo shows a different color:
  // visual-only tan is dropped because neither staying item nor print backs it.
  const unsupportedSwapFacts = {
    name: "Tan tote",
    color: "tan",
    notes: "Tan cotton drawstring cover.",
    tags: ["tan", "everyday"],
  };
  const unsupportedSwapUncertain = recheckPhotoFacts({
    groupKey: "tote",
    facts: unsupportedSwapFacts,
    images: [
      { id: dustBag, purpose: "packaging" },
      { id: tote, purpose: "item" },
    ],
    memberFields: new Set(),
    sources: [
      {
        groupKey: "tote",
        existing: false,
        facts: {
          ...unsupportedSwapFacts,
          tags: [...unsupportedSwapFacts.tags],
        },
        memberFields: new Set(),
        images: new Map([
          [dustBag, "item"],
          [tote, "label"],
        ]),
      },
    ],
    photos: new Map([
      [
        dustBag,
        {
          printed: "",
          description: "Tan cotton drawstring cover",
        },
      ],
      [
        tote,
        {
          printed: "",
          description: "Black canvas satchel",
        },
      ],
    ]),
    brands: [],
  });
  expect(unsupportedSwapFacts.color).toBeUndefined();
  expect(unsupportedSwapFacts.notes).toBeUndefined();
  expect(unsupportedSwapFacts.tags).toEqual(["everyday"]);
  expect(unsupportedSwapUncertain).toContain("name Tan tote");

  // 3. packaging -> item paired with item -> packaging in one save.
  const flipFacts = {
    name: "Navy wool coat",
    color: "navy",
    notes: "Navy wool coat with horn buttons.\nBrown garment bag.",
    tags: ["navy", "brown"],
  };
  const flipUncertain = recheckPhotoFacts({
    groupKey: "coat",
    facts: flipFacts,
    images: [
      { id: dustBag, purpose: "packaging" },
      { id: tote, purpose: "item" },
    ],
    memberFields: new Set(),
    sources: [
      {
        groupKey: "coat",
        existing: false,
        facts: { ...flipFacts, tags: [...flipFacts.tags] },
        memberFields: new Set(),
        images: new Map([
          [dustBag, "item"],
          [tote, "packaging"],
        ]),
      },
    ],
    photos: new Map([
      [
        dustBag,
        {
          printed: "",
          description: "Brown garment bag",
        },
      ],
      [
        tote,
        {
          printed: "",
          description: "Navy wool coat with horn buttons",
        },
      ],
    ]),
    brands: [],
  });
  expect(flipFacts.color).toBe("navy");
  expect(flipFacts.notes).toBe("Navy wool coat with horn buttons.");
  expect(flipFacts.tags).toEqual(["navy"]);
  expect(flipUncertain).toEqual([]);
});

it("blocks a chosen entry that moved or belongs to someone else", () => {
  const household = { ownershipMode: "explicit", ownerLedgerPartyId: null };
  const member = { ownershipMode: "explicit", ownerLedgerPartyId: "member" };
  const entry = {
    id: "entry",
    locationId: "closet",
    locationName: "Synthetic closet",
    quantity: 2,
    oneOfAKind: false,
    ...household,
  };
  const add = {
    locationId: "closet",
    quantity: 1,
    mode: "add" as const,
    existingEntryId: "entry",
    anotherCopy: true,
  };
  expect(photoStockBlock(add, [entry])).toBeNull();
  expect(photoStockBlock({ ...add, owner: household }, [entry])).toBeNull();
  expect(photoStockBlock({ ...add, owner: member }, [entry])).toContain(
    "different owner",
  );
  expect(
    photoStockBlock(add, [
      { ...entry, locationId: "dresser", locationName: "Synthetic dresser" },
    ]),
  ).toContain("now in Synthetic dresser");
});

it("checks a complete printed colorway within one OCR entry", () => {
  const match = (color: string, text: string[]) =>
    photoFieldCrossCheck(
      { name: "Synthetic shirt", color, identifiers: [] },
      text,
    ).find((entry) => entry.field === "color")?.mark;
  expect(match("Red", ["Hundred"])).toBe("unknown");
  expect(match("Deep Forest", ["Deep", "Forest"])).toBe("unknown");
  expect(match("Deep Forest", ["Color: Deep-Forest"])).toBe("agree");
});

it.each([
  ["036000291452", "Serial: 9136000291452", false],
  ["036000291452", "UPC: 0 36000 29145 2", true],
  ["96385074", "GTIN: 96385074", true],
])(
  "retains departing GTIN %s only when the other label prints it completely",
  (code, printed, keep) => {
    const departure = imageShortcode.parse("IMG-2222");
    const remaining = imageShortcode.parse("IMG-3333");
    const externalIds = [
      {
        source: "gtin" as const,
        kind: "gtin_14" as const,
        externalId: code.padStart(14, "0"),
      },
    ];
    const facts: NonNullable<Parameters<typeof recheckPhotoFacts>[0]["facts"]> =
      { externalIds };
    recheckPhotoFacts({
      groupKey: "shirt",
      facts,
      images: [{ id: remaining, purpose: "label" }],
      memberFields: new Set(),
      sources: [
        {
          groupKey: "shirt",
          existing: false,
          facts: { externalIds },
          memberFields: new Set(),
          images: new Map([
            [departure, "label"],
            [remaining, "label"],
          ]),
        },
      ],
      photos: new Map([
        [departure, { printed: code, description: "" }],
        [remaining, { printed, description: "" }],
      ]),
      brands: [],
    });
    expect(facts.externalIds).toEqual(keep ? externalIds : undefined);
  },
);
