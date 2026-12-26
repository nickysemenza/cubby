/**
 * What a regrouped photo takes with it. Photo facts carry no per-photo source,
 * so when a photo leaves a group (or stops being its label) each unchanged
 * fact is compared with the text of the photos that left and of those that
 * stayed: supported only by a departed label → cleared; supported by neither →
 * kept and flagged. Facts a member entered, changed or cleared stay put.
 */
import { normalizeGtin } from "@cubby/schemas/external-id";
import type {
  PhotoGroupProposal,
  PhotoGroupProposalGroup,
  PhotoGroupReview,
} from "@cubby/schemas/photo-import-run";
import { brandNameKey } from "@cubby/schemas/vendor";

import {
  correctnessTokens,
  readPrintedSizes,
  relateSizes,
  withoutLabelNumbers,
} from "~/domains/photo-import/server/repo/photo-correctness";
import { normalizeSizeValue } from "~/domains/product/server/repo/proven-identity";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

type PhotoFacts = NonNullable<PhotoGroupReview["productChanges"]>;
type Purpose = "item" | "label";
export type PhotoEvidenceText = {
  /** Legible print: OCR and label readings. */
  printed: string;
  /** What the photo shows, in prose. */
  description: string;
};

/** One stored group these photos came from. */
export type PhotoFactSource = {
  groupKey: string;
  facts: PhotoFacts;
  memberFields: ReadonlySet<string>;
  images: ReadonlyMap<string, Purpose>;
};

const FACT_LABELS = {
  brandId: "brand",
  brandCreate: "brand",
  model: "model",
  size: "size",
  color: "color",
  fit: "fit",
  materialComposition: "fabric",
  careInstructions: "care",
} as const;
type TextFact = keyof typeof FACT_LABELS;
// SAFETY: the keys of a literal object.
const TEXT_FACTS = Object.keys(FACT_LABELS) as TextFact[];
/** Seen on the garment itself, so an item photo keeps supporting them. */
const VISIBLE_FACTS: ReadonlySet<TextFact> = new Set(["color", "fit"]);
const MEMBER_FIELDS = [
  "name",
  "categoryId",
  ...TEXT_FACTS,
  "sizeSystem",
  "notes",
  "tags",
] as const satisfies readonly (keyof PhotoFacts)[];

const present = (value: unknown) =>
  value !== null &&
  value !== undefined &&
  value !== "" &&
  !(Array.isArray(value) && value.length === 0);
const same = (left: unknown, right: unknown) =>
  present(left) || present(right)
    ? canonicalJson(jsonSnapshot.parse(left ?? null)) ===
      canonicalJson(jsonSnapshot.parse(right ?? null))
    : true;

const gtinsOf = (facts: PhotoFacts) =>
  (facts.externalIds ?? []).map((id) => id.externalId);
const gtinField = (id: string) => `externalIds:${id}`;

/** Fields this member save changed, on top of those the group already held. */
export function memberHeldFields(
  next: PhotoFacts,
  previous: PhotoFactSource | undefined,
  /** The save swapped new-Product facts for corrections to an existing one, or back. */
  switchedProduct: boolean,
): string[] {
  const before = previous?.facts ?? {};
  const held = new Set<string>();
  for (const field of MEMBER_FIELDS) {
    if (!same(next[field], before[field])) {
      if (present(next[field]) || !switchedProduct) held.add(field);
    } else if (
      previous?.memberFields.has(field) &&
      (present(next[field]) || !switchedProduct)
    )
      held.add(field);
  }
  const known = new Set(gtinsOf(before));
  for (const id of gtinsOf(next))
    if (!known.has(id) || previous?.memberFields.has(gtinField(id)))
      held.add(gtinField(id));
  return [...held];
}

const STOPWORDS = new Set(
  "the and with for from this that has have are was its not only very size color made shirt item label tag photo".split(
    " ",
  ),
);
const tokenKey = (token: string) => token.replace(/[^\p{L}\p{N}]/gu, "");
const words = (text: string) =>
  new Set(
    correctnessTokens(text)
      .flatMap((token) => [token, ...token.split(/[./-]/)])
      .map(tokenKey)
      .filter(Boolean),
  );
const distinctive = (text: string) =>
  [...new Set(correctnessTokens(text).map(tokenKey))].filter(
    (token) => (token.length >= 3 || /\d/.test(token)) && !STOPWORDS.has(token),
  );

