import { SEMANTIC_MIN_QUERY_LENGTH } from "./constants";

const MAX_STRONG_LEXICAL_RESULTS = 2;

interface ComboboxSemanticFallbackInput {
  lexicalCount: number;
  query: string;
  hasStructuredFilters: boolean;
}

/**
 * Combobox semantic search is intentionally conservative: use it only when the
 * user's text is meaningful, structured identity/category filters are absent,
 * and lexical search did not already produce a healthy result set.
 */
export function shouldUseSemanticComboboxFallback({
  lexicalCount,
  query,
  hasStructuredFilters,
}: ComboboxSemanticFallbackInput): boolean {
  return (
    lexicalCount <= MAX_STRONG_LEXICAL_RESULTS &&
    query.trim().length >= SEMANTIC_MIN_QUERY_LENGTH &&
    !hasStructuredFilters
  );
}
