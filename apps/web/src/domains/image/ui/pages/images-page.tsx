import { getRouteApi, useNavigate } from "@tanstack/react-router";

import { imageListOverride } from "~/domains/image/ui/list-columns";
import { imageListReadProjection } from "~/domains/image/ui/list-read";
import { UploadImageDialog } from "~/domains/image/ui/upload-image-dialog";
import { listPage } from "~/entity/routing/list-page";

const route = getRouteApi("/_authenticated/images/");

function ImagesUploadAction() {
  const search = route.useSearch();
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
export const ImagesPage = listPage({
  entity: "image",
  override: imageListOverride,
  readProjection: imageListReadProjection,
  actions: () => <ImagesUploadAction />,
});
