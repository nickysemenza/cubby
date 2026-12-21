import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import { locationTypeValues } from "@cubby/schemas/values/location-type-theme";
import { COST_TYPE_LABELS, costTypeValues } from "../expense-fields.js";
import {
  EXPENSE_LINE_BASIS_LABELS,
  EXPENSE_LINE_KIND_LABELS,
  expenseLineBasisValues,
  expenseLineKindValues,
} from "../expense-line-kind.js";
import {
  LEDGER_PARTY_KIND_LABELS,
  ledgerPartyKindValues,
} from "../ledger-party-fields.js";
import {
  MEAL_KIND_LABELS,
  MEAL_TYPE_LABELS,
  mealKindValues,
  mealTypeValues,
} from "../meal-classification.js";
import {
  PRODUCT_KIND_LABELS,
  PRODUCT_PACKAGE_FORM_LABELS,
  productKindValues,
  productPackageFormValues,
} from "../product-fields.js";
import {
  PROJECT_STATUS_LABELS,
  projectKindValues,
  projectStatusValues,
} from "../project-fields.js";
import {
  TASK_STATUS_LABELS,
  TRADE_LABELS,
  taskStatusValues,
  tradeValues,
} from "../task-fields.js";

const location_typeDescriptions = {
  house: "The complete household or property: Home",
  room: "Large spaces in a building: workshop, garage, kitchen, office, bedroom, basement, attic",
  area: "Zones or sections within rooms: workbench area, cutting station, charging station, reading nook",
  shelf:
    "Horizontal storage surfaces: top shelf, shelf 3, wall shelf, closet shelf",
  cabinet:
    "Enclosed storage with doors: tool cabinet, kitchen cabinet, medicine cabinet",
  drawer: "Pull-out compartments: desk drawer, toolbox drawer, kitchen drawer",
  // Crates and totes deliberately have no type of their own any more: they are
  // Products, and a location that is one carries `productId` instead. The
  // classifier should reach for `box` and let the operator attach the SKU.
  box: "Cardboard or plastic boxes, crates and totes: shipping box, storage box, parts box, stackable crate",
  bag: "Fabric or plastic bags: tool bag, shopping bag, parts bag",
  table: "Work surfaces: workbench, desk, countertop, craft table",
  cart: "Mobile storage with wheels: tool cart, utility cart, rolling cart",
  bed: "Outdoor in-ground or raised garden beds: raised bed 1, front garden bed",
  planter:
    "Outdoor pots and containers for growing: patio planter, hanging planter",
  // Never offered to the model: `furniture` is what the server stores for a
  // location that is an instance of a catalogued Product (it needs a productId).
  furniture:
    "A specific catalogued product used as a place: a labelled tote, bin or rack",
};
const tradeDescriptions = {
  planning: "Design, permits, estimates, and pre-work decisions",
  demolition: "Teardown, removal, and job-site cleanup of what's replaced",
  building: "Framing, structural carpentry, and rough construction",
  drywall: "Hanging, taping, mudding, and patching drywall",
  electrical:
    "Wiring, outlets, switches, lighting fixtures, breakers, low-voltage",
  plumbing: "Pipes, fixtures, drains, water heaters, supply and waste lines",
  mechanical: "HVAC, ductwork, furnaces, heat pumps, ventilation",
  cabinetry: "Built-in and freestanding cabinets, cabinet hardware and install",
  countertop: "Countertop fabrication, templating, and installation",
  flooring: "Subfloor, tile, hardwood, carpet, and floor finishing",
  millwork: "Trim, molding, doors, casing, and finish carpentry",
  finishes: "Paint, stain, caulk, and other surface finishing",
  appliances:
    "Major appliances (refrigerator, range, washer, dishwasher): selection and install; delivery is logistics",
  landscaping: "Yard work, planting, hardscape, irrigation, fencing",
  logistics:
    "Delivery, pickup, transport, hauling, storage, and job-site coordination, regardless of the trade served",
  metalworking: "Welding, fabrication, and metal machining",
  crafts: "Arts, crafts, and small hand-made projects",
  auto: "Vehicle maintenance, repair, and parts",
  travel: "Airfare, lodging, car rental, and trip taxes and fees",
  other: "Anything that doesn't fit a listed trade",
};
const cost_typeDescriptions = {
  materials:
    "Physical goods consumed by or installed in the work: lumber, fixtures, fasteners, finishes",
  tools:
    "Durable goods bought or rented that outlast the job, including equipment, cases, and accessories; not consumed or installed materials",
  services: "Paid labor, delivery, permits, or other non-material services",
};
const project_kindDescriptions = {
  furniture: "Building or restoring a piece of furniture",
  workshop:
    "Shop infrastructure, tooling, and workspace setup, including workbenches, jigs, and tool storage",
  household:
    "Standalone home maintenance, repair, or replacement, including ceiling lights and furnaces; general household projects not remodeling a room or structure",
  residence:
    "Living at one address for a period of time, including rent, deposits, and shared bills",
  renovation:
    "Remodeling a room or structure, including permanent outdoor construction, paving, retaining walls, and irrigation infrastructure; not standalone home maintenance, repair, or replacement",
  garden:
    "Growing plants, planting, and plant care; not permanent construction",
  trip: "Travel and trip planning",
  software:
    "Software development, homelab infrastructure, and technical tooling",
};
const meal_typeDescriptions = {
  breakfast: "Morning meal",
  brunch: "Late-morning meal combining breakfast and lunch",
  lunch: "Midday meal",
  snack: "A small bite between meals",
  dinner: "Evening meal",
  dessert: "A sweet course, usually after dinner",
};
const meal_kindDescriptions = {
  cooked: "Cooked at home from a recipe",
  leftovers: "Reheated food from an earlier meal",
  eating_out: "Eaten at a restaurant",
  takeout: "Ordered for pickup or delivery",
  other: "Doesn't fit a listed kind",
};
type Presentation = {
  role: "status" | "category";
  color: import("@cubby/schemas/values/enum-palette").ColorToken;
  glyph?: Glyph;
  /** The expected value native rows leave unsaid. */
  quiet?: true;
  /** A terminal value: a passed deadline on a closed record is not overdue. */
  closed?: true;
  /** The state phase; unset derives it from `closed` (`optionPhase`). */
  phase?: import("./definition/primitives").EntityPhase;
  /** The stage word a state option draws as. */
  stage?: import("../field-provenance").RecordStage;
};
/**
 * Marks `value` as the roster's quiet option. Controls carry it; filter presets share the
 * plain roster, which has no quiet value.
 */
