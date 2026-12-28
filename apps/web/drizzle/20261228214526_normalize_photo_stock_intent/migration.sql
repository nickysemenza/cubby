UPDATE "Run"
SET input = jsonb_set(input, '{defaults,stockIntent}', '"evidence"'::jsonb, false)
WHERE jsonb_typeof(input) = 'object'
  AND input->>'kind' = 'photo_inventory'
  AND jsonb_typeof(input->'defaults') = 'object'
  AND input->'defaults'->>'stockIntent' IN ('counted', 'historical');

UPDATE "PhotoGroupProposal"
SET review = jsonb_set(review, '{stockIntent}', '"evidence"'::jsonb, false)
WHERE jsonb_typeof(review) = 'object'
  AND review->>'stockIntent' IN ('counted', 'historical');
