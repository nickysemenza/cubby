import { entitySchema } from "@cubby/schemas/entity";
import { entityGraphRootSchema } from "@cubby/schemas/entity-graph";
import { NetworkIcon } from "@phosphor-icons/react/dist/csr/Network";
import { createFileRoute } from "@tanstack/react-router";
import { useMemo } from "react";
import { z } from "zod";

import { entityLabel } from "~/entity/entities";
import { Page } from "~/entity/page/page";
import { EntityGraphPicker } from "~/entity/relationships/entity-graph-picker";
import { GraphExplorer } from "~/entity/relationships/graph-explorer";
import { pageTitle } from "~/lib/page-title";
import { Kbd } from "~/ui/primitives/kbd";
import { Description } from "~/ui/text/description";

export const Route = createFileRoute("/_authenticated/graph")({
  validateSearch: z.object({
    entity: entitySchema.optional().catch(undefined),
    root: z.string().optional().catch(undefined),
    selected: z.string().optional().catch(undefined),
    destination: z.string().optional().catch(undefined),
    start: z.string().optional().catch(undefined),
  }),
  head: () => ({ meta: [{ title: pageTitle("Graph") }] }),
  component: GraphPage,
});

function GraphPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const root = useMemo(
    () =>
      entityGraphRootSchema.safeParse({
        entityKind: search.entity,
        entityId: search.root,
      }).data,
    [search.entity, search.root],
  );

  return (
    <Page variant="bare" layout="viewport">
      <div className="flex h-full min-h-0 flex-col bg-background">
        {/* Compact Flowly-style top studio header */}
        <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border bg-background px-3">
          <div className="flex items-center gap-2">
            <span className="flex size-7 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <NetworkIcon className="size-4" aria-hidden />
            </span>
            <h1 className="text-sm font-semibold tracking-tight">Graph</h1>
            {root ? (
              <span className="hidden items-center gap-1.5 text-xs text-muted-foreground sm:inline-flex">
                <span aria-hidden>/</span>
                <span>{entityLabel(root.entityKind)}</span>
                <span className="font-mono text-2xs">{root.entityId}</span>
              </span>
            ) : null}
          </div>
          <div className="ml-auto flex w-full max-w-xs items-center gap-2">
            <EntityGraphPicker
              placeholder="Switch starting record…"
              onSelect={(value) =>
                void navigate({
                  search: { entity: value.entity, root: value.id },
                })
              }
            />
          </div>
        </header>

        {root ? (
          <GraphExplorer
            fill
            key={`${root.entityKind}:${root.entityId}`}
            root={root}
            initialSelected={search.selected}
            initialDestination={search.destination}
            initialPathStart={search.start}
            onRootChange={(value) =>
              void navigate({
                search: { entity: value.entityKind, root: value.entityId },
              })
            }
            onNavigationChange={(state) =>
              void navigate({
                search: (old) => ({ ...old, ...state }),
                replace: true,
              })
            }
          />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
            <div className="flex size-12 items-center justify-center rounded-2xl bg-primary/10 text-primary ring-1 ring-primary/20">
              <NetworkIcon className="size-6" aria-hidden />
            </div>
            <div className="max-w-md space-y-1.5">
              <h2 className="text-base font-semibold">
                Explore your household graph
              </h2>
              <Description>
                Pick any product, purchase, vendor, location, recipe, or project
                to map its connections, trace paths, and inspect rolled-up spend
                and status.
              </Description>
            </div>
            <div className="w-full max-w-sm">
              <EntityGraphPicker
                placeholder="Find a starting record…"
                onSelect={(value) =>
                  void navigate({
                    search: { entity: value.entity, root: value.id },
                  })
                }
              />
            </div>
            <p className="hidden items-center gap-1.5 text-xs text-muted-foreground sm:flex">
              Tip: press <Kbd>/</Kbd> to spotlight records, <Kbd>V</Kbd>/
              <Kbd>H</Kbd> to switch Select/Pan, or <Kbd>L</Kbd> to cycle
              layouts.
            </p>
          </div>
        )}
      </div>
    </Page>
  );
}
