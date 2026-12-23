import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { transformedImageUrl } from "~/lib/image-url";
import { formatCount } from "~/lib/number-format";
import { Image } from "~/ui/domain/image";
import { ImageIcon } from "~/ui/icons/image.gen";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  buildCatalogHomeSections,
  type CatalogHomeNode,
  nonEmptyCatalogCategories,
} from "./catalog-table-model";

const TILE_IMAGE_WIDTH = 256;

const TILE_CARD_CLASS =
  "group flex h-full w-full min-w-0 flex-col overflow-hidden rounded-sheet border border-border bg-card text-left transition-colors hover:border-hairline-strong hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

function productCountLabel(count: number): string {
  return `${formatCount(count)} ${count === 1 ? "product" : "products"}`;
}

function tileSubtitle(category: CatalogHomeNode): string | null {
  if (category.tableTitles.length > 0) {
    const shown = category.tableTitles.slice(0, 3);
    const extra = category.tableTitles.length - shown.length;
    return extra > 0
      ? `${shown.join(" · ")} +${formatCount(extra)} more`
      : shown.join(" · ");
  }
  const childNames = nonEmptyCatalogCategories(category.children).map(
    (child) => child.name,
  );
  if (childNames.length > 0) {
    const shown = childNames.slice(0, 3);
    const extra = childNames.length - shown.length;
    return extra > 0
      ? `${shown.join(" · ")} +${formatCount(extra)} more`
      : shown.join(" · ");
  }
  return null;
}

function TilePhotoPlaceholder({ emoji }: { readonly emoji: string | null }) {
  return (
    <span
      aria-hidden
      className="flex h-full w-full items-center justify-center bg-well"
    >
      {emoji ? (
        <span className="text-2xl leading-none">{emoji}</span>
      ) : (
        <ImageIcon className="size-6 text-muted-foreground/55" aria-hidden />
      )}
    </span>
  );
}

function TileCover({ category }: { readonly category: CatalogHomeNode }) {
  const covers = category.coverUrls.slice(0, 4);

  if (covers.length === 0) {
    return (
      <div className="h-28 w-full border-b border-hairline-soft bg-well">
        <TilePhotoPlaceholder emoji={category.emoji} />
      </div>
    );
  }

  const fallback = <TilePhotoPlaceholder emoji={category.emoji} />;

  if (covers.length === 1) {
    return (
      <div className="flex h-28 w-full items-center justify-center border-b border-hairline-soft bg-logo-plate p-2">
        <Image
          src={transformedImageUrl(covers[0]!, TILE_IMAGE_WIDTH)}
          alt=""
          displayWidth={TILE_IMAGE_WIDTH}
          preview={false}
          fit="contain"
          fallback={fallback}
          loadingFallback={fallback}
          className="h-full w-full outline-none"
        />
      </div>
    );
  }

  return (
    <div
      className={cn(
        "grid h-28 w-full gap-1 border-b border-hairline-soft bg-logo-plate p-1.5",
        covers.length === 2 ? "grid-cols-2" : "grid-cols-2 grid-rows-2",
      )}
    >
      {covers.map((url, index) => (
        <div
          key={url}
          className={cn(
            "flex min-h-0 min-w-0 items-center justify-center overflow-hidden rounded-chip bg-logo-plate",
            covers.length === 3 && index === 0 && "row-span-2",
          )}
        >
          <Image
            src={transformedImageUrl(url, 128)}
            alt=""
            displayWidth={128}
            preview={false}
            fit="contain"
            fallback={fallback}
            loadingFallback={fallback}
            className="h-full w-full outline-none"
          />
        </div>
      ))}
    </div>
  );
}

function TileBody({ category }: { readonly category: CatalogHomeNode }) {
  const subtitle = tileSubtitle(category);
  const showInlineEmoji = category.emoji && category.coverUrls.length > 0;

  return (
    <>
      <TileCover category={category} />
      <div className="flex min-w-0 flex-1 flex-col gap-1 px-3 py-2.5">
        <span className="line-clamp-2 text-sm/snug font-medium text-foreground-strong group-hover:text-link">
          {showInlineEmoji ? (
            <span aria-hidden className="mr-1.5">
              {category.emoji}
            </span>
          ) : null}
          {category.name}
        </span>
        <span className="font-mono text-2xs text-muted-foreground tabular-nums">
          {productCountLabel(category.productCount)}
        </span>
        {subtitle ? (
          <span className="line-clamp-2 text-xs/snug text-muted-foreground">
            {subtitle}
          </span>
        ) : null}
      </div>
    </>
  );
}

