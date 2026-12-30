import type { MealType } from "@cubby/schemas/meal-classification";

/**
 * A ⌘K quick-add verb, parsed deterministically from the palette text. A
 * draft never writes: the palette shows it, and Enter opens the verb's
 * existing editor seeded with it, where the member confirms.
 */
export type QuickAddDraft =
  | { verb: "buy"; item: string }
  | { verb: "log"; mealType: MealType | null; text: string }
  | { verb: "where"; term: string }
  | {
      verb: "add";
      amount: { value: number; unit: string };
      thing: string;
      place: string | null;
    }
  | { verb: "task"; title: string }
  /** `/recount <thing>`: narrow the palette to Inventory to peek and recount. */
  | { verb: "recount"; term: string }
  /** `/receipt`: open the photo inbox to drop a receipt. */
  | { verb: "receipt" };

export type QuickAddVerb = QuickAddDraft["verb"];

const MEAL_TYPES = [
  "breakfast",
  "brunch",
  "lunch",
  "snack",
  "dinner",
  "dessert",
] as const satisfies readonly MealType[];

const isMealType = (value: string): value is (typeof MEAL_TYPES)[number] =>
  MEAL_TYPES.some((type) => type === value);

/** Examples the empty palette offers, one per verb. */
export const QUICK_ADD_EXAMPLES: readonly {
  verb: QuickAddVerb;
  text: string;
  label: string;
}[] = [
  {
    verb: "add",
    text: "add 2 lb flour → pantry",
    label: "Add stock at a place",
  },
  { verb: "buy", text: "buy eggs", label: "Task to buy something" },
  { verb: "log", text: "log lunch: lentil soup", label: "Log a meal" },
  {
    verb: "where",
    text: "where's the drill",
    label: "Find where something is",
  },
  { verb: "task", text: "task fix gate latch", label: "New task" },
];

/**
 * The universal composer's slash commands. Each one is sugar over a verb the
 * palette already owns, so `/meal` and `log` draft the same Meal.
 */
const SLASH_COMMANDS = [
  { command: "meal", label: "Log a meal", example: "/meal lunch: lentil soup" },
  {
    command: "recount",
    label: "Recount pantry stock",
    example: "/recount flour",
  },
  { command: "receipt", label: "Drop a receipt photo", example: "/receipt" },
  { command: "task", label: "New task", example: "/task fix gate latch" },
] as const;

export type SlashCommand = (typeof SLASH_COMMANDS)[number];

/**
 * The slash commands a partial `/` entry can still become: `/` lists all four,
 * `/re` narrows to `/recount` and `/receipt`. Null when the text is not a
 * bare slash prefix (a complete command with arguments parses as a draft).
 */
export function matchingSlashCommands(input: string): SlashCommand[] | null {
  const text = input.trim();
  if (!text.startsWith("/") || /\s/.test(text)) return null;
  const prefix = text.slice(1).toLocaleLowerCase();
  return SLASH_COMMANDS.filter((entry) => entry.command.startsWith(prefix));
}

/** A unit glued to the number: `2lb`, `1.5kg`. */
const GLUED_AMOUNT = /^(\d+(?:\.\d+)?)([a-z]+)$/i;
const NUMBER = /^\d+(?:\.\d+)?$/;
/** The place arrow, or the last spelled-out preposition before a place. */
const PLACE_ARROW = /\s*(?:→|->|=>)\s*/;
const PLACE_WORD = /\s+(?:to|in|into|at|on)\s+(?!.*\s(?:to|in|into|at|on)\s)/i;

function parseAdd(rest: string): QuickAddDraft | null {
  let body = rest;
  let place: string | null = null;
  const arrow = PLACE_ARROW.exec(body);
  const word = arrow ? null : PLACE_WORD.exec(body);
  const split = arrow ?? word;
  if (split) {
    place = body.slice(split.index + split[0].length).trim() || null;
    body = body.slice(0, split.index).trim();
  }
  const words = body.split(/\s+/).filter(Boolean);
  const [first, second, ...others] = words;
  if (!first) return null;
  const glued = GLUED_AMOUNT.exec(first);
  let value: number;
  let unit: string;
  let thingWords: string[];
  if (glued?.[1] && glued[2]) {
    value = Number(glued[1]);
    unit = glued[2].toLowerCase();
    thingWords = [second, ...others].filter((part) => part !== undefined);
  } else if (NUMBER.test(first)) {
    value = Number(first);
    // `add <N> <unit> <thing>`; a single word after the number is the thing.
    if (others.length > 0 && second) {
      unit = second.toLowerCase();
      thingWords = others;
    } else {
      unit = "each";
      thingWords = second ? [second] : [];
    }
  } else return null;
  const thing = thingWords.join(" ").trim();
  if (!thing || !Number.isFinite(value) || value <= 0) return null;
  return { verb: "add", amount: { value, unit }, thing, place };
}

function parseSlashCommand(text: string): QuickAddDraft | null {
  const match = /^\/([a-z]+)(?:\s+(.*))?$/i.exec(text);
  const command = match?.[1]?.toLowerCase();
  const rest = match?.[2]?.trim() ?? "";
  if (command === "receipt") return rest ? null : { verb: "receipt" };
  if (!rest) return null;
  if (command === "meal") return parseQuickAdd(`log ${rest}`);
  if (command === "task") return { verb: "task", title: rest };
  if (command === "recount") return { verb: "recount", term: rest };
  return null;
}

/**
 * Parse one of the quick-add verbs or `/` commands, or null when the text is
 * ordinary search. Case-insensitive; a verb with nothing after it is not a
 * draft (except `/receipt`, which takes no argument).
 */
export function parseQuickAdd(input: string): QuickAddDraft | null {
  const text = input.trim();
  if (text.startsWith("/")) return parseSlashCommand(text);
  const where =
    /^where(?:'s|’s|s|\s+is|\s+are)\s+(?:the\s+|my\s+|our\s+)?(.+?)\??$/i.exec(
      text,
    );
  if (where?.[1]) return { verb: "where", term: where[1].trim() };
  const match = /^(buy|log|add|task)\s+(.+)$/i.exec(text);
  if (!match?.[1] || !match[2]) return null;
  const verb = match[1].toLowerCase();
  const rest = match[2].trim();
  if (verb === "buy") return { verb: "buy", item: rest };
  if (verb === "task") return { verb: "task", title: rest };
  if (verb === "add") return parseAdd(rest);
  const meal = /^([a-z]+)\s*(?::\s*|\s+)(.+)$/i.exec(rest);
  const type = meal?.[1]?.toLowerCase();
  if (meal?.[2] && type && isMealType(type))
    return { verb: "log", mealType: type, text: meal[2].trim() };
  const bare = rest.toLowerCase().replace(/:$/, "");
  if (isMealType(bare)) return null;
  return { verb: "log", mealType: null, text: rest };
}
