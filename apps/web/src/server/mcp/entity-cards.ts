import { dataQuality } from "@cubby/schemas/data-quality";
import type { Entity } from "@cubby/schemas/entity";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { entityPreviewFieldKeys } from "@cubby/schemas/entity-preview";
import { entitySummary } from "@cubby/schemas/entity-summary";
import { parseShortcode } from "@cubby/schemas/values/shortcode";
import { z } from "zod";

import {
  type entityCardsInput,
  entityCardsOutput,
} from "~/contracts/mcp.contract";
import { readDisplayReferenceField } from "~/entity/entity-references";
import { generatedBrowserRoutes } from "~/entity/generated/entity-routes.gen";
import { readPathValue } from "~/entity/read-path";
import { APP_ORIGIN } from "~/lib/auth-constants";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { getAppOrigin } from "~/server/cf-env";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { entityMcpGetCommandSchema } from "~/server/entity-kernel/contracts";

import type { McpEntityExecutor } from "./kernel-actions";

const recordResult = z.object({
  item: z.looseObject({}).nullable(),
});

const displayImageSchema = z.object({
  url: z.string(),
  representations: z
    .object({
      preferred: z.string().nullish(),
    })
    .nullish(),
});
const displayImagesSchema = z.array(displayImageSchema);

const scalar = z.union([z.string(), z.number(), z.boolean()]);
const stringArray = z.array(z.string());
type Card = z.infer<typeof entityCardsOutput>["items"][number];
type AvailableCard = Extract<Card, { status: "available" }>;
type CardDomain = AvailableCard["domain"];
type CardBadge = NonNullable<AvailableCard["badge"]>;

const ISO_TIMESTAMP_PREFIX = /^(\d{4}-\d{2}-\d{2})T/u;

function cardFieldKeys(entity: Entity): readonly string[] {
  const { detail, titleField } = entitySummary[entity];
  const sectionFields = detail.sections.flatMap((section) =>
    section.kind === "fields" ? section.fields : [],
  );
  return [
    ...new Set([
      ...entityPreviewFieldKeys(entity),
      ...(detail.hero.chip ? [detail.hero.chip] : []),
      ...detail.summary.flatMap((slot) =>
        slot.kind === "fields" ? slot.fields : [],
      ),
      ...sectionFields,
    ]),
  ].filter(
    (key) =>
      key !== titleField &&
      key !== detail.hero.breadcrumb &&
      key !== "displayImages" &&
      key !== "dataQuality" &&
      key !== "notes",
  );
}

function readCardImageUrl(item: Record<string, unknown>): string | null {
  const images = displayImagesSchema.safeParse(
    readPathValue(item, "displayImages"),
  );
  if (images.success && images.data.length > 0) {
    const first = images.data[0];
    return first?.representations?.preferred ?? first?.url ?? null;
  }
  const cover = displayImageSchema.safeParse(
    readPathValue(item, "displayCover.image"),
  );
  if (cover.success) {
    return cover.data.representations?.preferred ?? cover.data.url;
  }
  return null;
}

function readCardBadge(item: Record<string, unknown>): CardBadge | null {
  const parsed = dataQuality
    .nullish()
    .safeParse(readPathValue(item, "dataQuality"));
  return parsed.success ? qualityBadge(parsed.data) : null;
}

function formatFactString(raw: string, kind: string): string {
  const trimmed = raw.trim();
  if (kind === "date" || kind === "timestamp") {
    const match = ISO_TIMESTAMP_PREFIX.exec(trimmed);
    if (match?.[1]) return match[1];
  }
  return trimmed.length > 64 ? `${trimmed.slice(0, 63)}…` : trimmed;
}

const VALID_DOMAINS = new Set<string>([
  "plan",
  "cook",
  "pantry",
  "garden",
  "house",
  "purchases",
  "finance",
]);

function cardDomain(value: string | null | undefined): CardDomain {
  if (value && VALID_DOMAINS.has(value)) return value as CardDomain;
  return "house";
}

function qualityBadge(
  quality: z.infer<typeof dataQuality> | null | undefined,
): CardBadge | null {
  if (!quality) return null;
  const suffix =
    quality.score === null ? "" : ` · ${Math.round(quality.score)}`;
  if (quality.status === "complete") {
    return { label: `Complete${suffix}`, tone: "positive" };
  }
  if (quality.status === "needs_data") {
    return { label: `Needs data${suffix}`, tone: "warning" };
  }
  if (quality.status === "defect") {
    return { label: `Defects${suffix}`, tone: "destructive" };
  }
  return { label: `${quality.status}${suffix}`, tone: "neutral" };
}

