/**
 * What a regrouped photo takes with it. Photo facts carry no per-photo source,
 * so when a photo leaves a group (or stops being its label) each unchanged
 * fact is compared with the text of the photos that left and of those that
 * stayed: supported only by a departed label → cleared; supported by neither →
 * kept and flagged. Facts a member entered, changed or cleared stay put.
 */
import { normalizeGtin } from "@cubby/schemas/external-id";
import type { ProductImagePurpose } from "@cubby/schemas/image-summary";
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
  savedSizes,
  withoutLabelNumbers,
} from "~/domains/photo-import/server/repo/photo-correctness";
import { canonicalJson, jsonSnapshot } from "~/server/lib/canonical-json";

type PhotoFacts = NonNullable<PhotoGroupReview["productChanges"]>;
type Purpose = ProductImagePurpose;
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
  /** Corrections to an existing Product, where null or [] clears its value. */
  existing: boolean;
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

type StatedFacts = Pick<PhotoFactSource, "facts" | "existing">;
const states = ({ facts, existing }: StatedFacts, field: keyof PhotoFacts) =>
  existing ? facts[field] !== undefined : present(facts[field]);

/**
 * Fields this member save entered, changed or cleared, apart from those it
 * carried over unchanged from a group where the member already held them. A
 * new group (no `own`) inherits from the groups its photos came from.
 */
export function memberFactRecord(
  next: StatedFacts,
  own: PhotoFactSource | undefined,
  predecessors: readonly PhotoFactSource[],
) {
  const edited = new Set<string>();
  const carried = new Set<string>();
  const before = own ? [own] : predecessors;
  const record = (field: string, from: readonly PhotoFactSource[]) => {
    if (!from.length) edited.add(field);
    else if (from.some((source) => source.memberFields.has(field)))
      carried.add(field);
  };
  // Swapping a draft for corrections, or back, drops fields without clearing.
  const canClear = own?.existing === next.existing;
  for (const field of MEMBER_FIELDS) {
    const stated = states(next, field);
    if (stated || canClear)
      record(
        field,
        before.filter(
          (source) =>
            states(source, field) === stated &&
            same(next.facts[field], source.facts[field]),
        ),
      );
  }
  for (const id of gtinsOf(next.facts))
    record(
      gtinField(id),
      before.filter((source) => gtinsOf(source.facts).includes(id)),
    );
  return { edited, carried };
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
const printedGtins = (text: string) =>
  [...digits(text).matchAll(/(?<![\p{L}\p{N}])\d+(?![\p{L}\p{N}])/gu)].flatMap(
    ([token]) => normalizeGtin(token) ?? [],
  );

const printsGtin = (text: string, gtin: string) => {
  const canonical = normalizeGtin(gtin);
  return canonical !== null && printedGtins(text).includes(canonical);
};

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
    const saved = savedSizes(value, facts.sizeSystem);
    // "MEN'S" is not a size S, so only a number may match as a bare word.
    return (
      relateSizes(readPrintedSizes(text), saved) === "same" ||
      (/\d/.test(value) &&
        words(withoutLabelNumbers(text)).has(tokenKey(value.toLowerCase())))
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
    purpose === "label" && current.has(id) && current.get(id) !== "label"
      ? [id]
      : [],
  );
  const lostVisual = [...before].flatMap(([id, purpose]) =>
    purpose === "item" && current.get(id) === "packaging" ? [id] : [],
  );
  return {
    departed,
    departedLabels,
    relabelled,
    lostVisual,
    /** What left, or the lack of any label now, could undermine any fact. */
    doubtful:
      departedLabels.length > 0 ||
      relabelled.length > 0 ||
      (departed.length > 0 && ![...current.values()].includes("label")),
  };
}
type Departure = ReturnType<typeof photoDeparture>;

function stayingEvidenceText(
  current: ReadonlyMap<string, Purpose>,
  relabelled: readonly string[],
  photos: ReadonlyMap<string, PhotoEvidenceText>,
  described = false,
): string {
  return [...current.keys()]
    .flatMap((id) => {
      const photo = photos.get(id);
      if (!photo) return [];
      const purpose = current.get(id);
      // Relabelled photos lose trusted printed-label authority, but a photo
      // that is an `item` after the save still supplies visual evidence.
      const allowPrinted = !relabelled.includes(id);
      const allowDescription =
        described &&
        (purpose === "item" || (purpose !== "packaging" && allowPrinted));
      return [
        ...(allowPrinted ? [photo.printed] : []),
        ...(allowDescription ? [photo.description] : []),
      ];
    })
    .join("\n");
}