/** `departed` prints a distinctive word of `text` that nothing left prints. */
function leanedOn(text: string, departed: string, staying: string): boolean {
  const gone = words(departed);
  const kept = words(staying);
  return distinctive(text).some((token) => gone.has(token) && !kept.has(token));
}

const digits = (text: string) => text.replace(/(?<=\d)[ \t-]+(?=\d)/g, "");
const printsGtin = (text: string, gtin: string) =>
  digits(text).includes(gtin.replace(/^0+/, ""));

function supports(
  field: TextFact,
  facts: PhotoFacts,
  text: string,
  photoIds: readonly string[],
  brands: NonNullable<PhotoGroupProposal["brandEvidence"]>,
): boolean {
  if (field === "brandId")
    return brands.some(
      (brand) =>
        brand.matches.some((match) => match.id === facts.brandId) &&
        brand.imageIds.some((id) => photoIds.includes(id)),
    );
  if (field === "brandCreate")
    return ` ${brandNameKey(text)} `.includes(
      ` ${brandNameKey(facts.brandCreate!.name)} `,
    );
  const value = facts[field]!;
  if (field === "size") {
    const saved = normalizeSizeValue(value, facts.sizeSystem);
    // "MEN'S" is not a size S, so only a number may match as a bare word.
    return (
      saved.size !== null &&
      (relateSizes(readPrintedSizes(text), [saved]) === "same" ||
        (/\d/.test(value) &&
          words(withoutLabelNumbers(text)).has(tokenKey(value.toLowerCase()))))
    );
  }
  const printed = words(text);
  const wanted = correctnessTokens(value).map(tokenKey).filter(Boolean);
  const found = wanted.filter((token) => printed.has(token)).length;
  // Care prose is often paraphrased; the other facts are printed verbatim.
  return (
    wanted.length > 0 &&
    found / wanted.length >= (field === "careInstructions" ? 0.6 : 1)
  );
}

/** Photos of a stored group that its successor no longer holds as they were. */
export function photoDeparture(
  before: ReadonlyMap<string, Purpose>,
  current: ReadonlyMap<string, Purpose>,
) {
  const departed = [...before.keys()].filter((id) => !current.has(id));
  const departedLabels = departed.filter((id) => before.get(id) === "label");
  const relabelled = [...before].flatMap(([id, purpose]) =>
    purpose === "label" && current.get(id) === "item" ? [id] : [],
  );
  return {
    departed,
    departedLabels,
    relabelled,
    /** What left, or the lack of any label now, could undermine any fact. */
    doubtful:
      departedLabels.length > 0 ||
      relabelled.length > 0 ||
      (departed.length > 0 && ![...current.values()].includes("label")),
  };
}
type Departure = ReturnType<typeof photoDeparture>;

/**
 * Drops unsupported facts from `facts` in place and returns the ones kept
 * without support, phrased for the reviewer. `sources` are the stored groups
 * these photos came from.
 */
