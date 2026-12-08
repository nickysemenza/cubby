import { rawSource } from "../../artifacts.ts";
import { pascalCase } from "@cubby/shared/text-case";
import { generatedHeader, yamlGeneratedHeader } from "../../artifacts.ts";
import type {
  CompiledEntity,
  EntityArtifacts,
  SourceRef,
} from "../declarations.ts";
import { entityProjectionMaps } from "./capabilities.ts";
import { browserRoutes } from "./routes.ts";

const importLine = (ref: SourceRef) =>
  `import { ${ref.export} } from ${JSON.stringify(ref.module)};`;

// The router plugin's splitter re-parses an inlined call expression with a
// JSX-less babel config, so page bodies are bound to consts and only the
// identifier reaches the literal options object (see `list-page.tsx`).
const splitterNote =
  "// Bound to a const, not inlined into the options object: the router plugin's\n" +
  "// splitter re-parses an inlined call expression with a JSX-less babel config,\n" +
  "// so only the identifier path survives a page body that renders JSX.\n";

type RoutedEntity = CompiledEntity & {
  route: NonNullable<CompiledEntity["route"]>;
};

const GENERIC_DETAIL = {
  module: "~/entity/entity-detail/generic-entity-detail",
  export: "GenericEntityDetail",
} as const satisfies SourceRef;

const renderIndexRoute = (entity: RoutedEntity, listed: boolean): string => {
  const { basePath } = browserRoutes(entity);
  const page = `${pascalCase(basePath)}Page`;
  const plural = entity.inspector.plural ?? entity.inspector.singular;
  // `create: "dialog"` renders the capture trigger (it is also what makes
  // `?create=true` addressable); `create: "page"` links the hand-written
  // `/new` route. Every other header affordance comes from the manifest's
  // `list.actions` / `list.links` through the generic list page.
  const createAction =
    entity.route.create === "dialog"
      ? `<CreateDialogAction request={captureRequest(${JSON.stringify(entity.key)})} />`
      : entity.route.create === "page"
        ? `<Button render={<Link to=${JSON.stringify(`/${basePath}/new`)} />} nativeButton={false}><PlusIcon />New</Button>`
        : null;
  const imports = [
    ...(entity.route.create === "page"
      ? [
          'import { createFileRoute, Link, stripSearchParams } from "@tanstack/react-router";',
          'import { PlusIcon } from "@phosphor-icons/react/dist/csr/Plus";',
        ]
      : [
          'import { createFileRoute, stripSearchParams } from "@tanstack/react-router";',
        ]),
    "",
    ...(entity.route.create === "dialog"
      ? [
          'import { CreateDialogAction } from "~/entity/editing/create-dialog-action";',
        ]
      : []),
    'import { listPage } from "~/entity/routing/list-page";',
    'import { ensureEntityMetadata } from "~/entity/metadata";',
    ...(entity.route.listColumns ? [importLine(entity.route.listColumns)] : []),
    ...(entity.route.listReadProjection
      ? [importLine(entity.route.listReadProjection)]
      : []),
    ...(entity.route.create === "page"
      ? ['import { Button } from "~/ui/primitives/button";']
      : []),
    ...(entity.route.create === "dialog"
      ? ['import { captureRequest } from "~/entity/editing/editor-requests";']
      : []),
    ...(listed
      ? ['import { entityListLoader } from "~/entity/entity-list-ssr";']
      : []),
    'import { entitySearch } from "~/entity/generated/entity-search.gen";',
    'import { pageTitle } from "~/lib/page-title";',
  ];
  return (
    generatedHeader +
    `${imports.join("\n")}\n\n` +
    splitterNote +
    `const ${page} = listPage({\n` +
    `  entity: ${JSON.stringify(entity.key)},\n` +
    (entity.route.listColumns
      ? `  override: ${entity.route.listColumns.export},\n`
      : "") +
    (entity.route.listReadProjection
      ? `  readProjection: ${entity.route.listReadProjection.export},\n`
      : "") +
    (createAction === null ? "" : `  actions: () => ${createAction},\n`) +
    "});\n" +
    (listed
      ? `const ${page}Loader = entityListLoader(${JSON.stringify(entity.key)}${entity.route.listReadProjection ? `, ${entity.route.listReadProjection.export}` : ""});\n`
      : "") +
    "\n" +
    `export const Route = createFileRoute(${JSON.stringify(`/_authenticated/${basePath}/`)})({\n` +
    `  beforeLoad: ({ context }) => ensureEntityMetadata(context.queryClient, ${JSON.stringify(entity.key)}).then(() => undefined),\n` +
    `  validateSearch: entitySearch.${entity.key}.validate,\n` +
    `  search: { middlewares: [stripSearchParams(entitySearch.${entity.key}.defaults)] },\n` +
    // Only kernel-backed list routes share the eager opening-page plan.
    (listed
      ? `  loaderDeps: ({ search }) => search,\n  loader: ${page}Loader,\n`
      : "") +
    `  head: () => ({ meta: [{ title: pageTitle(${JSON.stringify(plural)}) }] }),\n` +
    `  component: ${page},\n` +
    "});\n"
  );
};

/**
 * A dialog-created entity has no form route: its capture dialog is the list's
 * `?create=true`. This static `/new` keeps a bookmark or share link off the
 * `/$shortcode` detail route (which would read "new" as a record id), and
 * keeps the link's own search and fragment.
 */
