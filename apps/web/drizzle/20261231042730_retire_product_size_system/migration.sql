LOCK TABLE "Product" IN ACCESS EXCLUSIVE MODE;

DO $$
DECLARE
  collision_count integer;
BEGIN
  WITH canonical AS (
    SELECT
      id,
      name,
      "brandId",
      attributes,
      "deletedAt",
      size,
      "sizeSystem",
      CASE
        WHEN "sizeSystem" IS NULL OR btrim("sizeSystem") = '' THEN size
        WHEN lower(btrim("sizeSystem")) IN ('alpha', 'letter', 'numeric', 'waist') THEN nullif(btrim(coalesce(size, '')), '')
        ELSE (
          SELECT
            CASE
              WHEN nullif(btrim(coalesce(size, '')), '') IS NULL THEN sys
              WHEN regexp_replace(lower(btrim(size)), '\s+', ' ', 'g') ~ (
                '^' || CASE lower(sys)
                  WHEN 'us' THEN '(?:us|usa)'
                  WHEN 'eu' THEN '(?:eu|eur)'
                  WHEN 'it' THEN '(?:it|ita)'
                  WHEN 'fr' THEN '(?:fr|fra)'
                  WHEN 'au' THEN '(?:au|aus)'
                  WHEN 'jp' THEN '(?:jp|jpn)'
                  ELSE regexp_replace(lower(sys), '([.^$*+?()[\]{}|\\])', '\\\1', 'g')
                END || '(?:\s|$|[:#-])'
              ) THEN btrim(size)
              WHEN regexp_replace(lower(btrim(size)), '\s+', ' ', 'g') ~ (
                '\s+' || CASE lower(sys)
                  WHEN 'us' THEN '(?:us|usa)'
                  WHEN 'eu' THEN '(?:eu|eur)'
                  WHEN 'it' THEN '(?:it|ita)'
                  WHEN 'fr' THEN '(?:fr|fra)'
                  WHEN 'au' THEN '(?:au|aus)'
                  WHEN 'jp' THEN '(?:jp|jpn)'
                  ELSE regexp_replace(lower(sys), '([.^$*+?()[\]{}|\\])', '\\\1', 'g')
                END || '$'
              ) THEN btrim(size)
              ELSE sys || ' ' || btrim(size)
            END
          FROM (
            SELECT CASE lower(regexp_replace(btrim("sizeSystem"), '\s+', ' ', 'g'))
              WHEN 'us' THEN 'US'
              WHEN 'usa' THEN 'US'
              WHEN 'us w' THEN 'US W'
              WHEN 'us women' THEN 'US W'
              WHEN 'us womens' THEN 'US W'
              WHEN 'us m' THEN 'US M'
              WHEN 'us men' THEN 'US M'
              WHEN 'us mens' THEN 'US M'
              WHEN 'eu' THEN 'EU'
              WHEN 'eur' THEN 'EU'
              WHEN 'it' THEN 'IT'
              WHEN 'ita' THEN 'IT'
              WHEN 'uk' THEN 'UK'
              WHEN 'fr' THEN 'FR'
              WHEN 'fra' THEN 'FR'
              WHEN 'au' THEN 'AU'
              WHEN 'aus' THEN 'AU'
              WHEN 'de' THEN 'DE'
              WHEN 'jp' THEN 'JP'
              WHEN 'jpn' THEN 'JP'
              WHEN 'cm' THEN 'CM'
              ELSE regexp_replace(btrim("sizeSystem"), '\s+', ' ', 'g')
            END AS sys
          ) norm
        )
      END AS next_size
    FROM "Product"
  ),
  collisions AS (
    SELECT 1
    FROM canonical
    WHERE "deletedAt" IS NULL AND "brandId" IS NOT NULL
    GROUP BY name, "brandId", md5(coalesce(next_size, '') || attributes::text)
    HAVING count(*) > 1
  )
  SELECT count(*) INTO collision_count FROM collisions;

  IF collision_count > 0 THEN
    RAISE EXCEPTION 'Refusing to retire Product.sizeSystem: % live Product_name_brandId_key collision(s) after folding', collision_count;
  END IF;
