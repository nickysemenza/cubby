import {
  createFileRoute,
  stripSearchParams,
  useNavigate,
} from "@tanstack/react-router";
import { z } from "zod";

import { entityListLoader } from "~/entity/entity-list-ssr";
import { entitySearch } from "~/entity/generated/entity-search.gen";
import { ensureEntityMetadata } from "~/entity/metadata";
import { listPage } from "~/entity/routing/list-page";
import { imageListOverride } from "~/features/image/list-columns";
import { imageListReadProjection } from "~/features/image/list-read";
import { UploadImageDialog } from "~/features/image/upload-image-dialog";
import { pageTitle } from "~/lib/page-title";

const imagesRouteSearchSchema = entitySearch.image.schema.extend({
  upload: z.boolean().optional(),
});

function ImagesUploadAction() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  return (
    <UploadImageDialog
      defaultOpen={search.upload === true}
      onOpenChange={(open) => {
        if (!open && search.upload) {
          void navigate({
            to: "/images",
            search: (prev) => ({ ...prev, upload: undefined }),
            replace: true,
          });
        }
      }}
    />
  );
}

// Hand-written (`route.list: null`) only for the upload dialog, this route's
// create trigger; the generic list reads the kernel image list.
const ImagesPage = listPage({
  entity: "image",
  override: imageListOverride,
  readProjection: imageListReadProjection,
  actions: () => <ImagesUploadAction />,
});

export const Route = createFileRoute("/_authenticated/images/")({
  beforeLoad: ({ context }) =>
    ensureEntityMetadata(context.queryClient, "image").then(() => undefined),
  validateSearch: imagesRouteSearchSchema,
  search: { middlewares: [stripSearchParams(entitySearch.image.defaults)] },
  loaderDeps: ({ search }) => search,
  loader: entityListLoader("image", imageListReadProjection),
  head: () => ({ meta: [{ title: pageTitle("Images") }] }),
  component: ImagesPage,
});
