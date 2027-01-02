import { useId } from "react";

import { FileDropField } from "~/ui/forms/file-drop-field";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { Row } from "~/ui/surfaces/row";

/**
 * The drag-and-drop / file-picker surface for {@link CookbookImport}: accepts
 * `.epub` / `.pdf` cookbooks (extracted with AI), `.cookbook` bundles, and a
 * power-user JSON export path. All file handling lives in the parent; this is
 * the relocated dropzone chrome.
 */
export function CookbookDropzone({
  onCookbookFiles,
  onJsonFile,
  onBundleFile,
}: {
  onCookbookFiles: (files: File[]) => void;
  onJsonFile: (file: File) => void;
  onBundleFile: (file: File) => void;
}) {
  const jsonInputId = useId();

  return (
    <div>
      <FileDropField
        accept=".epub,.pdf,.cookbook,application/epub+zip,application/pdf"
        label="Drop .epub, .pdf, or .cookbook files here"
        description="or choose files"
        multiple
        onFilesAdded={(files) => {
          for (const file of files.filter((file) =>
            /\.cookbook$/i.test(file.name),
          ))
            onBundleFile(file);
          const cookbooks = files.filter((file) =>
            /\.(epub|pdf)$/i.test(file.name),
          );
          if (cookbooks.length) onCookbookFiles(cookbooks);
        }}
      />
      <Row align="center" justify="center" wrap gap="sm">
        <Input
          id={jsonInputId}
          type="file"
          accept=".json,application/json"
          className="peer sr-only"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) onJsonFile(file);
            e.target.value = "";
          }}
        />
        <Label
          htmlFor={jsonInputId}
          className="cursor-pointer rounded-control text-xs text-muted-foreground underline peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2 hover:text-foreground"
        >
          or import JSON
        </Label>
      </Row>
    </div>
  );
}
