import {
  fieldEnvelopeFor,
  fieldValueOf,
  type ReadableFieldEnvelope,
} from "@cubby/schemas/field-envelope";
import type { ImageUrlSummary } from "@cubby/schemas/image-summary";
import type { LocationType } from "@cubby/schemas/location";
import type {
  ProjectKind,
  ProjectStatus,
  TaskStatus,
} from "@cubby/schemas/project";
import { PROJECT_STATUS_LABELS } from "@cubby/schemas/project-fields";
import { selectControlOptions } from "@cubby/schemas/select-control-options";
import type { DataType } from "@cubby/schemas/usda-food";
import type { ProductCategory } from "@cubby/schemas/values/category-theme";
import {
  getMiscDisplayName,
  isMiscProduct,
} from "@cubby/schemas/values/constants";
import type { ReactNode } from "react";
import { match } from "ts-pattern";
import { z } from "zod";

import { usdaRouteId } from "~/entity/entity-query";
import { formatCalendarDay } from "~/lib/date-format";
import { purchaseLabel } from "~/lib/purchase-label";
import type { RecordPillFact } from "~/ui/domain/record-pill";

import { recordFact, recordQualifier } from "../record-pill-identity";
import { ChipRefLink } from "./leaf";

// Minimal data shape - just id and name
type MinimalEntityData = {
  id: string;
  name: string;
  emoji?: string | null;
  fields?: Record<string, ReadableFieldEnvelope>;
};

export type InlineRefLinkProps = {
  openInNewTab?: boolean;
  /** Optional sizing/layout classes applied to the actual anchor. */
  className?: string;
  /** Text only; primary table names select this centrally. */
  bare?: boolean;
  /** Muted context leading the qualifier ("1 each" for a stocked location). */
  context?: string;
  /** The merged-away code the caller asked for; `data` is the survivor. */
  replaced?: string | null;
  /** Canonical backend-resolved cover; the shared context fills absent images. */
  displayImage?: ImageUrlSummary | null;
  parent?: string | null;
  qualifier?: string | null;
  fact?: RecordPillFact | null;
  emoji?: string | null;
  fallback?: ReactNode;
} & (
  | { entity: "ingredient"; data: MinimalEntityData }
  | {
      entity: "product";
      data: MinimalEntityData & { brandName?: string | null };
    }
  | { entity: "recipe"; data: MinimalEntityData }
  | { entity: "cookbook"; data: MinimalEntityData & { authors?: string[] } }
  | { entity: "meal"; data: MinimalEntityData & { date?: string | null } }
  | {
      entity: "location";
      // `product.category` is declared because `LocationIcon` reads it; image
      // selection is supplied only by the canonical display-image contract.
      data: MinimalEntityData & {
        type?: LocationType | null;
        product?: {
          category: ProductCategory | null;
          fields?: Record<string, ReadableFieldEnvelope>;
        } | null;
      };
    }
  | { entity: "inventory"; data: MinimalEntityData }
  // Neither has a `name` column — callers pass the computed `displayName`
  // ("<ingredient> · <variety>" / "<Kind> · <date> · <location>") as `name`.
  | { entity: "planting"; data: MinimalEntityData }
  | { entity: "gardenEntry"; data: MinimalEntityData }
  | { entity: "plant"; data: MinimalEntityData }
  | {
      entity: "usda-food";
      data: {
        foodInfo: { description: string | null; data_type?: DataType };
        fdc_id: number;
      };
    }
  | {
      entity: "project";
      data: MinimalEntityData & {
        emoji?: string | null;
        status?: ProjectStatus;
        kind?: ProjectKind | null;
      };
    }
  | {
      entity: "task";
      data: MinimalEntityData & {
        status?: TaskStatus;
        projectName?: string | null;
      };
    }
  | {
      entity: "expense";
      data: MinimalEntityData & {
        cost?: number | null;
        projectName?: string | null;
      };
    }
  // A purchase has NO `name` — its identity is (vendor, orderId, date), with an
  // optional human display label, so the visible text comes from
  // `purchaseLabel`. Deliberately not `MinimalEntityData`: accepting an
  // invented name would collapse vendor identity and human context together.
  | {
      entity: "purchase";
      data: {
        id: string;
        orderId: string | null;
        displayLabel?: string | null;
        vendorName?: string | null;
        date?: string | null;
      };
    }
  | { entity: "vendor"; data: MinimalEntityData }
  | { entity: "financialAccount"; data: MinimalEntityData }
  | {
      entity: "financialTransaction";
      data: { id: string; displayName: string };
    }
  | { entity: "image"; data: { id: string; filename: string } }
);

