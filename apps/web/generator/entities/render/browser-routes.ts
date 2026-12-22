import { rawSource } from "../../artifacts.ts";
import { pascalCase } from "@cubby/schemas/values/text-case";
import { generatedHeader } from "../../artifacts.ts";
import type {
  CompiledEntity,
  EntityArtifacts,
  SourceRef,
} from "../declarations.ts";
import { entityProjectionMaps } from "./capabilities.ts";
import { browserRoutes } from "./routes.ts";

const importLine = (ref: SourceRef) =>
  `import { ${ref.export} } from ${JSON.stringify(ref.module)};`;

type RoutedEntity = CompiledEntity & {
  route: NonNullable<CompiledEntity["route"]>;
};

const GENERIC_DETAIL = {
  module: "~/entity/entity-detail/generic-entity-detail",
  export: "GenericEntityDetail",
} as const satisfies SourceRef;

const renderIndexPageImpl = (entity: RoutedEntity): string => {
  const { basePath } = browserRoutes(entity);
  // `create: "dialog"` renders the capture trigger (it is also what makes
  // `?create=true` addressable); `create: "page"` links the hand-written
  // `/new` route. Every other header affordance comes from the manifest's
  // `list.actions` / `list.links` through the generic list page.
  const createAction =
    entity.route.create === "dialog"
      ? `<CreateDialogAction request={captureRequest(${JSON.stringify(entity.key)})} />`
      : entity.route.create === "page"
        ? `<Button render={<Link to=${JSON.stringify(`/${basePath}/new`)} />} nativeButton={false}><AddIcon />New</Button>`
        : null;
  const imports = [
    ...(entity.route.create === "page"
      ? [
          'import { Link } from "@tanstack/react-router";',
          'import { AddIcon } from "~/ui/icons/add.gen";',
          'import { Button } from "~/ui/primitives/button";',
        ]
      : []),
    ...(entity.route.create === "dialog"
      ? [
          'import { CreateDialogAction } from "~/entity/editing/create-dialog-action";',
          'import { captureRequest } from "~/entity/editing/editor-requests";',
        ]
      : []),
    'import { listPage } from "~/entity/routing/list-page";',
    ...(entity.route.listColumns ? [importLine(entity.route.listColumns)] : []),
    ...(entity.route.listReadProjection
      ? [importLine(entity.route.listReadProjection)]
      : []),
  ];
  return (
    generatedHeader +
    `${imports.join("\n")}\n\n` +
    `export const Page = listPage({\n` +
    `  entity: ${JSON.stringify(entity.key)},\n` +
    (entity.route.listColumns
      ? `  override: ${entity.route.listColumns.export},\n`
      : "") +
    (entity.route.listReadProjection
      ? `  readProjection: ${entity.route.listReadProjection.export},\n`
      : "") +
    (createAction === null ? "" : `  actions: () => ${createAction},\n`) +
    "});\n"
  );
};

/**
 * Lists the browser renders. Rendering one on the server fills the isolate's
 * 128 MB, and production then spends most of the request collecting garbage.
 * The server still gates sign-in and sends the shell and title. A list added
 * here also needs its opening read in `early-list-read.ts`.
 */
const BROWSER_RENDERED_LISTS: ReadonlySet<string> = new Set(["product"]);