export const withQuiet = <Option extends { value: string }>(
  options: readonly Option[],
  value: Option["value"],
) =>
  options.map((option) =>
    option.value === value ? { ...option, quiet: true as const } : option,
  );

const labeled = <Value extends string>(
  values: readonly Value[],
  labels: Record<Value, string>,
  presentation: Presentation | Record<Value, Presentation>,
  descriptions?: Record<Value, string>,
) =>
  values.map((value) => ({
    value,
    label: labels[value],
    ...("role" in presentation ? presentation : presentation[value]),
    ...(descriptions ? { description: descriptions[value] } : {}),
  }));

type Glyph = CrossPlatformIconName;

/** Attaches each value's glyph (a cross-platform `packages/schemas/src/values/icons.ts` name). */
const withGlyphs = <Value extends string, Option extends { value: Value }>(
  options: readonly Option[],
  glyphs: Record<Value, Glyph>,
) => options.map((option) => ({ ...option, glyph: glyphs[option.value] }));

const tradeGlyphs = {
  planning: "planning",
  demolition: "demolition",
  building: "construction",
  drywall: "drywall",
  electrical: "electrical",
  plumbing: "plumbing",
  mechanical: "mechanical",
  cabinetry: "cabinetry",
  countertop: "countertop",
  flooring: "flooring",
  millwork: "millwork",
  finishes: "finishes",
  appliances: "appliances",
  landscaping: "landscaping",
  logistics: "logistics",
  metalworking: "metalworking",
  crafts: "crafts",
  auto: "auto",
  travel: "travel",
  other: "shapes",
} satisfies Record<(typeof tradeValues)[number], Glyph>;

