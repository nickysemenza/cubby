/** Exact text-array keys for generic entity resolution. */
export const nameMatchDdl = (): string => `
CREATE OR REPLACE FUNCTION name_match_keys(names text[]) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
  SELECT coalesce(array_agg(lower(value)), ARRAY[]::text[]) FROM unnest(names) AS n(value)
$$;
`;
