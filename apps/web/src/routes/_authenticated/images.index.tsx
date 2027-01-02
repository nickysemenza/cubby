import { createFileRoute, stripSearchParams } from "@tanstack/react-router";
import { z } from "zod";

import { ImagesPage } from "#web/route-page/image/ui/pages/images-page";
import { imageListReadProjection } from "~/domains/image/ui/list-read";
import { entityListLoader } from "~/entity/entity-list-ssr";
import { listLoaderDeps } from "~/entity/entity-list/list-loader-deps";
import { search as imageSearch } from "~/entity/generated/entity-search.image.gen";
import { ensureEntityMetadata } from "~/entity/metadata";
import { lazySearchSchema } from "~/entity/model/entity-search-compiler";
import { pageTitle } from "~/lib/page-title";

const validateImagesRouteSearch = lazySearchSchema(() =>
  imageSearch.schema.extend({
    upload: z.boolean().optional().catch(undefined),
  }),
);

const loadImages = entityListLoader("image", imageListReadProjection);

export const Route = createFileRoute("/_authenticated/images/")({
  beforeLoad: ({ context }) =>
    ensureEntityMetadata(context.queryClient, "image").then(() => undefined),
  validateSearch: validateImagesRouteSearch,
  search: { middlewares: [stripSearchParams(imageSearch.defaults)] },
  loaderDeps: listLoaderDeps,
  loader: loadImages,
  head: () => ({ meta: [{ title: pageTitle("Images") }] }),
  component: ImagesPage,
});