/** Form-factor glyphs; a `furniture` location shows its SKU's category mark where known. */
const locationTypeGlyphs = {
  house: "house",
  room: "room",
  area: "area",
  bed: "bed",
  planter: "planter",
  bag: "bag",
  box: "cabinet",
  shelf: "shelf",
  table: "table",
  drawer: "drawer",
  cart: "purchase",
  cabinet: "cabinet",
  furniture: "furniture",
} satisfies Record<(typeof locationTypeValues)[number], Glyph>;

const expenseLineKindGlyphs = {
  unclassified: "unknown",
  principal: "purchases",
  tax: "tax",
  shipping: "logistics",
  discount: "discount",
  fee: "fee",
  tip: "tip",
  other_adjustment: "adjust",
} satisfies Record<(typeof expenseLineKindValues)[number], Glyph>;

const expenseLineBasisGlyphs = {
  item_line: "list",
  allocation: "split",
} satisfies Record<(typeof expenseLineBasisValues)[number], Glyph>;

const costTypeGlyphs = {
  materials: "item",
  tools: "tools",
  services: "services",
} satisfies Record<(typeof costTypeValues)[number], Glyph>;

const mealTypeGlyphs = {
  breakfast: "breakfast",
  brunch: "brunch",
  lunch: "lunch",
  snack: "snack",
  dinner: "dinner",
  dessert: "dessert",
} satisfies Record<(typeof mealTypeValues)[number], Glyph>;

const mealKindGlyphs = {
  cooked: "recipe",
  leftovers: "history",
  eating_out: "food",
  takeout: "purchases",
  other: "other",
} satisfies Record<(typeof mealKindValues)[number], Glyph>;

const projectKindGlyphs = {
  furniture: "furniture",
  workshop: "tools",
  household: "household",
  residence: "house",
  renovation: "construction",
  garden: "garden",
  trip: "travel",
  software: "terminal",
} satisfies Record<(typeof projectKindValues)[number], Glyph>;

const ledgerPartyKindGlyphs = {
  member: "person",
  guest: "account",
  household: "people",
} satisfies Record<(typeof ledgerPartyKindValues)[number], Glyph>;

const productKindGlyphs = {
  consumable: "shoppingList",
  durable: "tools",
} satisfies Record<(typeof productKindValues)[number], Glyph>;

const expenseLineKindDescriptions = {
  unclassified: "Receipt role is unresolved and needs review",
  principal: "The main item or service purchased",
  tax: "Sales tax or other tax charges",
  shipping: "Shipping, delivery, or freight charges",
  discount: "Discounts, coupons, or promotional reductions",
  fee: "Processing, handling, or service fees",
  tip: "Tips or gratuity",
  other_adjustment: "Other receipt adjustments that don't fit above",
} satisfies Record<(typeof expenseLineKindValues)[number], string>;

