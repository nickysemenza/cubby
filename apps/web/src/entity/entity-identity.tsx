import type { Entity } from "@cubby/schemas/entity";
import type {
  BrowserRoutedEntity,
  ShortcodeEntity,
} from "@cubby/schemas/entity-manifest";
import { shortcodeEntities } from "@cubby/schemas/entity-roster";
import type { IconProps } from "@phosphor-icons/react/lib";
import { cn } from "cn";

import {
  domainForEntity,
  domainIconClass,
} from "~/ui/navigation/domain-wayfinding";

import { generatedBrowserDefinitions } from "./model/browser-definitions";
import type { EntityColor } from "./types";

/**
 * The four inks an entity can wear. `accent` feeds the `--page-accent` /
 * `--row-accent` CSS variables (styles.css) for decorative chrome — the
 * page-hero accent bar, table row-hover/selected bars — while the tailwind
 * trio dresses icon tiles and badges.
 *
 * Field Guide: page and row accents resolve through the five domain
 * lines, while quieter entities use graphite. Status semantics
 * (`--positive`/`--warning`) stay separate from domain identity. Entities that
 * need a distinct state treatment spell it out rather than joining a generic
 * hue ladder.
 */
const ENTITY_INK = {
  primary: {
    accent: "var(--primary)",
    bg: "bg-primary/10",
    text: "text-primary",
    border: "border-l-primary",
  },
  slate: {
    accent: "var(--slate)",
    bg: "bg-slate/20",
    text: "text-slate",
    border: "border-l-slate",
  },
  plum: {
    accent: "var(--plum)",
    bg: "bg-plum/15",
    text: "text-plum",
    border: "border-l-plum",
  },
  positive: {
    accent: "var(--positive)",
    bg: "bg-positive/15",
    text: "text-positive",
    border: "border-l-positive",
  },
} satisfies Record<string, EntityColor>;

const defaultDefinitions = generatedBrowserDefinitions(ENTITY_INK.slate);

/**
 * Lightweight browser-routed entity identity: routes, labels, colors, and
 * Phosphor icons. Safe for shell/navigation chrome — carries no list queries,
 * sort metadata, merge dialogs, or entity field-envelope schemas.
 */
export const entityIdentity = {
  ...defaultDefinitions,
  ingredient: {
    ...defaultDefinitions.ingredient,
    color: {
      accent: ENTITY_INK.slate.accent,
      bg: "bg-warning/20",
      text: "text-accent-foreground",
      border: "border-l-warning",
    },
  },
  product: {
    ...defaultDefinitions.product,
    color: ENTITY_INK.primary,
  },
  recipe: {
    ...defaultDefinitions.recipe,
    color: ENTITY_INK.primary,
  },
  cookbook: {
    ...defaultDefinitions.cookbook,
    color: ENTITY_INK.primary,
  },
  inventory: {
    ...defaultDefinitions.inventory,
    color: ENTITY_INK.primary,
  },
  project: {
    ...defaultDefinitions.project,
    color: ENTITY_INK.plum,
  },
  purchase: {
    ...defaultDefinitions.purchase,
    color: ENTITY_INK.primary,
  },
  expense: {
    ...defaultDefinitions.expense,
    color: ENTITY_INK.primary,
  },
  ledgerTransfer: {
    ...defaultDefinitions.ledgerTransfer,
    color: ENTITY_INK.primary,
  },
  financialTransaction: {
    ...defaultDefinitions.financialTransaction,
    color: ENTITY_INK.primary,
  },
  "usda-food": {
    ...defaultDefinitions["usda-food"],
    detailParam: "id" as const,
    color: ENTITY_INK.primary,
  },
  image: {
    ...defaultDefinitions.image,
    color: {
      accent: ENTITY_INK.slate.accent,
      bg: "bg-muted",
      text: "text-muted-foreground",
      border: "border-l-muted-foreground",
    },
  },
  plant: {
    ...defaultDefinitions.plant,
    color: ENTITY_INK.plum,
  },
  planting: {
    ...defaultDefinitions.planting,
    color: ENTITY_INK.plum,
  },
  gardenEntry: {
    ...defaultDefinitions.gardenEntry,
    color: ENTITY_INK.plum,
  },
};

/** Route unions are derived from the definitions so links cannot drift. */
export type EntityDetailRoute =
  (typeof entityIdentity)[BrowserRoutedEntity]["routes"]["detail"];

export const isBrowserRoutedEntity = (
  entity: Entity,
): entity is BrowserRoutedEntity => entity in entityIdentity;

const shortcodeEntitySet: ReadonlySet<Entity> = new Set(shortcodeEntities);

/** A browser-routed entity whose detail route is addressed by shortcode. */
export const isShortcodeRoutedEntity = (
  entity: Entity,
): entity is Extract<ShortcodeEntity, BrowserRoutedEntity> =>
  isBrowserRoutedEntity(entity) && shortcodeEntitySet.has(entity);

/**
 * Human-readable label for any entity. `.label` is the manifest's own
 * `names.singular`, stamped from the key by `withEntityNames`, so it cannot
 * drift from the server's error prose — that derives from the same
 * declaration.
 */
export const entityLabel = (entity: Entity): string =>
  isBrowserRoutedEntity(entity) ? entityIdentity[entity].label : entity;

export const entityPluralLabel = (entity: Entity): string =>
  isBrowserRoutedEntity(entity)
    ? entityIdentity[entity].pluralLabel
    : `${entityLabel(entity)} records`;

/**
 * Path params for an entity's detail route.
 *
 * Shortcode-bearing entities use `$shortcode`. Generic surfaces that may also
 * link external catalogs use `browserEntityDetailParams` instead.
 */
export const entityDetailParams = (shortcode: string) => ({
  shortcode,
});

/**
 * `to` + `params` for a shortcode-bearing entity's detail route, in one call.
 */
export const entityDetailLink = (
  entity: Extract<ShortcodeEntity, BrowserRoutedEntity>,
  shortcode: string,
) =>
  ({
    to: entityIdentity[entity].routes.detail,
    params: entityDetailParams(shortcode),
  }) as const;

/** Route parameters for both shortcode and external catalog details. */
export const browserEntityDetailParams = (
  entity: BrowserRoutedEntity,
  id: string,
) => {
  const definition = entityIdentity[entity];
  return "detailParam" in definition && definition.detailParam === "id"
    ? { id }
    : entityDetailParams(id);
};

export const browserEntityDetailLink = (
  entity: BrowserRoutedEntity,
  id: string,
) => ({
  to: entityIdentity[entity].routes.detail,
  params: browserEntityDetailParams(entity, id),
});

/** Path-params shape accepted by any entity detail `<Link>`. */
export type EntityDetailParams = ReturnType<typeof entityDetailParams>;

/** The identity-mark ink an entity's glyphs share: its domain hue or tone. */
export const entityIconToneClass = (entity: BrowserRoutedEntity) => {
  const domain = domainForEntity(entity);
  return domain ? domainIconClass(domain) : entityIdentity[entity].color.text;
};

/**
 * Render an entity's Phosphor icon. Useful for entities where you need
 * dynamic icon selection based on entity type.
 *
 * Identity marks use color by default: domain entities use their shared hue,
 * while unclassified entities keep their declared entity tone.
 */
export const EntityIcon = ({
  entity,
  className,
  ...props
}: { entity: Entity } & IconProps) => {
  if (!isBrowserRoutedEntity(entity)) return null;
  const def = entityIdentity[entity];
  return (
    <def.phosphorIcon
      {...props}
      className={cn(entityIconToneClass(entity), className)}
    />
  );
};
