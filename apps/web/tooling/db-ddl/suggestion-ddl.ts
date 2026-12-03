export const suggestionHistoryDdl = () => `
-- Point-match connection endpoints. Both UUID and shortcode values remain text.
CREATE INDEX IF NOT EXISTS "Suggestion_connection_source_ref_idx" ON "Suggestion"
 ((evidence #>> '{candidate,source,entityKind}'), (evidence #>> '{candidate,source,entityId}')) INCLUDE (id)
 WHERE subject->>'scope' LIKE 'connection.%';
CREATE INDEX IF NOT EXISTS "Suggestion_connection_target_ref_idx" ON "Suggestion"
 ((evidence #>> '{candidate,target,entityKind}'), (evidence #>> '{candidate,target,entityId}')) INCLUDE (id)
 WHERE subject->>'scope' LIKE 'connection.%';
`;
