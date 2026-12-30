import type {
  ProductCategoryShortcode,
  ProductShortcode,
} from "@cubby/schemas/identifiers";
import type { RankingScopesOut } from "@cubby/schemas/ranking";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useEntityActionCommands } from "~/entity/editing/use-entity-commands";
import { ranking } from "~/integrations/tanstack-query/generated/domains/ranking.gen";
import { Facts } from "~/ui/domain/facts";
import { Picker } from "~/ui/forms/picker";
import { AddIcon } from "~/ui/icons/add.gen";
import { BackIcon } from "~/ui/icons/back.gen";
import { RankingsIcon } from "~/ui/icons/rankings.gen";
import { Button } from "~/ui/primitives/button";
import { EmptyState } from "~/ui/primitives/empty-state";
import { showErrorToast } from "~/ui/primitives/error-details";
import { QueryError } from "~/ui/primitives/error-display";
import { ListLoadingSkeleton } from "~/ui/primitives/loading-skeletons";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import { RankingArena } from "../ranking-arena";
import { RankingStandings } from "../ranking-standings";
import type { RankingsSearch } from "../rankings-search";
import { CategoryChooser } from "./category-chooser";
import { CompareLink, ExperienceCard, ExperienceList } from "./experience-card";
import { ExperienceLogDialog } from "./experience-log-dialog";
import { PhotoLayout } from "./experience-photo";
import { experiencePages, productRankings } from "./product-experience-queries";
import {
  experiencePhoto,
  type ProductScope,
  productSummary,
  productTitle,
  rankFields,
  sentenceCase,
} from "./product-rating-format";

type SearchChange = (
  next: RankingsSearch,
  options?: { push?: boolean },
) => void;

function LogLink({
  scope,
  productId,
  variant = "default",
}: {
  scope: ProductScope;
  productId?: ProductShortcode;
  variant?: "default" | "outline";
}) {
  return (
    <Button
      variant={variant}
      size="sm"
      nativeButton={false}
      render={
        <Link
          to="/rankings"
          search={productRankings(scope, { product: productId, create: true })}
        />
      }
    >
      <AddIcon aria-hidden />
      {productId ? "Log another" : scope.profile.labels.log}
    </Button>
  );
}

function MoreButton({
  query,
}: {
  query: {
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    fetchNextPage: () => unknown;
  };
}) {
  if (!query.hasNextPage) return null;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={query.isFetchingNextPage}
      onClick={() => void query.fetchNextPage()}
    >
      {query.isFetchingNextPage ? "Loading…" : "Show more"}
    </Button>
  );
}

/** The latest experience in full, then earlier ones as rows. */
function RecentExperiences({
  scope,
  onOpen,
}: {
  scope: ProductScope;
  onOpen: (experienceId: string) => void;
}) {
  const { labels } = scope.profile;
  const recent = useInfiniteQuery(
    experiencePages({ categoryId: scope.categoryId }),
  );
  if (!recent.data)
    return recent.isError ? (
      <QueryError query={recent} title={`recent ${labels.experiences}`} />
    ) : (
      <ListLoadingSkeleton count={6} label={`Loading ${labels.experiences}…`} />
    );
  const [latest, ...earlier] = recent.data.pages.flatMap((page) => page.items);
  const me = recent.data.pages[0]?.ledgerPartyId ?? null;
  if (!latest)
    return (
      <EmptyState
        size="page"
        icon={RankingsIcon}
        description="A name is enough. Add a photo, a note or a score when you have them."
        action={<LogLink scope={scope} variant="outline" />}
      >
        No {labels.experiences} logged yet.
      </EmptyState>
    );
  const earlierTitle = `Earlier ${labels.experiences}`;
  return (
    <Stack gap="lg">
      <ExperienceCard
        key={latest.id}
        experience={latest}
        scope={scope}
        me={me}
      />
      {earlier.length > 0 ? (
        <Section headingAs="h2" title={earlierTitle}>
          <ExperienceList
            aria-label={earlierTitle}
            experiences={earlier}
            scope={scope}
            me={me}
            onOpen={onOpen}
          />
          <MoreButton query={recent} />
        </Section>
      ) : null}
    </Stack>
  );
}