END $$;

WITH folded AS (
  SELECT
    id,
    CASE
      WHEN lower(btrim("sizeSystem")) IN ('alpha', 'letter', 'numeric', 'waist') THEN nullif(btrim(coalesce(size, '')), '')
      ELSE (
        SELECT
          CASE
            WHEN nullif(btrim(coalesce(size, '')), '') IS NULL THEN sys
            WHEN regexp_replace(lower(btrim(size)), '\s+', ' ', 'g') ~ (
              '^' || CASE lower(sys)
                WHEN 'us' THEN '(?:us|usa)'
                WHEN 'eu' THEN '(?:eu|eur)'
                WHEN 'it' THEN '(?:it|ita)'
                WHEN 'fr' THEN '(?:fr|fra)'
                WHEN 'au' THEN '(?:au|aus)'
                WHEN 'jp' THEN '(?:jp|jpn)'
                ELSE regexp_replace(lower(sys), '([.^$*+?()[\]{}|\\])', '\\\1', 'g')
              END || '(?:\s|$|[:#-])'
            ) THEN btrim(size)
            WHEN regexp_replace(lower(btrim(size)), '\s+', ' ', 'g') ~ (
              '\s+' || CASE lower(sys)
                WHEN 'us' THEN '(?:us|usa)'
                WHEN 'eu' THEN '(?:eu|eur)'
                WHEN 'it' THEN '(?:it|ita)'
                WHEN 'fr' THEN '(?:fr|fra)'
                WHEN 'au' THEN '(?:au|aus)'
                WHEN 'jp' THEN '(?:jp|jpn)'
                ELSE regexp_replace(lower(sys), '([.^$*+?()[\]{}|\\])', '\\\1', 'g')
              END || '$'
            ) THEN btrim(size)
            ELSE sys || ' ' || btrim(size)
          END
        FROM (
          SELECT CASE lower(regexp_replace(btrim("sizeSystem"), '\s+', ' ', 'g'))
            WHEN 'us' THEN 'US'
            WHEN 'usa' THEN 'US'
            WHEN 'us w' THEN 'US W'
            WHEN 'us women' THEN 'US W'
            WHEN 'us womens' THEN 'US W'
            WHEN 'us m' THEN 'US M'
            WHEN 'us men' THEN 'US M'
            WHEN 'us mens' THEN 'US M'
            WHEN 'eu' THEN 'EU'
            WHEN 'eur' THEN 'EU'
            WHEN 'it' THEN 'IT'
            WHEN 'ita' THEN 'IT'
            WHEN 'uk' THEN 'UK'
            WHEN 'fr' THEN 'FR'
            WHEN 'fra' THEN 'FR'
            WHEN 'au' THEN 'AU'
            WHEN 'aus' THEN 'AU'
            WHEN 'de' THEN 'DE'
            WHEN 'jp' THEN 'JP'
            WHEN 'jpn' THEN 'JP'
            WHEN 'cm' THEN 'CM'
            ELSE regexp_replace(btrim("sizeSystem"), '\s+', ' ', 'g')
          END AS sys
        ) norm
      )
    END AS next_size
  FROM "Product"
  WHERE "sizeSystem" IS NOT NULL AND btrim("sizeSystem") <> ''
)
UPDATE "Product" p
SET size = folded.next_size
FROM folded
WHERE p.id = folded.id
  AND p.size IS DISTINCT FROM folded.next_size;

-- cubby:contract Folded Product.sizeSystem into Product.size; non-graceful deployment drops the retired column alongside the Worker that removes all readers and writers.
ALTER TABLE "Product" DROP COLUMN "sizeSystem";
