import { NAV_ROOTS } from "@cubby/schemas/sidebar-manifest";
import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";

import {
  completeNavLeaves,
  type NavItem,
  navIconClass,
  navItemLinkProps,
  recordTopics,
} from "~/entity/navigation/nav-items";
import {
  NavigationBadgeLink,
  type NavigationCountFor,
  useNavigationCounts,
} from "~/entity/navigation/navigation-count-badge";
import { Page } from "~/entity/page/page";
import { DomainDot, IconTile } from "~/ui/domain/icon-tile";
import { SearchIcon } from "~/ui/icons/search.gen";
import { Input } from "~/ui/primitives/input";

const rootLabel = (item: NavItem) =>
  NAV_ROOTS.find((root) => root.id === item.root)?.label ?? "System tools";

/** Any page by name or alias, whichever root owns it. */
function pagesNamed(query: string): NavItem[] {
  const needle = query.toLocaleLowerCase();
  return completeNavLeaves.filter(
    (item) =>
      item.to !== "/records" &&
      [item.label, ...(item.aliases ?? [])].some((name) =>
        name.toLocaleLowerCase().includes(needle),
      ),
  );
}

function PageRow({
  item,
  countFor,
  note,
}: {
  item: NavItem;
  countFor: NavigationCountFor;
  note?: string;
}) {
  const Icon = item.icon;
  return (
    <NavigationBadgeLink
      {...countFor(item)}
      item={item}
      render={(badge) => (
        <Link
          {...navItemLinkProps(item, false)}
          className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-well px-2 text-sm text-foreground-secondary hover:bg-fill-1 hover:text-foreground-strong md:min-h-8"
        >
          {item.domain ? (
            <IconTile
              size="xs"
              domain={item.domain}
              variant="solid"
              aria-hidden="true"
            >
              <Icon weight="bold" />
            </IconTile>
          ) : (
            <Icon
              className={`mx-0.5 size-4 shrink-0 ${navIconClass(item)}`}
              aria-hidden
            />
          )}
          <span className="min-w-0 truncate">{item.label}</span>
          {badge}
          {note && (
            <span className="ml-auto shrink-0 pl-2 text-xs text-muted-foreground">
              {note}
            </span>
          )}
        </Link>
      )}
    />
  );
}

/**
 * The Records root: every list by topic, from the shared navigation manifest.
 * The filter also finds pages under the other roots, so a name never dead-ends.
 */
export function RecordsPage() {
  const countFor = useNavigationCounts();
  const [query, setQuery] = useState("");
  const headingId = useId();
  const trimmed = query.trim();
  const matches = trimmed ? pagesNamed(trimmed) : [];
  return (
    <Page variant="list" title="Records">
      <div className="space-y-4 pb-4">
        <div className="relative max-w-md">
          <SearchIcon
            aria-hidden
            className="absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Find a list or page…"
            aria-label="Find a list or page"
            className="pl-8 max-md:min-h-11"
          />
        </div>
        <output className="sr-only">
          {trimmed
            ? `${matches.length} ${matches.length === 1 ? "page" : "pages"} found`
            : null}
        </output>
        {trimmed ? (
          matches.length > 0 ? (
            <ul aria-label="Matching pages" className="max-w-md">
              {matches.map((item) => (
                <li key={`${item.to}:${item.label}`} className="flex">
                  <PageRow
                    item={item}
                    countFor={countFor}
                    note={rootLabel(item)}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">
              No list or page matches “{trimmed}”.
            </p>
          )
        ) : (
          <div className="columns-1 gap-6 sm:columns-2 lg:columns-3">
            {recordTopics.map((topic) => (
              <section
                key={topic.id}
                aria-labelledby={`${headingId}-${topic.id}`}
                className="mb-4 break-inside-avoid"
              >
                <h2
                  id={`${headingId}-${topic.id}`}
                  className="flex h-7 items-center gap-2 px-2 text-sm font-semibold text-foreground-strong"
                >
                  <span
                    aria-hidden="true"
                    className="inline-flex size-5 shrink-0 items-center justify-center"
                  >
                    {topic.domain ? (
                      <DomainDot domain={topic.domain} />
                    ) : (
                      <span className="size-2 rounded-full bg-muted-foreground" />
                    )}
                  </span>
                  {topic.label}
                </h2>
                <ul>
                  {topic.lists.map(({ item, actions }) => (
                    <li key={String(item.to)}>
                      <div className="flex items-center">
                        <PageRow item={item} countFor={countFor} />
                      </div>
                      {actions.length > 0 && (
                        <div className="flex items-center gap-2 px-2">
                          <span
                            aria-hidden="true"
                            className="size-5 shrink-0"
                          />
                          <div className="flex flex-wrap items-center gap-x-3">
                            {actions.map((action) => (
                              <Link
                                key={String(action.to)}
                                {...navItemLinkProps(action, false)}
                                className="inline-flex min-h-11 items-center text-xs text-link hover:underline md:min-h-7"
                              >
                                {action.label}
                              </Link>
                            ))}
                          </div>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>
    </Page>
  );
}
