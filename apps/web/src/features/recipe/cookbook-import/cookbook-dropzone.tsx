import { useId } from "react";

import { FileDropField } from "~/ui/file-upload/file-drop-field";
import { Row } from "~/ui/layout/row";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";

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
        <Label
          htmlFor={jsonInputId}
          className="cursor-pointer text-xs text-muted-foreground underline hover:text-foreground"
        >
          or import JSON
        </Label>
        <Input
          id={jsonInputId}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) onJsonFile(file);
            e.target.value = "";
          }}
        />
      </Row>
    </div>
  );
}