/** One Product: its facts and every time the household tried it. */
function ProductHistory({
  productId,
  scope,
  onOpen,
}: {
  productId: ProductShortcode;
  scope: ProductScope;
  onOpen: (experienceId: string) => void;
}) {
  const { profile } = scope;
  const { labels } = profile;
  const history = useInfiniteQuery(experiencePages({ productId }));
  const back = (
    <Button
      variant="ghost"
      size="sm"
      className="self-start"
      nativeButton={false}
      render={<Link to="/rankings" search={productRankings(scope)} />}
    >
      <BackIcon aria-hidden />
      Recent {labels.experiences}
    </Button>
  );
  if (!history.data)
    return (
      <Stack gap="md">
        {back}
        {history.isError ? (
          <QueryError query={history} title={labels.experiences} />
        ) : (
          <ListLoadingSkeleton
            count={6}
            label={`Loading ${labels.experiences}…`}
          />
        )}
      </Stack>
    );
  const items = history.data.pages.flatMap((page) => page.items);
  // The read also lists Products that share this rank, such as other sizes.
  const own = items.find(({ product }) => product.id === productId);
  if (!own)
    return (
      <Stack gap="md">
        {back}
        <Row align="center" gap="sm" wrap>
          <EntityRefLink entity="product" id={productId} />
          <LogLink scope={scope} productId={productId} variant="outline" />
        </Row>
        {!history.hasNextPage && !history.isError && (
          <EmptyState size="inline">
            No {labels.experiences} of this {labels.product.toLowerCase()} yet.
          </EmptyState>
        )}
        {items.length > 0 ? (
          <ExperienceList
            aria-label={`${sentenceCase(labels.experiences)} that share its rank`}
            experiences={items}
            scope={scope}
            me={history.data.pages[0]?.ledgerPartyId ?? null}
            onOpen={onOpen}
          />
        ) : null}
        <MoreButton query={history} />
      </Stack>
    );
  const { product } = own;
  const title = productTitle(product, profile);
  const ranked = rankFields(profile);
  return (
    <Stack gap="lg">
      {back}
      <PhotoLayout
        url={
          product.photoUrl ??
          items.map(experiencePhoto).find((url) => url !== null) ??
          null
        }
        title={title}
        heading={
          <Stack gap="sm" className="min-w-0">
            <h2 className="font-editorial text-xl/7 text-balance wrap-anywhere text-foreground-strong md:text-3xl/9">
              {title}
            </h2>
            <Row gap="sm" wrap>
              <LogLink scope={scope} productId={productId} />
              <CompareLink scope={scope} targetId={own.targetId} />
            </Row>
          </Stack>
        }
      >
        <Facts
          layout="list"
          facts={[
            { label: labels.brand, value: product.brand, hide: !product.brand },
            ...profile.fields.map((field) => ({
              label: field.label,
              value: product.attributes[field.key] ?? "Unknown",
              // What decides the rank says so when nobody knows it.
              hide: !product.attributes[field.key] && !ranked.includes(field),
            })),
            { label: labels.size, value: product.size, hide: !product.size },
            {
              label: "Product",
              value: (
                <EntityRefLink
                  entity="product"
                  id={product.id}
                  name={product.name}
                />
              ),
            },
          ]}
        />
      </PhotoLayout>
      <Section headingAs="h2" title={sentenceCase(labels.experiences)}>
        <ExperienceList
          aria-label={sentenceCase(labels.experiences)}
          experiences={items}
          scope={scope}
          me={history.data.pages[0]?.ledgerPartyId ?? null}
          oneProduct
          onOpen={onOpen}
        />
        <MoreButton query={history} />
      </Section>
    </Stack>
  );
}