const renderIndexRoute = (entity: RoutedEntity, listed: boolean): string => {
  const { stem, basePath } = browserRoutes(entity);
  const page = `${pascalCase(basePath)}Page`;
  const plural = entity.inspector.plural ?? entity.inspector.singular;
  const imports = [
    'import { createFileRoute, stripSearchParams } from "@tanstack/react-router";',
    "",
    `import { Page as ${page} } from "#web/generated-route-page/${stem}.index";`,
    'import { ensureEntityMetadata } from "~/entity/metadata";',
    ...(listed && entity.route.listReadProjection
      ? [importLine(entity.route.listReadProjection)]
      : []),
    ...(listed
      ? [
          'import { listLoaderDeps } from "~/entity/entity-list/list-loader-deps";',
          'import { entityListLoader } from "~/entity/entity-list-ssr";',
        ]
      : []),
    `import { search as entitySearch } from "~/entity/generated/entity-search.${entity.key}.gen";`,
    'import { pageTitle } from "~/lib/page-title";',
  ];
  return (
    generatedHeader +
    `${imports.join("\n")}\n\n` +
    (listed
      ? `const ${page}Loader = entityListLoader(${JSON.stringify(entity.key)}${entity.route.listReadProjection ? `, ${entity.route.listReadProjection.export}` : ""});\n\n`
      : "") +
    `export const Route = createFileRoute(${JSON.stringify(`/_authenticated/(generated)/${basePath}/`)})({\n` +
    (BROWSER_RENDERED_LISTS.has(entity.key) ? "  ssr: false,\n" : "") +
    `  beforeLoad: ({ context }) => ensureEntityMetadata(context.queryClient, ${JSON.stringify(entity.key)}).then(() => undefined),\n` +
    `  validateSearch: entitySearch.validate,\n` +
    `  search: { middlewares: [stripSearchParams(entitySearch.defaults)] },\n` +
    // Only kernel-backed list routes share the eager opening-page plan; its
    // deps drop the keys that plan never reads (`listLoaderDeps`).
    (listed
      ? `  loaderDeps: listLoaderDeps,\n  loader: ${page}Loader,\n`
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
    `export const Route = createFileRoute(${JSON.stringify(`/_authenticated/(generated)/${basePath}/new`)})({\n` +
    "  beforeLoad: ({ location }) => {\n" +
    `    throw redirect({ to: ${JSON.stringify(`/${basePath}`)}, search: { ...location.search, create: true }, hash: location.hash || undefined, replace: true });\n` +
    "  },\n" +
    "});\n"
  );
};

const renderDetailPageImpl = (entity: RoutedEntity): string => {
  const { detailParam } = browserRoutes(entity);
  const query = (shortcode: string) =>
    `entityDetailFor(${JSON.stringify(entity.key)}).queryOptions(${shortcode})`;
  const imports = [
    importLine(GENERIC_DETAIL),
    'import { detailPage, notFoundPage } from "~/entity/routing/detail-page";',
    'import { entityDetailFor } from "~/entity/entity-detail";',
  ];
  return (
    generatedHeader +
    `${imports.join("\n")}\n\n` +
    `export const Page = detailPage({\n` +
    `  entity: ${JSON.stringify(entity.key)},\n` +
    `  query: (${detailParam}) => ${query(detailParam)},\n` +
    `  render: (record, ${detailParam}) => <${GENERIC_DETAIL.export} key={${detailParam}} entity=${JSON.stringify(entity.key)} record={record} />,\n` +
    "});\n\n" +
    `export const NotFound = notFoundPage(${JSON.stringify(entity.key)});\n`
  );
};

const renderDetailRoute = (entity: RoutedEntity): string => {
  const { stem, basePath, detailParam } = browserRoutes(entity);
  const name = pascalCase(basePath);
  const query = (shortcode: string) =>
    `entityDetailFor(${JSON.stringify(entity.key)}).queryOptions(${shortcode})`;
  const imports = [
    'import { createFileRoute } from "@tanstack/react-router";',
    "",
    `import { NotFound as ${name}NotFound, Page as ${name}DetailPage } from "#web/generated-route-page/${stem}.detail";`,
    'import { DetailPagePending, RouteErrorComponent } from "#web/route-chrome";',
    'import { ensureEntityMetadata } from "~/entity/metadata";',
    'import { ensureDetailRecord } from "~/entity/routing/detail-loader";',
    'import { entityDetailFor } from "~/entity/entity-detail";',
    'import { shortcodeHead } from "~/lib/page-title";',
  ];
  return (
    generatedHeader +
    `${imports.join("\n")}\n\n` +
    `export const Route = createFileRoute(${JSON.stringify(`/_authenticated/(generated)/${basePath}/$${detailParam}`)})({\n` +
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
 * `route.list` / `route.detail` / dialog `route.create` declaration. They live
 * in the pathless `_authenticated/(generated)/` group so URL paths stay
 * identical while generated files stay cleanly separated from hand-written routes.
 */
export const renderBrowserRouteArtifacts = (
  entities: readonly CompiledEntity[],
): EntityArtifacts[] => {
  const listed = new Set(
    entityProjectionMaps(entities).list.map((entity) => entity.key),
  );
  const directory = "apps/web/src/routes/_authenticated/(generated)";
  const implDirectory = "apps/web/src/lib/generated/route-page-impls";
  return entities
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
                relativePath: `${implDirectory}/${stem}.index.gen.tsx`,
                source: rawSource(renderIndexPageImpl(entity)),
              },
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
                relativePath: `${implDirectory}/${stem}.detail.gen.tsx`,
                source: rawSource(renderDetailPageImpl(entity)),
              },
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
};