/** Contextual rosters own labels, presentation and descriptions for both clients. */
export const selectControlOptions = {
  locationType: withGlyphs(
    labeled(
      locationTypeValues,
      {
        house: "house",
        room: "room",
        area: "area",
        bed: "bed",
        planter: "planter",
        bag: "bag",
        box: "box",
        shelf: "shelf",
        table: "table",
        drawer: "drawer",
        cart: "cart",
        cabinet: "cabinet",
        furniture: "furniture",
      },
      {
        role: "category",
        color: "domain-house",
        glyph: "shapes",
      },
      location_typeDescriptions,
    ),
    locationTypeGlyphs,
  ).map((option) => ({
    ...option,
    color:
      option.value === "bed" || option.value === "planter"
        ? ("domain-garden" as const)
        : option.color,
  })),
  mealType: withGlyphs(
    labeled(
      mealTypeValues,
      MEAL_TYPE_LABELS,
      {
        role: "category",
        color: "domain-cook",
        glyph: "food",
      },
      meal_typeDescriptions,
    ),
    mealTypeGlyphs,
  ),
  mealKind: withGlyphs(
    labeled(
      mealKindValues,
      MEAL_KIND_LABELS,
      {
        role: "category",
        color: "domain-cook",
        glyph: "food",
      },
      meal_kindDescriptions,
    ),
    mealKindGlyphs,
  ),
  ledgerPartyKind: withGlyphs(
    labeled(ledgerPartyKindValues, LEDGER_PARTY_KIND_LABELS, {
      role: "category",
      color: "domain-finance",
      glyph: "people",
    }),
    ledgerPartyKindGlyphs,
  ),
  projectStatus: labeled(projectStatusValues, PROJECT_STATUS_LABELS, {
    planning: { stage: "waiting", role: "status", color: "neutral-status" },
    not_started: { stage: "waiting", role: "status", color: "neutral-status" },
    in_progress: {
      stage: "working",
      role: "status",
      color: "info",
      quiet: true,
    },
    done: { stage: "done", role: "status", color: "positive", closed: true },
  }),
  projectKind: withGlyphs(
    labeled(
      projectKindValues,
      {
        furniture: "Furniture",
        workshop: "Workshop",
        household: "Household",
        residence: "Residence",
        renovation: "Renovation",
        garden: "Garden",
        trip: "Trip",
        software: "Software",
      },
      { role: "category", color: "domain-house", glyph: "project" },
      project_kindDescriptions,
    ),
    projectKindGlyphs,
  ).map((option) => {
    const colorByKind = {
      furniture: "category-2",
      workshop: "category-7",
      household: "domain-house",
      residence: "category-6",
      renovation: "category-5",
      garden: "domain-garden",
      trip: "category-1",
      software: "category-3",
    } as const;
    return {
      ...option,
      color: colorByKind[option.value],
    };
  }),
  taskStatus: labeled(taskStatusValues, TASK_STATUS_LABELS, {
    not_started: {
      stage: "waiting",
      role: "status",
      color: "neutral-status",
      quiet: true,
    },
    later: { stage: "waiting", role: "status", color: "warning" },
    in_progress: { stage: "working", role: "status", color: "info" },
    blocked: { stage: "stuck", role: "status", color: "destructive" },
    done: { stage: "done", role: "status", color: "positive", closed: true },
  }),
  trade: withGlyphs(
    labeled(
      tradeValues,
      TRADE_LABELS,
      {
        role: "category",
        color: "domain-house",
        glyph: "shapes",
      },
      tradeDescriptions,
    ),
    tradeGlyphs,
  ).map((option) => ({
    ...option,
    color:
      option.value === "landscaping"
        ? ("domain-garden" as const)
        : option.color,
  })),
  productKind: withGlyphs(
    labeled(productKindValues, PRODUCT_KIND_LABELS, {
      role: "category",
      color: "domain-pantry",
      glyph: "item",
    }),
    productKindGlyphs,
  ),
  productPackageForm: labeled(
    productPackageFormValues,
    PRODUCT_PACKAGE_FORM_LABELS,
    {
      role: "category",
      color: "domain-pantry",
      glyph: "item",
    },
  ),
  expenseLineKind: withGlyphs(
    labeled(
      expenseLineKindValues,
      EXPENSE_LINE_KIND_LABELS,
      {
        role: "category",
        color: "domain-finance",
        glyph: "receipt",
      },
      expenseLineKindDescriptions,
    ),
    expenseLineKindGlyphs,
  ),
  expenseLineBasis: withGlyphs(
    labeled(expenseLineBasisValues, EXPENSE_LINE_BASIS_LABELS, {
      role: "category",
      color: "domain-finance",
      glyph: "list",
    }),
    expenseLineBasisGlyphs,
  ),
  costType: withGlyphs(
    labeled(
      costTypeValues,
      COST_TYPE_LABELS,
      {
        role: "category",
        color: "domain-house",
        glyph: "tools",
      },
      cost_typeDescriptions,
    ),
    costTypeGlyphs,
  ),
} as const;