/** An experience reopened from a list, to read or to add to. */
function ReopenedExperience({
  experienceId,
  scope,
  onClose,
}: {
  experienceId: string;
  scope: ProductScope;
  onClose: () => void;
}) {
  const { labels } = scope.profile;
  const read = useQuery(ranking.experiences.queryOptions({ experienceId }));
  const experience = read.data?.items[0];
  return (
    <Overlay
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      size="lg"
      title={
        experience
          ? productTitle(experience.product, scope.profile)
          : sentenceCase(labels.experience)
      }
      description={
        experience
          ? productSummary(experience.product, scope.profile) || undefined
          : undefined
      }
    >
      {experience ? (
        <ExperienceCard
          experience={experience}
          scope={scope}
          me={read.data?.ledgerPartyId ?? null}
          onRemoved={onClose}
        />
      ) : read.isError ? (
        <QueryError query={read} title={`this ${labels.experience}`} />
      ) : read.isPending ? (
        <ListLoadingSkeleton
          count={4}
          label={`Loading ${labels.experience}…`}
        />
      ) : (
        <EmptyState size="inline">
          This {labels.experience} was removed.
        </EmptyState>
      )}
    </Overlay>
  );
}

/** Lets a category without a setup take one, which is an ordinary category edit. */
function SetupPicker({
  scope,
  profiles,
}: {
  scope: ProductScope;
  profiles: RankingScopesOut["profiles"];
}) {
  const commands = useEntityActionCommands("productCategory");
  const [pending, setPending] = useState(false);
  if (scope.profileKey !== null || profiles.length === 0) return null;
  const write = async (ratingProfile: ProductScope["profileKey"]) => {
    setPending(true);
    try {
      await commands.updateAction(
        { id: scope.categoryId, data: { ratingProfile } },
        "full",
      );
      toast.success(
        ratingProfile ? "Setup saved" : "Setup removed",
        ratingProfile
          ? { action: { label: "Undo", onClick: () => void write(null) } }
          : undefined,
      );
    } catch (error) {
      showErrorToast(error);
    } finally {
      setPending(false);
    }
  };
  return (
    <Picker
      mode="choose"
      compact
      label="Rating setup"
      disabled={pending}
      value="general"
      onValueChange={(value) => {
        const chosen = profiles.find(({ key }) => key === value);
        if (chosen) void write(chosen.key);
      }}
      options={[
        { value: "general", label: "General setup" },
        ...profiles.map(({ key, profile }) => ({
          value: key,
          label: `${profile.labels.product} setup`,
        })),
      ]}
    />
  );
}

