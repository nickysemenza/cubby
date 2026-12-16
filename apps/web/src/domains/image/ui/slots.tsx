import { type FunctionComponent, useState } from "react";

import { AttachExistingImageDialog } from "~/domains/image/ui/attach-existing-image-dialog";
import { ImageDetailMedia } from "~/domains/image/ui/image-detail";
import type { CollectionActionProps } from "~/entity/entity-detail/collection-actions";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";
import { Button } from "~/ui/primitives/button";
import { Stack } from "~/ui/surfaces/stack";

import { ImageProcessingPanel } from "./image-processing-panel";
import { ImageSuggestionSnapshotSection } from "./image-suggestion-snapshot";

/**
 * The image itself and every record it is attached to. The media lives here rather than in the
 * hero because an image owns no gallery of its own — the record IS the picture. The attachments
 * are the server's report.
 */
export const ImageAssociations: DetailSlotComponent<"image"> = ({
  record: image,
}) => (
  <Stack gap="md">
    <ImageDetailMedia image={image} />
    <ImageProcessingPanel image={image} />
    <ImageSuggestionSnapshotSection snapshot={image.suggestionSnapshot} />
    <EntityReportSlot slot="image.associations" id={image.id} record={image} />
  </Stack>
);

/** Attach action of the associations report. */
export const AttachImageAction: FunctionComponent<
  CollectionActionProps<"image">
> = ({ record: image }) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        Attach to record
      </Button>
      {open && (
        <AttachExistingImageDialog
          image={image}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
};
