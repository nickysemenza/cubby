import type { EntityImage } from "@cubby/schemas/entity";
import { PDF_CONTENT_TYPE } from "@cubby/schemas/image";
import { useMutation } from "@tanstack/react-query";
import prettyBytes from "pretty-bytes";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";

import { imageUpload } from "~/integrations/tanstack-query/generated/domains/imageUpload.gen";
import { putPresignedObject } from "~/lib/presigned-upload";
import { FileDropField } from "~/ui/forms/file-drop-field";
import { RemoveButton } from "~/ui/forms/remove-button";
import { DocumentIcon } from "~/ui/icons/document.gen";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { showErrorToast } from "~/ui/primitives/error-details";
import { Label } from "~/ui/primitives/label";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import type { PendingImage } from "./pending-image-upload";

/** A document row — the PendingImage shape plus the file size for display. */
export interface PendingDocument extends PendingImage {
  size?: number;
}

const EMPTY_DOCUMENTS: PendingDocument[] = [];

interface PendingDocumentUploadProps {
  entityKind: EntityImage;
  /**
   * R2 key folder for uploaded documents — the owning entity's shortcode
   * (e.g. "P-0123") so URLs read as .../documents/P-0123/manual.pdf. Omit in
   * create mode (no shortcode yet); uploads land in the plain documents/ root.
   */
  folder?: string;
  onDocumentsChange?: (documents: PendingDocument[]) => void;
  onPendingChange?: (pending: boolean) => void;
  existingDocuments?: PendingDocument[];
  onExistingDocumentsRemove?: (removedDocumentIds: string[]) => void;
  /**
   * Field label and the compact file-picker button's own text. Defaults to a
   * product's manuals, which is where this started — a charge's documents
   * are invoices and receipts, and calling them "Manuals" on a purchase page
   * is just wrong vocabulary.
   */
  label?: string;
  dropLabel?: string;
}

function DocumentRow({
  document,
  onRemove,
}: {
  document: PendingDocument;
  onRemove: () => void;
}) {
  return (
    <Row
      align="center"
      gap="sm"
      className="min-w-0 border border-[var(--border)] px-2 py-1"
    >
      <DocumentIcon className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate text-sm">
        {document.filename}
      </span>
      {document.size != null && document.size > 0 && (
        <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
          {prettyBytes(document.size)}
        </span>
      )}
      <RemoveButton
        aria-label="Remove document"
        className="size-6 shrink-0 text-muted-foreground"
        onClick={onRemove}
      />
    </Row>
  );
}

/**
 * PDF manual uploads. Documents ride the pending-image machinery (same table,
 * same association path) but get their own component — PendingImageUpload is
 * image-shaped (camera, paste, URL import, cover/reorder), none of which
 * applies here.
 */
