import { countLabel } from "@cubby/schemas/values/pluralize";
import { cn } from "cn";
import { useCallback, useState } from "react";
import { type FileRejection, useDropzone } from "react-dropzone";

import { roundTo } from "~/lib/round-to";
import { FileImportIcon } from "~/ui/icons/file-import.gen";
import { UploadIcon } from "~/ui/icons/upload.gen";
import { Button } from "~/ui/primitives/button";
import { Stack } from "~/ui/surfaces/stack";

interface FileDropFieldProps {
  accept: string;
  disabled?: boolean;
  label: string;
  description?: string;
  maxFiles?: number;
  maxSize?: number;
  mode?: "compact" | "dropzone";
  multiple?: boolean;
  onFilesAdded: (files: File[]) => void;
}

const BINARY_MIME = "application/octet-stream";

function acceptedTypes(entries: readonly string[]) {
  if (!entries.length || entries.includes("*")) return undefined;

  const types: Record<string, string[]> = {};
  const extensions: string[] = [];
  for (const entry of entries) {
    if (!entry) continue;
    if (entry.startsWith(".")) extensions.push(entry);
    else types[entry] = [];
  }
  if (extensions.length > 0) types[BINARY_MIME] = extensions;
  return types;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 ** 2) return `${roundTo(bytes / 1024, 2)} KB`;
  return `${roundTo(bytes / 1024 ** 2, 2)} MB`;
}

function rejectionMessages(
  rejections: FileRejection[],
  options: { maxFiles?: number; maxSize?: number; multiple: boolean },
): string[] {
  return [
    ...new Set(
      rejections.flatMap(({ file, errors }) =>
        errors.map((error) => {
          switch (error.code) {
            case "file-invalid-type":
              return `File "${file.name}" is not an accepted file type.`;
            case "file-too-large": {
              const limit =
                options.maxSize === undefined
                  ? "the size limit"
                  : `the maximum size of ${formatBytes(options.maxSize)}`;
              return options.multiple
                ? `Some files exceed ${limit}.`
                : `File exceeds ${limit}.`;
            }
            case "too-many-files":
              return `You can upload up to ${countLabel(options.maxFiles ?? 1, "file")} at a time.`;
            default:
              return error.message;
          }
        }),
      ),
    ),
  ];
}

export function FileDropField({
  accept,
  disabled = false,
  label,
  description,
  maxFiles,
  maxSize,
  mode = "dropzone",
  multiple = false,
  onFilesAdded,
}: FileDropFieldProps) {
  const [errors, setErrors] = useState<string[]>([]);
  const onDrop = useCallback(
    (files: File[], rejections: FileRejection[]) => {
      setErrors(rejectionMessages(rejections, { maxFiles, maxSize, multiple }));
      if (files.length > 0) onFilesAdded(files);
    },
    [maxFiles, maxSize, multiple, onFilesAdded],
  );
  const entries = accept
    .toLowerCase()
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const types = acceptedTypes(entries);
  const { getInputProps, getRootProps, isDragActive, isDragReject, open } =
    useDropzone({
      maxFiles,
      maxSize,
      multiple,
      accept: types,
      // Dropzone requires a MIME key to carry extensions, but the synthetic
      // key also matches generic binaries. Require the extension on drop.
      validator: (file) => {
        if (
          file.type.toLowerCase() !== BINARY_MIME ||
          !file.name ||
          !types?.[BINARY_MIME]?.length ||
          entries.includes(BINARY_MIME) ||
          entries.includes("application/*") ||
          types[BINARY_MIME].some((extension) =>
            file.name.toLowerCase().endsWith(extension),
          )
        )
          return null;

        return {
          code: "file-invalid-type",
          message: "File type is not accepted.",
        };
      },
      disabled,
      noClick: mode === "compact",
      noKeyboard: mode === "compact",
      onDrop,
    });

  const errorList = errors.map((error) => (
    <p key={error} role="alert" className="text-xs text-destructive">
      {error}
    </p>
  ));

  const input = (
    <input
      {...getInputProps({
        "aria-label": label,
        accept: types ? accept : undefined,
        className: "sr-only",
        disabled,
      })}
    />
  );

  if (mode === "compact") {
    // The row is a drop target too; the button stays the click/keyboard path.
    return (
      <Stack gap="xs">
        <div
          {...getRootProps({
            className: cn(
              "flex items-center gap-2 rounded-well",
              isDragActive && "ring-2 ring-ring",
              isDragReject && "bg-destructive-surface ring-destructive",
            ),
          })}
        >
          {input}
          <Button
            type="button"
            variant="outline"
            onClick={open}
            disabled={disabled}
          >
            <FileImportIcon aria-hidden />
            {label}
          </Button>
          {description && (
            <span className="text-xs text-muted-foreground">{description}</span>
          )}
        </div>
        {errorList}
      </Stack>
    );
  }

  return (
    <Stack gap="xs">
      {input}
      <button
        type="button"
        {...getRootProps({
          // react-dropzone stamps `role="presentation"` on its root unless a
          // role is given; keep the native button's own role.
          role: "button",
          "aria-label": label,
        })}
        disabled={disabled}
        className={cn(
          "flex w-full flex-col items-center gap-2 rounded-well border border-dashed border-input-border bg-fill-1 p-6 text-center text-muted-foreground transition-colors outline-none hover:border-input-border-hover hover:bg-fill-2 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
          isDragActive && "border-ring bg-link-surface text-foreground",
          isDragReject &&
            "border-destructive bg-destructive-surface text-destructive",
        )}
      >
        <UploadIcon aria-hidden className="size-5" />
        <span className="text-sm font-medium text-foreground">{label}</span>
        {description && <span className="text-xs">{description}</span>}
      </button>
      {errorList}
    </Stack>
  );
}
