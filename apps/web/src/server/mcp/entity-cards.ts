import { dataQuality } from "@cubby/schemas/data-quality";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { entityPreviewFieldKeys } from "@cubby/schemas/entity-preview";
import { entitySummary } from "@cubby/schemas/entity-summary";
import { parseShortcode } from "@cubby/shared";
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
  item: z
    .looseObject({
      displayImages: z.array(z.object({ url: z.string() })).optional(),
      dataQuality: dataQuality.nullish(),
    })
    .nullable(),
});

const scalar = z.union([z.string(), z.number(), z.boolean()]);
type Card = z.infer<typeof entityCardsOutput>["items"][number];
type AvailableCard = Extract<Card, { status: "available" }>;
type CardDomain = AvailableCard["domain"];
type CardBadge = NonNullable<AvailableCard["badge"]>;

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
    const fields = entityFieldModels[command.data.entity].fields;
    const facts: AvailableCard["facts"] = [];
    const links: AvailableCard["links"] = [];
    const seenLinks = new Set<string>();
    let heroValue: string | null = null;

    for (const key of entityPreviewFieldKeys(command.data.entity)) {
      if (facts.length === 6 && links.length === 4) break;
      const field = fields.find((candidate) => candidate.key === key);
      if (!field) continue;

      const reference = readDisplayReferenceField(item, field);
      if (reference) {
        for (const ref of reference.items) {
          if (links.length >= 4) break;
          if (!ref.id || seenLinks.has(ref.id)) continue;
          seenLinks.add(ref.id);
          links.push({
            shortcode: ref.id,
            label: ref.name ?? ref.id,
          });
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
        field.kind === "dateRange"
      ) {
        continue;
      }

      const raw = readPathValue(
        item,
        field.display.readPath ?? field.readKey ?? field.key,
      );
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
            : formatCount(value.data)
          : typeof value.data === "boolean"
            ? value.data
              ? "Yes"
              : "No"
            : String(value.data));

      if (heroValue === null && isMono) {
        heroValue = text;
      }
      facts.push({ label: field.label, value: text, mono: isMono });
    }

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
      imageUrl: item.displayImages?.[0]?.url ?? null,
      heroValue,
      badge: qualityBadge(item.dataQuality),
      facts,
      links,
    };
    reads.set(shortcode, card);
    items.push(card);
  }

  return entityCardsOutput.parse({ items });
}
