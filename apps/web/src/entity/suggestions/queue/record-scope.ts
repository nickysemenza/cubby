/** The review list, Needs you and quality impact share the same first page. */
export const RECORD_SUGGESTION_PAGE_SIZE = 100;

export function recordSuggestionPage(id: string, offset = 0) {
  return {
    recordIds: [id],
    offset,
    limit: RECORD_SUGGESTION_PAGE_SIZE,
    sort: [{ orderBy: "impact" as const, direction: "desc" as const }],
  };
}
