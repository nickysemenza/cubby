import { type FunctionComponent, useState } from "react";

import type { CollectionActionProps } from "~/entity/entity-detail/collection-actions";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { EntityReportSlot } from "~/entity/entity-detail/report-slot";
import { RecordWorkerFacts } from "~/entity/machinery/record-machinery";
import { AttachExistingImageDialog } from "~/features/image/attach-existing-image-dialog";
import { ImageDetailMedia } from "~/features/image/image-detail";
import { Stack } from "~/ui/layout/stack";
import { Button } from "~/ui/primitives/button";

import { ImageProcessingPanel } from "./image-processing-panel";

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
    <RecordWorkerFacts entity="image" id={image.id} />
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