export function PendingDocumentUpload({
  entityKind,
  folder,
  onDocumentsChange,
  onPendingChange,
  existingDocuments = EMPTY_DOCUMENTS,
  onExistingDocumentsRemove,
  label,
  dropLabel,
}: PendingDocumentUploadProps) {
  const [uploading, setUploading] = useState(false);
  const [failedFile, setFailedFile] = useState<File | null>(null);
  const pending = uploading || failedFile !== null;
  useLayoutEffect(() => {
    onPendingChange?.(pending);
  }, [onPendingChange, pending]);
  useEffect(() => () => onPendingChange?.(false), [onPendingChange]);
  const [pendingDocuments, setPendingDocuments] = useState<PendingDocument[]>(
    [],
  );
  const pendingDocumentsRef = useRef<PendingDocument[]>([]);
  const onDocumentsChangeRef = useRef(onDocumentsChange);
  onDocumentsChangeRef.current = onDocumentsChange;
  const activeUpload = useRef<AbortController | null>(null);
  useEffect(() => () => activeUpload.current?.abort(), []);
  const [removedExistingDocumentIds, setRemovedExistingDocumentIds] = useState<
    string[]
  >([]);
  const currentExistingDocuments = existingDocuments.filter(
    (document) => !removedExistingDocumentIds.includes(document.id),
  );

  const replacePendingDocuments = useCallback(
    (update: (current: PendingDocument[]) => PendingDocument[]) => {
      const next = update(pendingDocumentsRef.current);
      pendingDocumentsRef.current = next;
      setPendingDocuments(next);
      onDocumentsChangeRef.current?.(next);
    },
    [],
  );

  const uploadDocumentMutation = useMutation(
    imageUpload.uploadDocument.mutationOptions({
      // No toast here: `uploadFile`'s catch below already turns any failure in
      // this flow (including this mutation's) into one `showErrorToast`; a
      // populated `onError` would additionally trigger the global toast.
      onError: () => {},
    }),
  );

  const uploadFile = useCallback(
    async (file: File) => {
      if (file.type !== PDF_CONTENT_TYPE) {
        toast.error(`Unsupported file type: ${file.type}. PDF only.`);
        return;
      }

      if (activeUpload.current) return;
      const controller = new AbortController();
      activeUpload.current = controller;
      setUploading(true);
      try {
        const initResult = await uploadDocumentMutation.mutateAsync({
          filename: file.name,
          contentType: PDF_CONTENT_TYPE,
          size: file.size,
          entityKind,
          folder,
        });

        if (controller.signal.aborted) return;
        await putPresignedObject(initResult.uploadUrl, file, PDF_CONTENT_TYPE, {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;

        const newDocument: PendingDocument = {
          id: initResult.imageId,
          url: initResult.url,
          filename: file.name,
          key: initResult.key,
          size: file.size,
        };
        setFailedFile(null);
        replacePendingDocuments((current) => [...current, newDocument]);
        toast.success("Manual added.");
      } catch (error) {
        if (!controller.signal.aborted) {
          setFailedFile(file);
          showErrorToast(error, "Upload failed");
        }
      } finally {
        activeUpload.current = null;
        if (!controller.signal.aborted) setUploading(false);
      }
    },
    [entityKind, folder, uploadDocumentMutation, replacePendingDocuments],
  );

  const handleFilesAdded = useCallback(
    (files: File[]) => {
      const file = files[0];
      if (file) void uploadFile(file);
    },
    [uploadFile],
  );

  const removePendingDocument = useCallback(
    (documentId: string) => {
      replacePendingDocuments((current) =>
        current.filter((doc) => doc.id !== documentId),
      );
    },
    [replacePendingDocuments],
  );

  const removeExistingDocument = useCallback(
    (documentId: string) => {
      const updatedRemovedIds = [...removedExistingDocumentIds, documentId];
      setRemovedExistingDocumentIds(updatedRemovedIds);
      onExistingDocumentsRemove?.(updatedRemovedIds);
    },
    [removedExistingDocumentIds, onExistingDocumentsRemove],
  );

  return (
    <Stack gap="sm">
      <Label>{label ?? "Manuals (PDF)"}</Label>
      <FileDropField
        accept={PDF_CONTENT_TYPE}
        label={dropLabel ?? "Choose file"}
        mode="compact"
        onFilesAdded={handleFilesAdded}
        disabled={pending}
      />
      {uploading && <Description size="xs">Uploading…</Description>}
      {failedFile && !uploading ? (
        <Row align="center" gap="sm">
          <Description size="xs">
            Upload failed for {failedFile.name}
          </Description>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void uploadFile(failedFile)}
          >
            Retry
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setFailedFile(null)}
          >
            Remove
          </Button>
        </Row>
      ) : null}
      {(pendingDocuments.length > 0 || currentExistingDocuments.length > 0) && (
        <Stack gap="xs">
          {currentExistingDocuments.map((doc) => (
            <DocumentRow
              key={doc.id}
              document={doc}
              onRemove={() => removeExistingDocument(doc.id)}
            />
          ))}
          {pendingDocuments.map((doc) => (
            <DocumentRow
              key={doc.id}
              document={doc}
              onRemove={() => removePendingDocument(doc.id)}
            />
          ))}
        </Stack>
      )}
    </Stack>
  );
}