/** What the shared link body needs from one entity's data shape. */
type InlineSpec = {
  id: string;
  name: string;
  /** Muted text after the title; a declared qualifier field replaces it. */
  metadata?: string | null;
};

const inlineSpec = (props: InlineRefLinkProps): InlineSpec =>
  match(props)
    .with(
      { entity: "ingredient" },
      { entity: "recipe" },
      { entity: "inventory" },
      { entity: "planting" },
      { entity: "gardenEntry" },
      { entity: "plant" },
      { entity: "vendor" },
      { entity: "financialAccount" },
      ({ data }) => ({ id: data.id, name: data.name }),
    )
    .with({ entity: "cookbook" }, ({ data }) => ({
      id: data.id,
      name: data.name,
      metadata: data.authors?.length ? data.authors.join(", ") : undefined,
    }))
    .with({ entity: "meal" }, ({ data }) => ({
      id: data.id,
      name: data.name,
      metadata: data.date ? formatCalendarDay(data.date, "dateShort") : null,
    }))
    .with({ entity: "location" }, ({ data }) => {
      const type = fieldEnvelopeFor(data, "type");
      const rawType = type
        ? (z.string().nullable().parse(fieldValueOf(type)) ?? undefined)
        : (data.type ?? undefined);
      return {
        id: data.id,
        name: data.name,
        metadata: rawType
          ? (selectControlOptions.locationType.find(
              ({ value }) => value === rawType,
            )?.label ?? rawType)
          : undefined,
      };
    })
    .with({ entity: "product" }, ({ data }) => {
      const isMisc = isMiscProduct(data.name);
      const brand = fieldEnvelopeFor(data, "brandName");
      return {
        id: data.id,
        name: isMisc ? getMiscDisplayName(data.name) : data.name,
        metadata: isMisc
          ? "misc"
          : brand
            ? z.string().nullable().parse(fieldValueOf(brand))
            : data.brandName,
      };
    })
    .with({ entity: "usda-food" }, ({ data }) => {
      return {
        id: usdaRouteId(data.fdc_id),
        name: data.foodInfo.description || "Unnamed Food",
      };
    })
    .with({ entity: "project" }, ({ data }) => ({
      id: data.id,
      name: data.name,
      metadata:
        selectControlOptions.projectKind.find(
          ({ value }) => value === data.kind,
        )?.label ??
        (data.status ? PROJECT_STATUS_LABELS[data.status] : undefined),
    }))
    .with({ entity: "task" }, ({ data }) => ({
      id: data.id,
      name: data.name,
      metadata: data.projectName ?? undefined,
    }))
    .with({ entity: "expense" }, ({ data }) => ({
      id: data.id,
      name: data.name,
      metadata: data.projectName ?? undefined,
    }))
    .with({ entity: "purchase" }, ({ data }) => {
      const name = purchaseLabel(data);
      const orderId = data.orderId?.trim() || undefined;
      return {
        id: data.id,
        name,
        metadata: orderId && !name.includes(orderId) ? orderId : undefined,
      };
    })
    .with({ entity: "financialTransaction" }, ({ data }) => ({
      id: data.id,
      name: data.displayName,
    }))
    .with({ entity: "image" }, ({ data }) => ({
      id: data.id,
      name: data.filename,
    }))
    .exhaustive();

/** Entity-specific data supplies a name; the shared record link owns appearance. */
export function InlineRefLink(props: InlineRefLinkProps) {
  const { id, name, metadata } = inlineSpec(props);
  const emoji = z
    .object({ emoji: z.string().nullish() })
    .parse(props.data).emoji;
  const derivedQualifier =
    [
      props.context,
      props.entity === "usda-food"
        ? null
        : (recordQualifier(props.entity, props.data) ?? metadata),
    ]
      .filter(Boolean)
      .join(" · ") || null;
  return (
    <ChipRefLink
      entity={props.entity}
      id={id}
      name={name}
      parent={props.parent}
      displayImage={props.displayImage}
      emoji={props.emoji ?? emoji}
      fallback={props.fallback}
      bare={props.bare}
      className={props.className}
      openInNewTab={props.openInNewTab}
      replaced={props.replaced}
      qualifier={props.qualifier ?? derivedQualifier}
      fact={
        props.fact ??
        (props.entity === "usda-food"
          ? null
          : recordFact(props.entity, props.data))
      }
    />
  );
}
