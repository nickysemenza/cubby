import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { DrizzleQueryError } from "drizzle-orm";

import { findErrorCause } from "~/lib/error-diagnostics";
import { databaseFailureClass } from "~/server/errors/db-errors";
import { reportServerError } from "~/server/errors/report-error";

const isQueryError = (value: unknown): value is DrizzleQueryError =>
  value instanceof DrizzleQueryError;

/**
 * A failed group is returned, not thrown, so it is reported here. A database
 * failure's message holds its SQL and parameters, which stay in the report.
 */
export function photoReviewFailure<TError>(
  error: TError,
  operation: "photoImport.candidates" | "photoImport.approveGroups",
): string {
  reportServerError(error, { operation });
  return findErrorCause(error, isQueryError) || databaseFailureClass(error)
    ? operation === "photoImport.approveGroups"
      ? "Cubby couldn't save this group. Check its status before retrying."
      : "Cubby couldn't compare this group with existing Products."
    : getErrorMessage(error);
}