const renderNewRoute = (entity: RoutedEntity): string => {
  const { basePath } = browserRoutes(entity);
  return (
    generatedHeader +
    'import { createFileRoute, redirect } from "@tanstack/react-router";\n\n' +
    `export const Route = createFileRoute(${JSON.stringify(`/_authenticated/${basePath}/new`)})({\n` +
    "  beforeLoad: ({ location }) => {\n" +
    `    throw redirect({ to: ${JSON.stringify(`/${basePath}`)}, search: { ...location.search, create: true }, hash: location.hash || undefined, replace: true });\n` +
    "  },\n" +
    "});\n"
  );
};

const renderDetailRoute = (entity: RoutedEntity): string => {
  const { basePath, detailParam } = browserRoutes(entity);
  const name = pascalCase(basePath);
  const query = (shortcode: string) =>
    `entityDetailFor(${JSON.stringify(entity.key)}).queryOptions(${shortcode})`;
  const imports = [
    'import { createFileRoute } from "@tanstack/react-router";',
    "",
    importLine(GENERIC_DETAIL),
    'import { ensureEntityMetadata } from "~/entity/metadata";',
    'import { ensureDetailRecord } from "~/entity/routing/detail-loader";',
    'import { detailPage, notFoundPage } from "~/entity/routing/detail-page";',
    'import { RouteErrorComponent } from "~/ui/primitives/route-error";',
    'import { DetailPagePending } from "~/entity/navigation/route-pending";',
    'import { entityDetailFor } from "~/entity/entity-detail";',
    'import { shortcodeHead } from "~/lib/page-title";',
  ];
  return (
    generatedHeader +
    `${imports.join("\n")}\n\n` +
    splitterNote +
    `const ${name}DetailPage = detailPage({\n` +
    `  entity: ${JSON.stringify(entity.key)},\n` +
    `  query: (${detailParam}) => ${query(detailParam)},\n` +
    `  render: (record, ${detailParam}) => <${GENERIC_DETAIL.export} key={${detailParam}} entity=${JSON.stringify(entity.key)} record={record} />,\n` +
    "});\n\n" +
    `const ${name}NotFound = notFoundPage(${JSON.stringify(entity.key)});\n\n` +
    `export const Route = createFileRoute(${JSON.stringify(`/_authenticated/${basePath}/$${detailParam}`)})({\n` +
    "  loader: async ({ params, context, location }) => {\n" +
    "    await Promise.all([\n" +
    `      ensureDetailRecord(context.queryClient, ${query(`params.${detailParam}`)}, {\n` +
    `        entity: ${JSON.stringify(entity.key)},\n` +
    `        shortcode: params.${detailParam},\n` +
    "        href: location.href,\n" +
    "      }),\n" +
    `      ensureEntityMetadata(context.queryClient, ${JSON.stringify(entity.key)}),\n` +
    "    ]);\n" +
    "  },\n" +
    "  pendingComponent: DetailPagePending,\n" +
    "  pendingMs: 0,\n" +
    "  pendingMinMs: 0,\n" +
    "  errorComponent: RouteErrorComponent,\n" +
    `  notFoundComponent: ${name}NotFound,\n` +
    "  head: shortcodeHead,\n" +
    `  component: ${name}DetailPage,\n` +
    "});\n"
  );
};

/**
 * The boilerplate list, detail and `/new` redirect route modules, one per
 * `route.list` / `route.detail` / dialog `route.create` declaration. They live beside the hand-written routes
 * (TanStack's file router needs physical files, and a `__virtual.ts` would
 * take over the whole directory), carrying the generated header so the
 * extraneous-file cleanup covers them.
 */
export const renderBrowserRouteArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const listed = new Set(
    entityProjectionMaps(entities).list.map((entity) => entity.key),
  );
  const directory = "apps/web/src/routes/_authenticated";
  const modules = entities
    .filter(
      (entity): entity is RoutedEntity =>
        entity.route !== null && entity.descriptor.browserRoutes !== false,
    )
    .flatMap((entity) => {
      const { stem, detailParam } = browserRoutes(entity);
      return [
        ...(entity.route.list === null
          ? []
          : [
              {
                relativePath: `${directory}/${stem}.index.tsx`,
                source: rawSource(
                  renderIndexRoute(entity, listed.has(entity.key)),
                ),
              },
            ]),
        ...(entity.route.detail === null
          ? []
          : [
              {
                relativePath: `${directory}/${stem}.$${detailParam}.tsx`,
                source: rawSource(renderDetailRoute(entity)),
              },
            ]),
        ...(entity.route.create === "dialog"
          ? [
              {
                relativePath: `${directory}/${stem}.new.tsx`,
                source: rawSource(renderNewRoute(entity)),
              },
            ]
          : []),
      ];
    });
  // The modules sit beside hand-written routes, so the directory's own
  // ignore file (itself generated, and ignoring itself) keeps them out of git.
  return [
    ...modules,
    {
      relativePath: `${directory}/.gitignore`,
      source:
        yamlGeneratedHeader +
        [
          ".gitignore",
          ...modules.map(({ relativePath }) =>
            relativePath.slice(directory.length + 1),
          ),
        ]
          .map((name) => `/${name}\n`)
          .join(""),
    },
  ];
};