function projectCardFields(
  entity: Entity,
  item: Record<string, unknown>,
): Pick<AvailableCard, "facts" | "links" | "heroValue"> {
  const fields = entityFieldModels[entity].fields;
  const facts: AvailableCard["facts"] = [];
  const links: AvailableCard["links"] = [];
  const seenLinks = new Set<string>();
  let heroValue: string | null = null;

  for (const key of cardFieldKeys(entity)) {
    if (facts.length === 6 && links.length === 4) break;
    const field = fields.find((candidate) => candidate.key === key);
    if (!field) continue;

    const reference = readDisplayReferenceField(item, field);
    if (reference) {
      for (const ref of reference.items) {
        if (links.length >= 4) break;
        if (!ref.id || seenLinks.has(ref.id)) continue;
        seenLinks.add(ref.id);
        links.push({ shortcode: ref.id, label: ref.name ?? ref.id });
      }
      if (facts.length < 6 && reference.items.length > 0) {
        const names = reference.items
          .slice(0, 2)
          .map((ref) => ref.name ?? ref.id)
          .filter(Boolean);
        if (names.length > 0) {
          facts.push({
            label: field.label,
            value: names.join(", "),
            mono: false,
          });
        }
      }
      continue;
    }

    if (
      facts.length >= 6 ||
      field.kind === "identifier" ||
      field.kind === "json" ||
      field.kind === "dateRange" ||
      field.control?.kind === "textarea"
    ) {
      continue;
    }

    const raw = readPathValue(
      item,
      field.display.readPath ?? field.readKey ?? field.key,
    );
    if (field.kind === "text-array") {
      const list = stringArray.safeParse(raw);
      const nonEmpty = list.success
        ? list.data.map((entry) => entry.trim()).filter(Boolean)
        : [];
      if (nonEmpty.length === 0) continue;
      facts.push({
        label: field.label,
        value: formatFactString(nonEmpty.slice(0, 3).join(", "), field.kind),
        mono: false,
      });
      continue;
    }

    const value = scalar.safeParse(raw);
    if (!value.success || value.data === "") continue;

    const option = (
      field.control?.options ??
      field.display.valueOptions ??
      []
    ).find((candidate) => candidate.value === value.data);

    const isCurrency =
      field.display.format === "currency" ||
      field.display.format === "signedCurrency";
    const isMono =
      isCurrency ||
      typeof value.data === "number" ||
      field.kind === "date" ||
      field.kind === "timestamp";

    const text =
      option?.label ??
      (typeof value.data === "number"
        ? isCurrency
          ? formatCurrency(value.data)
          : formatCount(value.data, 4)
        : typeof value.data === "boolean"
          ? value.data
            ? "Yes"
            : "No"
          : formatFactString(String(value.data), field.kind));

    if (heroValue === null && isMono) {
      heroValue = text;
    }
    facts.push({ label: field.label, value: text, mono: isMono });
  }

  return { facts, links, heroValue };
}

/** A bounded, read-only Orchard card projection over declared preview fields. */
export async function readEntityCards(
  context: EntityKernelContext,
  input: z.infer<typeof entityCardsInput>,
  execute: McpEntityExecutor,
): Promise<z.infer<typeof entityCardsOutput>> {
  const items: Card[] = [];
  // Read each identity once while retaining caller order and repeated positions.
  const reads = new Map<string, Card>();

  for (const requested of input.shortcodes) {
    const parsed = parseShortcode(requested);
    if (!parsed) {
      throw new Error("Validated shortcode has no entity type");
    }
    const { type: entity, shortcode } = parsed;
    const cached = reads.get(shortcode);
    if (cached) {
      items.push(cached);
      continue;
    }

    const command = entityMcpGetCommandSchema.safeParse({
      action: "get",
      entity,
      id: shortcode,
      missing: "null",
    });
    if (!command.success) {
      items.push({
        status: "unavailable",
        shortcode,
        reason: "unsupported_entity",
      });
      continue;
    }

    const { item } = recordResult.parse(
      await execute(context, command.data, "full"),
    );
    if (!item) {
      const absent = {
        status: "unavailable",
        shortcode,
        reason: "not_found",
      } satisfies Card;
      reads.set(shortcode, absent);
      items.push(absent);
      continue;
    }

    const summary = entitySummary[command.data.entity];
    const { facts, links, heroValue } = projectCardFields(
      command.data.entity,
      item,
    );
    const title = z
      .string()
      .nullish()
      .parse(readPathValue(item, summary.titleField));
    const route = Object.entries(generatedBrowserRoutes).find(
      ([key]) => key === entity,
    )?.[1];
    const card: AvailableCard = {
      status: "available",
      shortcode,
      name: title || shortcode,
      entityLabel: summary.singular,
      domain: cardDomain(summary.domain),
      glyph: summary.icons.emoji,
      href: route
        ? new URL(
            route.routes.detail.replace(
              "$shortcode",
              encodeURIComponent(shortcode),
            ),
            getAppOrigin() ?? APP_ORIGIN,
          ).href
        : null,
      imageUrl: readCardImageUrl(item),
      heroValue,
      badge: readCardBadge(item),
      facts,
      links,
    };
    reads.set(shortcode, card);
    items.push(card);
  }

  return entityCardsOutput.parse({ items });
}