/** Responsive grid of category photo tiles with name, Product count, and table titles. */
export function CatalogCategoryTiles({
  categories,
  onSelectCategory,
  className,
}: {
  readonly categories: readonly CatalogHomeNode[];
  readonly onSelectCategory?: (category: CatalogHomeNode) => void;
  readonly className?: string;
}) {
  return (
    <ul
      data-slot="catalog-category-tiles"
      className={cn(
        "grid max-w-full min-w-0 grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5",
        className,
      )}
    >
      {categories.map((category) => (
        <li
          key={category.id}
          data-catalog-tile={category.id}
          className="min-w-0"
        >
          {onSelectCategory ? (
            <button
              type="button"
              onClick={() => onSelectCategory(category)}
              className={cn(TILE_CARD_CLASS, "cursor-pointer")}
            >
              <TileBody category={category} />
            </button>
          ) : (
            <Link
              to="/product-categories/$shortcode"
              params={{ shortcode: category.id }}
              className={TILE_CARD_CLASS}
            >
              <TileBody category={category} />
            </Link>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * Category tree rendered as sections of photo tiles for Catalog home and the
 * unfiltered Products Catalog view. Empty categories are skipped.
 */
export function CatalogHomeSections({
  categories,
  headingAs = "h2",
  onSelectCategory,
  className,
}: {
  readonly categories: readonly CatalogHomeNode[];
  readonly headingAs?: "h2" | "h3";
  readonly onSelectCategory?: (category: CatalogHomeNode) => void;
  readonly className?: string;
}) {
  const { sections, standalone } = buildCatalogHomeSections(categories);

  if (sections.length === 0 && standalone.length === 0) {
    return <EmptyState size="page">No categorized products yet.</EmptyState>;
  }

  const SubHeading = headingAs === "h2" ? "h3" : "h4";

  return (
    <Stack
      gap="lg"
      data-slot="catalog-home-sections"
      className={cn("max-w-full min-w-0", className)}
    >
      {standalone.length > 0 ? (
        <CatalogCategoryTiles
          categories={standalone}
          onSelectCategory={onSelectCategory}
        />
      ) : null}

      {sections.map((section) => (
        <Section
          key={section.category.id}
          data-catalog-section={section.category.id}
          title={
            section.category.emoji ? (
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <span aria-hidden>{section.category.emoji}</span>
                <span className="truncate">{section.category.name}</span>
              </span>
            ) : (
              section.category.name
            )
          }
          headingAs={headingAs}
          count={productCountLabel(section.category.productCount)}
          actions={
            onSelectCategory ? undefined : (
              <Link
                to="/product-categories/$shortcode"
                params={{ shortcode: section.category.id }}
              >
                Open category
              </Link>
            )
          }
          className="max-w-full min-w-0"
        >
          <Stack gap="md" className="max-w-full min-w-0">
            {section.tiles.length > 0 ? (
              <CatalogCategoryTiles
                categories={section.tiles}
                onSelectCategory={onSelectCategory}
              />
            ) : null}

            {section.subgroups.map((subgroup) => (
              <Stack
                key={subgroup.category.id}
                gap="sm"
                className="max-w-full min-w-0"
              >
                <div className="flex flex-wrap items-baseline gap-2">
                  <SubHeading className="text-sm font-medium text-foreground-secondary">
                    {subgroup.category.emoji ? (
                      <span aria-hidden className="mr-1.5">
                        {subgroup.category.emoji}
                      </span>
                    ) : null}
                    {subgroup.category.name}
                  </SubHeading>
                  <span className="font-mono text-2xs text-muted-foreground tabular-nums">
                    {productCountLabel(subgroup.category.productCount)}
                  </span>
                </div>
                <CatalogCategoryTiles
                  categories={subgroup.tiles}
                  onSelectCategory={onSelectCategory}
                />
              </Stack>
            ))}
          </Stack>
        </Section>
      ))}
    </Stack>
  );
}
