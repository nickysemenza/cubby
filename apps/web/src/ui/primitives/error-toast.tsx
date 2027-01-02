import { toast } from "sonner";

import { getAppErrorDetails, type UnparsedError } from "~/lib/error-utils";

import { openErrorDetailsDialog } from "./error-details-store";

/** Whether `error` carries anything beyond its message worth surfacing. */
export function hasErrorDetails(error: UnparsedError): boolean {
  const detail = getAppErrorDetails(error);
  return !!(detail.diagnostics || detail.requestId);
}

/**
 * Keys a toast to what the user sees plus the server's error code (NOT
 * requestId — each retry gets a fresh request id, and re-keying on it would
 * defeat the dedupe this id exists for) so repeated failures of the same kind
 * update one toast in place instead of stacking duplicates.
 */
function errorToastId(error: UnparsedError, message?: string): string {
  const detail = getAppErrorDetails(error);
  return `error-toast:${detail.code ?? ""}:${message ?? detail.message}`;
}

export function showErrorToast(error: UnparsedError, message?: string) {
  const detail = getAppErrorDetails(error);
  const title = message ?? detail.message;
  const id = errorToastId(error, message);
  const content = (
    <span className="block max-h-32 overflow-y-auto break-words whitespace-pre-wrap">
      {title}
    </span>
  );
  if (!hasErrorDetails(error)) {
    toast.error(content, { id, duration: 8000 });
    return;
  }
  toast.error(content, {
    id,
    duration: 10000,
    action: {
      label: "Details",
      onClick: () => {
        toast.dismiss(id);
        openErrorDetailsDialog(error);
      },
    },
  });
}
