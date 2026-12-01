-- Use the package suffix for identity while retaining original labels and captures.
CREATE OR REPLACE FUNCTION shipment_tracking_key(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT regexp_replace(upper(regexp_replace(value, '[[:space:]]', '', 'g')),
    '^420[0-9]{5}(?:[0-9]{4})?(9[1-5](?:[0-9]{18,20}|[0-9]{24}))$', '\1');
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION shipment_tracking_refs(p_id uuid) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'trackingNumber', shipment_tracking_key(r.number),
    'carrier', shipment_carrier_key(r.carrier))), '[]'::jsonb)
  FROM "Shipment" s LEFT JOIN "Vendor" v ON v.id = s."carrierId"
  CROSS JOIN LATERAL (
    SELECT s."trackingNumber" AS number, v.shortcode AS carrier
    UNION ALL
    SELECT ref->>'trackingNumber', ref->>'carrierId'
    FROM jsonb_array_elements(s."extraTrackingNumbers") ref
  ) r WHERE s.id = p_id AND nullif(regexp_replace(r.number, '[[:space:]]', '', 'g'), '') IS NOT NULL
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION shipment_identity_candidates(p_refs jsonb, p_first date, p_last date)
RETURNS TABLE(id uuid, shortcode text, purchase_id uuid, first_day date, last_day date, carrier_conflict boolean)
LANGUAGE sql STABLE AS $$
  SELECT s.id, s.shortcode, s."purchaseId", w.first_day, w.last_day,
    bool_or(a->>'carrier' IS NOT NULL AND b->>'carrier' IS NOT NULL AND a->>'carrier' <> b->>'carrier')
      AND NOT coalesce(bool_or(a->>'carrier' = b->>'carrier'), false)
  FROM "Shipment" s
  CROSS JOIN LATERAL shipment_identity_window(s.id) w
  CROSS JOIN LATERAL jsonb_array_elements(shipment_tracking_refs(s.id)) a
  CROSS JOIN jsonb_array_elements(p_refs) b
  WHERE s."deletedAt" IS NULL AND a->>'trackingNumber' = shipment_tracking_key(b->>'trackingNumber')
    AND (p_first IS NULL OR w.first_day IS NULL OR
      (p_first <= w.last_day + 60 AND w.first_day <= p_last + 60))
  GROUP BY s.id, s.shortcode, s."purchaseId", w.first_day, w.last_day
$$;