function CategoryRankings({
  scope,
  profiles,
  search,
  onSearchChange,
}: {
  scope: ProductScope;
  profiles: RankingScopesOut["profiles"];
  search: RankingsSearch;
  onSearchChange: SearchChange;
}) {
  const { labels } = scope.profile;
  const [openId, setOpenId] = useState<string | null>(null);
  const session = useInfiniteQuery(
    experiencePages({ categoryId: scope.categoryId }),
  );
  const me = session.data?.pages[0]?.ledgerPartyId ?? null;
  const logLink = <LogLink scope={scope} variant="outline" />;
  const closeLog = () => onSearchChange({ ...search, create: undefined });
  return (
    <Stack gap="md">
      <Row align="center" gap="sm" wrap>
        <EntityRefLink
          entity="productCategory"
          id={scope.categoryId}
          name={scope.name}
          emoji={scope.emoji}
        />
        <Button
          variant="ghost"
          size="sm"
          nativeButton={false}
          render={<Link to="/rankings" search={{ scope: "products" }} />}
        >
          Change category
        </Button>
        <SetupPicker scope={scope} profiles={profiles} />
        <span className="ml-auto">
          <LogLink scope={scope} />
        </span>
      </Row>
      <Picker
        mode="segmented"
        compact
        label="View"
        value={search.pane ?? "recent"}
        onValueChange={(value) =>
          onSearchChange(
            productRankings(scope, {
              pane:
                value === "compare" || value === "leaderboard"
                  ? value
                  : undefined,
            }),
            { push: true },
          )
        }
        options={[
          { value: "recent", label: "Recent" },
          { value: "compare", label: "Compare" },
          { value: "leaderboard", label: "Rankings" },
        ]}
      />
      {search.pane === "compare" ? (
        <RankingArena
          // A new focus starts its own one-match flow.
          key={search.product}
          input={{ scope: "products", categoryId: scope.categoryId }}
          focusTargetIds={search.product ? [search.product] : undefined}
          onContinue={() =>
            onSearchChange(productRankings(scope, { pane: "compare" }))
          }
          emptyAction={logLink}
          completedAction={
            <Button
              variant="outline"
              size="sm"
              nativeButton={false}
              render={<Link to="/rankings" search={productRankings(scope)} />}
            >
              Done
            </Button>
          }
        />
      ) : search.pane === "leaderboard" ? (
        <RankingStandings
          input={{ scope: "products", categoryId: scope.categoryId }}
          itemLabel={labels.product}
          view={search.view}
          member={search.member}
          onAudienceChange={(audience) =>
            onSearchChange({
              ...productRankings(scope, { pane: "leaderboard" }),
              ...audience,
            })
          }
          emptyAction={logLink}
        />
      ) : search.product ? (
        <ProductHistory
          key={search.product}
          productId={search.product}
          scope={scope}
          onOpen={setOpenId}
        />
      ) : (
        <RecentExperiences scope={scope} onOpen={setOpenId} />
      )}
      {openId ? (
        <ReopenedExperience
          key={openId}
          experienceId={openId}
          scope={scope}
          onClose={() => setOpenId(null)}
        />
      ) : null}
      {search.create && !session.data && session.isError ? (
        <QueryError query={session} title={`the ${labels.experience} form`} />
      ) : null}
      {search.create && session.isPending ? (
        <ListLoadingSkeleton
          count={1}
          label={`Loading the ${labels.experience} form…`}
        />
      ) : null}
      {search.create && session.data ? (
        <ExperienceLogDialog
          scope={scope}
          me={me}
          productId={search.pane ? undefined : search.product}
          onReopen={(experienceId) => {
            setOpenId(experienceId);
            closeLog();
          }}
          onClose={closeLog}
        />
      ) : null}
    </Stack>
  );
}

function ResolvedCategory({
  categoryId,
  search,
  onSearchChange,
}: {
  categoryId: ProductCategoryShortcode;
  search: RankingsSearch;
  onSearchChange: SearchChange;
}) {
  // A subcategory ranks inside the category that supplies its setup.
  const query = useQuery(ranking.scopes.queryOptions({ categoryId }));
  const scope = query.data?.scopes[0];
  if (query.isPending)
    return <ListLoadingSkeleton count={4} label="Loading category…" />;
  if (query.isError && !scope)
    return <QueryError query={query} title="this category" />;
  if (!scope) return <CategoryChooser />;
  return (
    <CategoryRankings
      // Nothing one category loaded or left open carries into another.
      key={scope.categoryId}
      scope={scope}
      profiles={query.data?.profiles ?? []}
      search={search}
      onSearchChange={onSearchChange}
    />
  );
}

/** Rate the Products of one category: recent, blind comparison and rankings. */
export function ProductRankings({
  search,
  onSearchChange,
}: {
  search: RankingsSearch;
  onSearchChange: SearchChange;
}) {
  return search.category ? (
    <ResolvedCategory
      key={search.category}
      categoryId={search.category}
      search={search}
      onSearchChange={onSearchChange}
    />
  ) : (
    <CategoryChooser />
  );
}
