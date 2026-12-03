import { z } from "zod";

/** A source-specific, intentionally non-prescriptive planting recommendation. */
const gardenGuideMethod = z.enum([
  "sow",
  "direct-sow",
  "transplant",
  "root",
  "set",
  "tuber",
  "rhizome",
  "bare-root",
  "unspecified",
]);
export type GardenGuideMethod = z.infer<typeof gardenGuideMethod>;

const gardenGuideMicroclimate = z.enum([
  "sunny",
  "foggy",
  "bay-area",
  "unspecified",
]);
export type GardenGuideMicroclimate = z.infer<typeof gardenGuideMicroclimate>;

const gardenGuideMonthPart = z.enum(["weeks-1-2", "weeks-3-4"]);

const guideKey = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const month = z.number().int().min(1).max(12);

const gardenGuideSource = z.object({
  id: guideKey,
  name: z.string().min(1),
  url: z.url(),
  /** The document/page date supplied by the publisher, when available. */
  publishedOrRevised: z.string().min(1).nullable(),
  reviewedAt: z.iso.date(),
  /** Explicitly records material upstream copying so it is not treated as a vote. */
  basedOn: z.array(z.string().min(1)),
  notes: z.string().min(1).nullable(),
});

const gardenGuideWindow = z.object({
  sourceId: guideKey,
  microclimate: gardenGuideMicroclimate,
  method: gardenGuideMethod,
  months: z.array(month).min(1),
  /** Applies to every month in this window. Split a window when a source varies. */
  monthPart: gardenGuideMonthPart.nullable(),
  notes: z.string().min(1).nullable(),
});
export type GardenGuideWindow = z.infer<typeof gardenGuideWindow>;

const gardenGuide = z.object({
  key: guideKey,
  name: z.string().min(1),
  aliases: z.array(z.string().min(1)),
  windows: z.array(gardenGuideWindow).min(1),
  notes: z.string().min(1).nullable(),
});

/** @public Names a generated native model. */
export const gardenGuidesDocument = z
  .object({
    schemaVersion: z.literal(1),
    sources: z.array(gardenGuideSource).min(1),
    guides: z.array(gardenGuide).min(1),
  })
  .superRefine((document, context) => {
    const sourceIds = new Set<string>();
    for (const [index, source] of document.sources.entries()) {
      if (sourceIds.has(source.id)) {
        context.addIssue({
          code: "custom",
          path: ["sources", index, "id"],
          message: `Duplicate garden-guide source id: ${source.id}`,
        });
      }
      sourceIds.add(source.id);
    }

    const guideKeys = new Set<string>();
    for (const [guideIndex, guide] of document.guides.entries()) {
      if (guideKeys.has(guide.key)) {
        context.addIssue({
          code: "custom",
          path: ["guides", guideIndex, "key"],
          message: `Duplicate garden-guide key: ${guide.key}`,
        });
      }
      guideKeys.add(guide.key);

      for (const [windowIndex, window] of guide.windows.entries()) {
        if (!sourceIds.has(window.sourceId)) {
          context.addIssue({
            code: "custom",
            path: ["guides", guideIndex, "windows", windowIndex, "sourceId"],
            message: `Unknown garden-guide source id: ${window.sourceId}`,
          });
        }
        if (new Set(window.months).size !== window.months.length) {
          context.addIssue({
            code: "custom",
            path: ["guides", guideIndex, "windows", windowIndex, "months"],
            message: "A garden-guide window cannot repeat a month",
          });
        }
      }
    }
  });
/** The unparsed input shape — checked with `satisfies` by `apps/web/src/lib/garden-guides.ts` at compile time. */
export type GardenGuidesDocumentInput = z.input<typeof gardenGuidesDocument>;

const gardenGuideKeys = [
  "artichoke",
  "basil",
  "bean-fava",
  "bean-runner",
  "bean-snap",
  "beet",
  "broccoli",
  "brussels-sprout",
  "cabbage",
  "carrot",
  "cauliflower",
  "celery",
  "chard",
  "collard",
  "corn",
  "cucumber",
  "eggplant",
  "garlic",
  "kale",
  "kohlrabi",
  "leek",
  "lettuce",
  "mustard",
  "onion",
  "parsnip",
  "pea",
  "pepper",
  "potato",
  "radish",
  "rhubarb",
  "shallot",
  "spinach",
  "squash-summer",
  "squash-winter",
  "sunflower",
  "tomato",
  "turnip",
  "melon",
  "pumpkin",
  "rutabaga",
  "watermelon",
] as const;