function nameNeedsRecheck(
  name: string,
  departedLabels: string,
  lostVisualDescription: string,
  staying: string,
  itemRemains: boolean,
  hasLostVisual: boolean,
): boolean {
  const departed = [departedLabels, lostVisualDescription]
    .filter(Boolean)
    .join("\n");
  const sizes = readPrintedSizes(departedLabels);
  const named = words(name.replace(/['’]s\b/gi, ""));
  const stayingWords = words(staying);
  return (
    leanedOn(name, departed, staying) ||
    (sizes.some((size) => named.has(size.size!)) &&
      relateSizes(readPrintedSizes(staying), sizes) !== "same") ||
    (!itemRemains &&
      hasLostVisual &&
      distinctive(name).some((token) => !stayingWords.has(token)))
  );
}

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
  // Packaging photos hide the item, so their visual descriptions never support
  // garment facts (color, fit, notes, tags, name).
  const text = (ids: readonly string[], described = false) =>
    ids
      .flatMap((id) => {
        const photo = photos.get(id);
        return photo
          ? [
              photo.printed,
              ...(described && current.get(id) !== "packaging"
                ? [photo.description]
                : []),
            ]
          : [];
      })
      .join("\n");
  // Descriptions of photos that lost `item` status (now `packaging`). Their
  // printed text still stays in `staying`; only their visual description left.
  const lostVisualText = (ids: readonly string[]) =>
    ids
      .flatMap((id) => {
        const description = photos.get(id)?.description;
        return description ? [description] : [];
      })
      .join("\n");

  /**
   * Where an unchanged value came from; null when this save asserts it, when
   * the member holds it here, or when none of its photos left or lost visual
   * evidence.
   */
  const originOf = (field: string, matches: (from: PhotoFacts) => boolean) => {
    if (input.memberFields.has(field)) return null;
    const source =
      own && matches(own.facts)
        ? own
        : sources.find((from) => matches(from.facts));
    if (!source) return null;
    const departure = photoDeparture(source.images, current);
    if (
      !departure.departed.length &&
      !departure.relabelled.length &&
      !departure.lostVisual.length
    )
      return null;
    return { ...departure, heldElsewhere: source.memberFields.has(field) };
  };
  const stayingIds = (departure: Departure) =>
    [...current.keys()].filter((id) => !departure.relabelled.includes(id));

  const stayingText = (departure: Departure, described = false) =>
    stayingEvidenceText(current, departure.relabelled, photos, described);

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
    const backedByStaying = supports(
      field,
      facts,
      stayingText(origin, visible),
      stayingIds(origin),
      input.brands,
    );
    if (backedByStaying) continue;
    const backedByLostVisual =
      visible &&
      origin.lostVisual.length > 0 &&
      supports(
        field,
        facts,
        lostVisualText(origin.lostVisual),
        origin.lostVisual,
        input.brands,
      );
    const gone =
      backedByLostVisual ||
      (!backed(origin.relabelled) &&
        backed(visible ? origin.departedLabels : origin.departed));
    if (gone && !origin.heldElsewhere) {
      delete facts[field];
      if (field === "size" && !input.memberFields.has("sizeSystem"))
        delete facts.sizeSystem;
      continue;
    }
    if (
      gone ||
      (origin.doubtful && !(visible && itemRemains)) ||
      (visible && origin.lostVisual.length > 0 && !itemRemains)
    ) {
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
    const staying = stayingText(notesOrigin, true);
    const departed = [
      text(notesOrigin.departed),
      lostVisualText(notesOrigin.lostVisual),
    ]
      .filter(Boolean)
      .join("\n");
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
        : notesOrigin.departedLabels.some((id) => !text([id]).trim()) ||
          (!itemRemains &&
            notesOrigin.lostVisual.some((id) => !lostVisualText([id]).trim())))
    )
      flag("notes");
  }

  if (facts.tags?.length) {
    const origin = originOf("tags", (from) => same(from.tags, facts.tags));
    if (origin && !origin.heldElsewhere) {
      const staying = stayingText(origin, true);
      const departed = [
        text(origin.departed),
        lostVisualText(origin.lostVisual),
      ]
        .filter(Boolean)
        .join("\n");
      facts.tags = facts.tags.filter(
        (tag) => !leanedOn(tag, departed, staying),
      );
      if (!facts.tags.length) delete facts.tags;
    }
  }

  const nameOrigin =
    facts.name && originOf("name", (from) => from.name === facts.name);
  if (
    facts.name &&
    nameOrigin &&
    nameNeedsRecheck(
      facts.name,
      text(nameOrigin.departedLabels),
      lostVisualText(nameOrigin.lostVisual),
      stayingText(nameOrigin, true),
      itemRemains,
      nameOrigin.lostVisual.length > 0,
    )
  )
    flag("name", facts.name);

  return uncertain;
}

/** Barcodes on labels that joined a stored group, less the ones it states. */
export function joinedBarcodes(
  own: PhotoFactSource | undefined,
  facts: PhotoFacts,
  images: PhotoGroupProposalGroup["images"],
  photos: ReadonlyMap<string, PhotoEvidenceText>,
): string[] {
  if (!own) return [];
  const printed = images
    .filter((image) => image.purpose === "label" && !own.images.has(image.id))
    .map((image) => photos.get(image.id)?.printed ?? "")
    .join("\n");
  const stated = gtinsOf(facts);
  return [...new Set(printedGtins(printed))].filter(
    (code) => !stated.includes(code),
  );
}
