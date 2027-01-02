import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useId, useState } from "react";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { useImageUpdateMutation } from "~/entity/hooks/use-update-mutation";
import { image as imageOperations } from "~/integrations/tanstack-query/generated/domains/image.gen";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { Overlay } from "~/ui/surfaces/overlay";

const SOURCE_OPTIONS: readonly PickerOption[] = [
  { value: "own", label: "Our photo" },
  { value: "catalog", label: "Catalog" },
  { value: "unknown", label: "Unknown" },
];

/**
 * Image has no kernel update contract, so its Edit action updates filename,
 * source, and provenance metadata through the image operation directly.
 */
export function ImageEditDialog({
  record,
  onClose,
}: {
  record: ImageWithEntity;
  onClose: () => void;
}) {
  const formId = useId();
  const filenameId = useId();
  const filenameErrorId = useId();
  const sourceId = useId();
  const sourceNameId = useId();
  const sourcePageId = useId();
  const sourceAssetId = useId();

  const [filename, setFilename] = useState(record.filename);
  const [filenameError, setFilenameError] = useState<string | null>(null);
  const [source, setSource] = useState(record.source ?? "unknown");
  const [sourceName, setSourceName] = useState(record.sourceName ?? "");
  const [sourcePageUrl, setSourcePageUrl] = useState(
    record.sourcePageUrl ?? "",
  );
  const [sourceAssetUrl, setSourceAssetUrl] = useState(
    record.sourceAssetUrl ?? "",
  );
  const update = useImageUpdateMutation({
    mutationFn: () => imageOperations.update.mutationOptions(),
  });
  const trimmedFilename = filename.trim();
  const save = async () => {
    if (!trimmedFilename) {
      setFilenameError("Enter a filename.");
      return;
    }
    setFilenameError(null);
    try {
      await update.mutateAsync({
        id: record.id,
        data: {
          filename: trimmedFilename,
          source,
          sourceName: sourceName.trim() || null,
          sourcePageUrl: sourcePageUrl.trim() || null,
          sourceAssetUrl: sourceAssetUrl.trim() || null,
        },
      });
      onClose();
    } catch {
      // SILENT: Overlay displays update.error directly.
    }
  };
  return (
    <Overlay
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Edit image"
      onCancel={onClose}
      error={update.error ? getErrorMessage(update.error) : null}
      primary={{
        label: "Save changes",
        form: formId,
        pending: update.isPending,
      }}
    >
      <form
        id={formId}
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <div className="space-y-2">
          <Label htmlFor={filenameId}>Filename</Label>
          <Input
            id={filenameId}
            value={filename}
            aria-invalid={filenameError ? true : undefined}
            aria-describedby={filenameError ? filenameErrorId : undefined}
            onChange={(event) => {
              setFilename(event.target.value);
              if (filenameError) setFilenameError(null);
            }}
          />
          {filenameError ? (
            <p
              id={filenameErrorId}
              role="alert"
              className="text-xs text-destructive"
            >
              {filenameError}
            </p>
          ) : null}
        </div>
        <div className="space-y-2">
          <Label htmlFor={sourceId}>Source</Label>
          <Picker
            mode="choose"
            className="w-full"
            inputId={sourceId}
            label="Source"
            options={SOURCE_OPTIONS}
            value={source}
            onValueChange={(value) =>
              setSource(
                value === "own" || value === "catalog" ? value : "unknown",
              )
            }
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor={sourceNameId}>Source name</Label>
          <Input
            id={sourceNameId}
            value={sourceName}
            onChange={(event) => setSourceName(event.target.value)}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor={sourcePageId}>Source page URL</Label>
          <Input
            id={sourcePageId}
            type="url"
            value={sourcePageUrl}
            onChange={(event) => setSourcePageUrl(event.target.value)}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor={sourceAssetId}>Source asset URL</Label>
          <Input
            id={sourceAssetId}
            type="url"
            value={sourceAssetUrl}
            onChange={(event) => setSourceAssetUrl(event.target.value)}
          />
        </div>
      </form>
    </Overlay>
  );
}

type ImageWithEntity = DetailRecordOf<"image">;