/** Crops with practice data in `apps/web/src/lib/garden-practice.ts` but no citable source window yet. */
const gardenPracticeOnlyKeys = [
  "asian-greens",
  "broccoli-raab",
  "cilantro",
  "dill",
  "parsley",
  "sorrel",
  "shiso",
  "tomatillo",
  "epazote",
  "fenugreek",
  "scallion",
  "bean-yardlong",
  "saffron",
  "celery-leaf",
  "alyssum",
  "nasturtium",
  "marigold",
  "mint",
  "thyme",
  "oregano",
  "mexican-oregano",
  "chives",
  "garlic-chives",
  "rau-ram",
  "hoja-santa",
  "strawberry",
  "passion-fruit",
  "citrus",
  "curry-leaf",
  "sichuan-pepper",
  "plum",
  "poppy",
] as const;

/** Every crop key a Plant may carry: source guide keys plus practice-only keys. */
export const gardenCropKeys = [
  ...gardenGuideKeys,
  ...gardenPracticeOnlyKeys,
] as const;
export const gardenCropKey = z.enum(gardenCropKeys);
export type GardenCropKey = z.infer<typeof gardenCropKey>;

const gardenStart = z.enum(["direct", "tray", "indoor", "bought"]);

const days = z.number().int().positive();
const dayRange = z
  .tuple([days, days])
  .refine(([min, max]) => min <= max, "min must not exceed max");

export const gardenPracticeSource = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  url: z.url(),
  reviewedAt: z.iso.date(),
});

export const gardenPracticeEntry = z.object({
  /** Required for practice-only keys; guide keys take the guide's name. */
  name: z.string().min(1).optional(),
  starts: z.array(gardenStart).min(1),
  successionWeeks: z.number().int().positive().nullable(),
  maturity: z
    .object({
      fromSow: dayRange.nullable(),
      fromTransplant: dayRange.nullable(),
      source: z.string().min(1),
      note: z.string().min(1).optional(),
    })
    .nullable(),
});
export type GardenPracticeEntry = z.infer<typeof gardenPracticeEntry>;

const gardenCropLabels: Record<GardenCropKey, string> = {
  artichoke: "Artichoke",
  basil: "Basil",
  "bean-fava": "Fava bean",
  "bean-runner": "Runner bean",
  "bean-snap": "Snap bean",
  beet: "Beet",
  broccoli: "Broccoli",
  "brussels-sprout": "Brussels sprout",
  cabbage: "Cabbage",
  carrot: "Carrot",
  cauliflower: "Cauliflower",
  celery: "Celery",
  chard: "Swiss chard",
  collard: "Collard",
  corn: "Early corn",
  cucumber: "Cucumber",
  eggplant: "Eggplant",
  garlic: "Garlic",
  kale: "Kale",
  kohlrabi: "Kohlrabi",
  leek: "Leek",
  lettuce: "Lettuce",
  mustard: "Mustard greens",
  onion: "Onion",
  parsnip: "Parsnip",
  pea: "Pea",
  pepper: "Pepper",
  potato: "Potato",
  radish: "Radish",
  rhubarb: "Rhubarb",
  shallot: "Shallot",
  spinach: "Spinach",
  "squash-summer": "Summer squash",
  "squash-winter": "Winter squash",
  sunflower: "Sunflower",
  tomato: "Tomato",
  turnip: "Turnip",
  melon: "Melon",
  pumpkin: "Pumpkin",
  rutabaga: "Rutabaga",
  watermelon: "Watermelon",
  "asian-greens": "Asian greens",
  "broccoli-raab": "Broccoli raab",
  cilantro: "Cilantro",
  dill: "Dill",
  parsley: "Parsley",
  sorrel: "Sorrel",
  shiso: "Shiso",
  tomatillo: "Tomatillo",
  epazote: "Epazote",
  fenugreek: "Fenugreek",
  scallion: "Scallion",
  "bean-yardlong": "Yardlong bean",
  saffron: "Saffron",
  "celery-leaf": "Leaf celery",
  alyssum: "Alyssum",
  nasturtium: "Nasturtium",
  marigold: "Marigold",
  mint: "Mint",
  thyme: "Thyme",
  oregano: "Oregano",
  "mexican-oregano": "Mexican oregano",
  chives: "Chives",
  "garlic-chives": "Garlic chives",
  "rau-ram": "Vietnamese coriander",
  "hoja-santa": "Hoja santa",
  strawberry: "Strawberry",
  "passion-fruit": "Passion fruit",
  citrus: "Citrus",
  "curry-leaf": "Curry leaf",
  "sichuan-pepper": "Sichuan pepper",
  plum: "Plum",
  poppy: "Poppy",
};

/** Display label for a crop key. */
export const gardenCropLabel = (key: GardenCropKey): string =>
  gardenCropLabels[key];