export function recheckPhotoFacts(input: {
  groupKey: string;
  facts: PhotoFacts;
  images: PhotoGroupProposalGroup["images"];
  memberFields: ReadonlySet<string>;
  sources: readonly PhotoFactSource[];
  photos: ReadonlyMap<string, PhotoEvidenceText>;
  brands: NonNullable<PhotoGroupProposal["brandEvidence"]>;
}): string[] {
  const { facts, sources, photos } = input;
  const current = new Map<string, Purpose>(
    input.images.map((image) => [image.id, image.purpose]),
  );
  const own = sources.find((source) => source.groupKey === input.groupKey);
  const itemRemains = [...current.values()].includes("item");
  const text = (ids: readonly string[], described = false) =>
    ids
      .flatMap((id) => {
        const photo = photos.get(id);
        return photo
          ? [photo.printed, ...(described ? [photo.description] : [])]
          : [];
      })
      .join("\n");

  /**
   * Where an unchanged value came from; null when this save asserts it, when
   * the member holds it here, or when none of its photos left.
   */
  const originOf = (field: string, matches: (from: PhotoFacts) => boolean) => {
    if (input.memberFields.has(field)) return null;
    const source =
      own && matches(own.facts)
        ? own
        : sources.find((from) => matches(from.facts));
    if (!source) return null;
    const departure = photoDeparture(source.images, current);
    if (!departure.departed.length && !departure.relabelled.length) return null;
    return { ...departure, heldElsewhere: source.memberFields.has(field) };
  };
  const stayingIds = (departure: Departure) =>
    [...current.keys()].filter((id) => !departure.relabelled.includes(id));

  const uncertain: string[] = [];
  const flag = (label: string, value?: string | null) =>
    uncertain.push(
      value ? `${label} ${value.replace(/\s+/g, " ").slice(0, 80)}` : label,
    );

  for (const field of TEXT_FACTS) {
    if (!present(facts[field])) continue;
    const origin = originOf(field, (from) => same(from[field], facts[field]));
    if (!origin) continue;
    const visible = VISIBLE_FACTS.has(field);
    const backed = (ids: readonly string[], described = false) =>
      ids.length > 0 &&
      supports(field, facts, text(ids, described), ids, input.brands);
    if (backed(stayingIds(origin), visible)) continue;
    const gone =
      !backed(origin.relabelled) &&
      backed(visible ? origin.departedLabels : origin.departed);
    if (gone && !origin.heldElsewhere) {
      delete facts[field];
      if (field === "size" && !input.memberFields.has("sizeSystem"))
        delete facts.sizeSystem;
      continue;
    }
    if (gone || (origin.doubtful && !(visible && itemRemains))) {
      const value = facts[field];
      flag(FACT_LABELS[field], typeof value === "string" ? value : null);
    }
  }

  if (facts.externalIds?.length) {
    // A barcode proves a match, so an unsupported one never stays.
    const kept = facts.externalIds.filter(({ externalId }) => {
      const origin = originOf(gtinField(externalId), (from) =>
        gtinsOf(from).includes(externalId),
      );
      if (!origin || printsGtin(text(stayingIds(origin)), externalId))
        return true;
      if (origin.heldElsewhere) {
        flag("barcode");
        return true;
      }
      return !origin.doubtful && !printsGtin(text(origin.departed), externalId);
    });
    if (kept.length) facts.externalIds = kept;
    else delete facts.externalIds;
  }

  const notesOrigin =
    facts.notes && originOf("notes", (from) => from.notes === facts.notes);
  if (facts.notes && notesOrigin) {
    const staying = text(stayingIds(notesOrigin), true);
    const departed = text(notesOrigin.departed);
    const parts = facts.notes.split(/(?<=[.;!?])\s+|\n+/);
    const kept = notesOrigin.heldElsewhere
      ? parts
      : parts.filter((part) => !leanedOn(part, departed, staying));
    if (kept.length < parts.length) {
      if (kept.length) facts.notes = kept.join("\n");
      else delete facts.notes;
    }
    if (
      kept.length &&
      (notesOrigin.heldElsewhere
        ? leanedOn(facts.notes ?? "", departed, staying)
        : notesOrigin.departedLabels.some((id) => !text([id]).trim()))
    )
      flag("notes");
  }

  if (facts.tags?.length) {
    const origin = originOf("tags", (from) => same(from.tags, facts.tags));
    if (origin && !origin.heldElsewhere) {
      const staying = text(stayingIds(origin), true);
      const departed = text(origin.departed);
      facts.tags = facts.tags.filter(
        (tag) => !leanedOn(tag, departed, staying),
      );
      if (!facts.tags.length) delete facts.tags;
    }
  }

  const nameOrigin =
    facts.name && originOf("name", (from) => from.name === facts.name);
  if (facts.name && nameOrigin) {
    const staying = text(stayingIds(nameOrigin), true);
    const departed = text(nameOrigin.departedLabels);
    const sizes = readPrintedSizes(departed);
    const named = words(facts.name.replace(/['’]s\b/gi, ""));
    if (
      leanedOn(facts.name, departed, staying) ||
      (sizes.some((size) => named.has(size.size!)) &&
        relateSizes(readPrintedSizes(staying), sizes) !== "same")
    )
      flag("name", facts.name);
  }

  // A label that joined with another barcode questions the ones already here.
  const joinedLabels = [...current].flatMap(([id, purpose]) =>
    own && purpose === "label" && !own.images.has(id) ? [id] : [],
  );
  const expected = gtinsOf(facts);
  if (expected.length) {
    const added = digits(text(joinedLabels))
      .match(/(?<!\d)\d{12,14}(?!\d)/g)
      ?.flatMap((code) => normalizeGtin(code) ?? []);
    if (added?.some((code) => !expected.includes(code))) flag("barcode");
  }

  return uncertain;
}
