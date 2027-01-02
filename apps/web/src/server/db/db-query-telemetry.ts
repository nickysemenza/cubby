const MAX_DATABASE_STATEMENT_LENGTH = 1000;

type DatabaseStatementInput = string | { readonly text: string };

/**
 * Extract only the driver's statement template. Bind values live in later
 * arguments (or `values`) and are deliberately never inspected.
 */
export const databaseStatementForTrace = (
  head: DatabaseStatementInput,
): string => {
  const statement = typeof head === "string" ? head : head.text;
  return statement.slice(0, MAX_DATABASE_STATEMENT_LENGTH);
};
