ALTER TABLE "VendorAccount" ADD COLUMN "standingMailPurchaser" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
LOCK TABLE "SourceTransactionRecord", "SourceOccurrence", "FinancialTransaction",
  "FinancialTransactionAllocation", "Purchase", "RecordKey", "Entity",
  "LedgerParty", "Email", "OrderMail", "SourceOrderObservation", "KeyRev", "user"
  IN SHARE MODE;
--> statement-breakpoint
DROP INDEX IF EXISTS "Vendor_alias_keys_live_idx";
--> statement-breakpoint
CREATE TEMP TABLE standing_keys (
  kind text NOT NULL, scope text NOT NULL, key text NOT NULL,
  PRIMARY KEY (kind, scope, key)
) ON COMMIT DROP;
--> statement-breakpoint
CREATE TEMP TABLE account_heads ON COMMIT DROP AS
SELECT o.id::text AS scope, r.id AS head, r.source,
  coalesce(nullif(r."providerAccountId", ''), CASE WHEN r.source = 'monarch' THEN claim.id END) AS provider,
  r."accountDescriptor" AS descriptor, r."statementDate" AS day,
  lower(btrim(regexp_replace(normalize(r."accountDescriptor", NFKC), '[[:space:]]+', ' ', 'g'))) AS normalized,
  coalesce(t."accountId", o."accountId") AS account,
  t.id AS booked, t."accountId" AS accepted_account
FROM "SourceOccurrence" o
JOIN "SourceTransactionRecord" r ON r.id = o."currentObservationId" AND r."deletedAt" IS NULL
LEFT JOIN LATERAL (
  SELECT min(value) AS id
  FROM (VALUES (r."providerData"->>'account_id'), (r."providerData"#>>'{account,id}'),
               (r."providerData"#>>'{transaction,account_id}')) AS account(value)
  WHERE value <> ''
  HAVING count(DISTINCT value) = 1
) claim ON true
LEFT JOIN "RecordKey" k ON k."scopeKind" = 'bankEvent' AND k."scopeKey" = o.id::text
  AND k.entity = 'financialTransaction' AND k."mergedAt" IS NULL AND k."rejectedAt" IS NULL
LEFT JOIN "FinancialTransaction" t ON t.id = coalesce(o."acceptedTransactionId", k."entityId")
  AND t."deletedAt" IS NULL
WHERE o."deletedAt" IS NULL AND o."withdrawnAt" IS NULL
  AND o."supersededByOccurrenceId" IS NULL;
--> statement-breakpoint
CREATE TEMP TABLE account_answers ON COMMIT DROP AS
SELECT answers.*, target.id AS account_id
FROM (
  SELECT DISTINCT ON (h.scope, d.subject) h.scope, d.id, d.subject, d.field, d.kind, d.value, d."actorKind", d.at
  FROM account_heads h JOIN "Decision" d ON d.subject IN (
    'bank:' || h.scope, 'sourceOccurrence:' || h.scope, 'financialTransaction:' || h.booked::text
  ) AND d.channel = 'assignment' AND d.slot = 'accountId'
  ORDER BY h.scope, d.subject, d.at DESC, d.id DESC
) answers
LEFT JOIN "Entity" entity ON entity.kind = 'financialAccount'
  AND (entity.id::text = answers.value #>> '{}' OR entity.shortcode = answers.value #>> '{}')
LEFT JOIN "FinancialAccount" target ON target.id = coalesce(entity."mergedIntoId", entity.id)
  AND target."deletedAt" IS NULL;
--> statement-breakpoint
CREATE TEMP TABLE account_promotions ON COMMIT DROP AS
WITH observations AS (
  SELECT h.source, h.provider, CASE WHEN h.provider IS NULL THEN h.normalized END AS named,
    h.descriptor, h.accepted_account, a.account_id AS answered, h.account,
    a.id IS NOT NULL AND a.kind <> 'release' AND (a.kind <> 'set' OR a.account_id IS NULL) AS refused
  FROM account_heads h LEFT JOIN account_answers a USING (scope)
), candidates AS (
  SELECT source, provider, named, min(descriptor) AS descriptor,
    min(coalesce(accepted_account, answered)::text)::uuid AS target,
    count(*) FILTER (WHERE accepted_account IS NOT NULL) AS accepted,
    count(*) FILTER (WHERE answered IS NOT NULL) AS answers
  FROM observations WHERE provider IS NOT NULL OR named <> ''
  GROUP BY source, provider, named
  HAVING count(DISTINCT coalesce(accepted_account, answered)) = 1
    AND NOT bool_or(refused OR (accepted_account IS NOT NULL AND answered IS NOT NULL AND accepted_account <> answered))
    AND count(DISTINCT account) FILTER (WHERE provider IS NULL) <= 1
)
SELECT c.* FROM candidates c
JOIN "FinancialAccount" target ON target.id = c.target AND target."deletedAt" IS NULL
WHERE (c.provider IS NOT NULL OR c.answers > 0)
  AND NOT EXISTS (
    SELECT 1 FROM "FinancialAccount" fa CROSS JOIN LATERAL jsonb_array_elements(fa."sourceAliases") alias
    WHERE fa."deletedAt" IS NULL AND alias->>'source' = c.source
      AND CASE WHEN c.provider IS NOT NULL THEN alias->>'externalAccountId' = c.provider AND fa.id <> c.target
        ELSE lower(btrim(regexp_replace(normalize(alias->>'alias', NFKC), '[[:space:]]+', ' ', 'g'))) = c.named
          AND (alias->>'externalAccountId' IS NOT NULL OR fa.id <> c.target) END
  )
  AND (c.provider IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM account_heads h WHERE h.source = c.source AND h.normalized = c.named
      AND h.account IS NOT NULL AND h.account <> c.target
  ))
  AND (c.provider IS NOT NULL OR (SELECT count(DISTINCT provider) FROM account_heads h
      WHERE h.source = c.source AND h.normalized = c.named) <= 1)
  AND (c.provider IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM account_heads h JOIN "FinancialAccount" fa ON fa.id <> c.target AND fa."deletedAt" IS NULL
    CROSS JOIN LATERAL jsonb_array_elements(fa."cardNumbers") card
    WHERE h.source = c.source AND h.normalized = c.named
      AND card->>'last4' = substring(h.normalized from '(?<![0-9])([0-9]{4})(?!.*[0-9])')
      AND (card->>'validFrom' IS NULL OR card->>'validFrom' <= h.day::text)
      AND (card->>'validTo' IS NULL OR card->>'validTo' >= h.day::text)
  ));
--> statement-breakpoint
UPDATE "FinancialAccount" a SET "sourceAliases" = a."sourceAliases" || additions.aliases
FROM (
  SELECT p.target, jsonb_agg(jsonb_build_object('source', p.source,
    'alias', CASE WHEN p.descriptor = '' THEN p.provider ELSE p.descriptor END,
    'externalAccountId', p.provider) ORDER BY p.source, p.provider, p.named) AS aliases
  FROM account_promotions p JOIN "FinancialAccount" current ON current.id = p.target
  WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(current."sourceAliases") alias
    WHERE alias->>'source' = p.source AND CASE WHEN p.provider IS NOT NULL
      THEN alias->>'externalAccountId' = p.provider
      ELSE alias->>'externalAccountId' IS NULL AND
        lower(btrim(regexp_replace(normalize(alias->>'alias', NFKC), '[[:space:]]+', ' ', 'g'))) = p.named END)
  GROUP BY p.target
) additions WHERE a.id = additions.target;
--> statement-breakpoint
-- The original Decisions keep their authors and evidence. Release only an
-- answer whose key and accepted result corroborate its standing successor.
INSERT INTO "Decision" (channel, subject, slot, field, kind, value, "actorKind", "actorId")
SELECT 'assignment', a.subject, 'accountId', a.field, 'release',
  jsonb_build_object('supersedes', a.id, 'account', p.target, 'source', p.source, 'providerAccountId', p.provider),
  'system', 'standing-identity'
FROM account_answers a JOIN account_heads h USING (scope)
JOIN account_promotions p ON p.source = h.source AND p.provider IS NOT DISTINCT FROM h.provider
  AND (p.provider IS NOT NULL OR p.named = h.normalized)
WHERE a.subject = 'bank:' || h.scope AND a.kind = 'set' AND a."actorKind" = 'member'
  AND a.account_id = p.target
  AND NOT EXISTS (SELECT 1 FROM account_answers exact
    WHERE exact.scope = h.scope AND exact.subject <> a.subject AND exact.kind <> 'release');
--> statement-breakpoint
-- Backfill only the alias key and account/party rows this input identifies.
INSERT INTO standing_keys
SELECT DISTINCT 'bankEvent', h.scope, key FROM account_heads h
CROSS JOIN LATERAL (
  VALUES (
    CASE WHEN h.provider IS NULL AND h.normalized <> '' THEN 'index:financialAccount.statementAlias:["descriptor",'
      || to_json(h.source)::text || ',' || to_json(h.normalized)::text || ']' END
  ), (
    CASE WHEN h.provider IS NOT NULL THEN 'index:financialAccount.statementAlias:["external",'
      || to_json(h.source)::text || ',' || to_json(h.provider)::text || ']' END
  ), ('index:financialAccount.statementCore:' || h.account::text), ('decision:bank:' || h.scope)
) value(key)
WHERE key IS NOT NULL ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO standing_keys
SELECT DISTINCT 'bankEvent', h.scope, 'row:LedgerParty:' || a."ledgerPartyId"::text
FROM account_heads h JOIN "FinancialAccount" a ON a.id = h.account
WHERE a."ledgerPartyId" IS NOT NULL ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO standing_keys
SELECT DISTINCT 'transferPair', s."scopeKey", 'row:LedgerParty:' || a."ledgerPartyId"::text
FROM "ScopeState" s
JOIN "FinancialTransaction" leg ON leg.id::text = s."scopeKey" AND leg."deletedAt" IS NULL
JOIN "FinancialTransaction" t ON (t.id = leg.id OR t."ledgerTransferId" = leg."ledgerTransferId")
  AND t."deletedAt" IS NULL
JOIN "FinancialAccount" a ON a.id = t."accountId" AND a."deletedAt" IS NULL
WHERE s."scopeKind" = 'transferPair' AND a."ledgerPartyId" IS NOT NULL
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Frozen prefix patterns from the statement descriptor parser. Only
-- phrases the retained evidence identifies unambiguously are promoted.
CREATE TEMP TABLE merchant_heads ON COMMIT DROP AS
WITH processors(value, pattern) AS (VALUES
  ('square', '^[ \t]*(SQ|SQUARE)[ \t]*\*'),
  ('toast', '^[ \t]*TST[ \t]*\*'),
  ('paypal', '^[ \t]*(PAYPAL|PP)[ \t]*\*'),
  ('shopify', '^[ \t]*SP[ \t]+'),
  ('instacart', '^[ \t]*IC[ \t]*\*'),
  ('py', '^[ \t]*PY[ \t]*\*')
), seller AS (
  SELECT t.id::text AS scope, regexp_split_to_array(
    regexp_replace(regexp_replace(coalesce(t."rawDescription", t.merchant), coalesce(p.pattern, '^$'), '', 'i'),
      '^[[:space:]]+|[[:space:]]+$', '', 'g'), '[ \t]{2,}|\t'
  ) AS padded
  FROM "FinancialTransaction" t LEFT JOIN LATERAL (
    SELECT pattern FROM processors WHERE coalesce(t."rawDescription", t.merchant) ~* pattern LIMIT 1
  ) p ON true WHERE t."deletedAt" IS NULL
), tokens AS (
  SELECT scope, regexp_split_to_array(btrim(regexp_replace(
    regexp_replace(regexp_replace(regexp_replace(padded[1],
      '\(?[0-9]{3}\)?[-. ]?[0-9]{3}[-. ]?[0-9]{4}[[:space:]]*$', ' '),
      '#[[:space:]]*[0-9]+', ' ', 'g'), '\m[0-9]{3,}\M', ' ', 'g'), '[*#]+', ' ', 'g')),
    '[[:space:]]+') AS words FROM seller
), clauses AS (
  SELECT scope, words, cardinality(words) AS n,
    upper(words[cardinality(words)]) ~ '^(A[KLRZ]|C[AOT]|D[CE]|FL|GA|HI|I[ADLN]|K[SY]|LA|M[ADEINOST]|N[CDEHJMVY]|O[HKR]|PA|RI|S[CD]|T[NX]|UT|V[AT]|W[AIVY])$' AS city_state
  FROM tokens
), trimmed AS (
  SELECT scope, lower(array_to_string(words[1:CASE WHEN n >= 3 AND city_state THEN
    n - 1 - coalesce((
      SELECT count FROM (VALUES (3), (2)) AS lengths(count)
      WHERE n - 1 > count AND upper(array_to_string(words[n-count:n-1], ' ')) IN ('SAN FRANCISCO', 'SAN JOSE', 'SAN DIEGO', 'SAN ANTONIO', 'SAN MATEO', 'SANTA MONICA', 'SANTA CLARA', 'SANTA BARBARA', 'SANTA CRUZ', 'SANTA FE', 'LOS ANGELES', 'LOS ALTOS', 'LAS VEGAS', 'NEW YORK', 'NEW ORLEANS', 'SALT LAKE CITY', 'KANSAS CITY', 'JERSEY CITY', 'OKLAHOMA CITY', 'ST LOUIS', 'ST PAUL', 'SAINT LOUIS', 'SAINT PAUL', 'FORT WORTH', 'FORT LAUDERDALE', 'PALO ALTO', 'PALM SPRINGS', 'EL PASO', 'LONG BEACH', 'BATON ROUGE', 'COLORADO SPRINGS', 'DES MOINES', 'ANN ARBOR', 'LITTLE ROCK', 'VIRGINIA BEACH', 'BEVERLY HILLS', 'CULVER CITY', 'DALY CITY', 'REDWOOD CITY', 'MOUNTAIN VIEW', 'NORTH BEND', 'PORT ANGELES')
      ORDER BY count DESC LIMIT 1
    ), 1) ELSE n END], ' ')) AS merchant
  FROM clauses
)
SELECT scope, merchant FROM trimmed
WHERE char_length(regexp_replace(merchant, '[^[:alpha:]]', '', 'g')) >= 3
  AND NOT EXISTS (SELECT 1 FROM processors WHERE value = merchant);
--> statement-breakpoint
CREATE TEMP TABLE merchant_answers ON COMMIT DROP AS
SELECT a.*, v.id AS target FROM (
  SELECT DISTINCT ON (h.scope) h.scope, h.merchant, d.id, d.subject, d.kind, d.value, d."actorKind"
  FROM merchant_heads h JOIN "Decision" d ON d.subject = 'purchaseEvent:' || h.scope
    AND d.channel = 'assignment' AND d.slot = 'vendorId'
  ORDER BY h.scope, d.at DESC, d.id DESC
) a
LEFT JOIN "Entity" e ON e.kind = 'vendor' AND (e.shortcode = a.value #>> '{}' OR e.id::text = a.value #>> '{}')
LEFT JOIN "Vendor" v ON v.id = coalesce(e."mergedIntoId", e.id) AND v."deletedAt" IS NULL;
--> statement-breakpoint
CREATE TEMP TABLE merchant_promotions ON COMMIT DROP AS
SELECT a.merchant, min(a.target::text)::uuid AS target
FROM merchant_answers a
WHERE NOT EXISTS (
  SELECT 1 FROM merchant_heads h
  JOIN "FinancialTransactionAllocation" f ON f."transactionId"::text = h.scope
  JOIN "Purchase" p ON p.id = f."purchaseId" AND p."deletedAt" IS NULL
  WHERE h.merchant = a.merchant AND p."vendorId" IS DISTINCT FROM a.target
)
AND NOT EXISTS (
  SELECT 1 FROM "Vendor" v CROSS JOIN LATERAL unnest(array_prepend(v.name, v.aliases)) label
  WHERE v."deletedAt" IS NULL AND v.id <> a.target
    AND lower(btrim(regexp_replace(label, '[[:space:]]+', ' ', 'g'))) = a.merchant
)
AND NOT EXISTS (
  SELECT 1 FROM merchant_answers other WHERE other.merchant = a.merchant
    AND other.kind <> 'release' AND (other.kind <> 'set' OR other.target IS DISTINCT FROM a.target)
)
AND a."actorKind" = 'member' AND a.kind = 'set' AND a.target IS NOT NULL
GROUP BY a.merchant;
--> statement-breakpoint
UPDATE "Vendor" v SET aliases = v.aliases || names.aliases
FROM (
  SELECT p.target, array_agg(p.merchant ORDER BY p.merchant) AS aliases
  FROM merchant_promotions p JOIN "Vendor" existing ON existing.id = p.target
  WHERE NOT EXISTS (SELECT 1 FROM unnest(existing.aliases) label
    WHERE lower(btrim(regexp_replace(label, '[[:space:]]+', ' ', 'g'))) = p.merchant)
  GROUP BY p.target
) names WHERE names.target = v.id;
--> statement-breakpoint
INSERT INTO "Decision" (channel, subject, slot, field, kind, value, "actorKind", "actorId")
SELECT 'assignment', a.subject, 'vendorId', 'vendorId', 'release',
  jsonb_build_object('supersedes', a.id, 'vendor', p.target, 'merchant', p.merchant),
  'system', 'standing-identity'
FROM merchant_answers a JOIN merchant_promotions p USING (merchant)
WHERE a.kind = 'set' AND a."actorKind" = 'member' AND a.target = p.target;
--> statement-breakpoint
INSERT INTO standing_keys
SELECT 'purchaseEvent', scope, 'index:vendor.merchant:' || merchant FROM merchant_heads
UNION
SELECT "scopeKind", "scopeKey", 'index:vendor.merchant:' ||
  lower(btrim(regexp_replace(substr(key, length('index:vendor.name:') + 1), '[[:space:]]+', ' ', 'g')))
FROM "ScopeDep" WHERE "scopeKind" = 'purchaseEvent' AND key LIKE 'index:vendor.name:%'
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO standing_keys
SELECT "scopeKind", "scopeKey", 'index:vendor.identityRow:' || substr(key, length('row:Vendor:') + 1)
FROM "ScopeDep" WHERE "scopeKind" = 'purchaseEvent' AND key LIKE 'row:Vendor:%'
ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO standing_keys
SELECT "scopeKind", "scopeKey", 'index:financialAccount.statementCore:' || substr(key, length('row:FinancialAccount:') + 1)
FROM "ScopeDep" WHERE "scopeKind" IN ('purchaseEvent', 'transferPair') AND key LIKE 'row:FinancialAccount:%'
UNION
SELECT 'purchaseEvent', h.booked::text, k.key
FROM account_heads h JOIN standing_keys k ON (k.kind, k.scope) = ('bankEvent', h.scope)
WHERE h.booked IS NOT NULL AND k.key LIKE 'index:financialAccount.statementAlias:%'
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- A retained, checksum-bound purchaser question carries both explicit
-- identities. Other Mail outcomes have no standing evidence to promote.
UPDATE "RunOperation" o SET result = jsonb_set(o.result, '{mailOutcome,purchaserGroup}',
  jsonb_build_object('partyId', e."ledgerPartyId", 'vendorId', m."vendorId"))
FROM "Email" e JOIN "OrderMail" m ON m.id = e."orderMailId"
  AND m."ledgerPartyId" = e."ledgerPartyId" AND m."rawChecksum" = e.checksum
JOIN "LedgerParty" party ON party.id = e."ledgerPartyId" AND party.kind = 'member' AND party."deletedAt" IS NULL
JOIN "user" owner ON owner.id = party."userId"
JOIN "Vendor" seller ON seller.id = m."vendorId" AND seller."deletedAt" IS NULL
WHERE o.kind = 'target_outcome' AND o.result #>> '{target,entityId}' = e.id::text
  AND o.result #>> '{mailOutcome,checksum}' = e.checksum
  AND o.result #>> '{mailOutcome,judgment,question}' = 'purchaser'
  AND e."deletedAt" IS NULL AND e.provider = 'gmail'
  AND lower(btrim(m.content#>>'{headers,to}')) = lower(owner.email)
  AND lower(btrim(e.sender)) = ANY(SELECT lower(btrim(sender)) FROM unnest(seller."orderEmailSenders") sender)
  AND coalesce(m.content#>>'{headers,cc}', '') = ''
  AND coalesce(m.content#>>'{headers,bcc}', '') = ''
  AND NOT EXISTS (SELECT FROM jsonb_each_text(coalesce(m.content->'headers', '{}'::jsonb)) header
    WHERE header.key ~* '^(resent-|x-forwarded-)')
  AND coalesce(e.subject, '') !~* '^\s*(re:\s*)*(fwd?|fw)\s*:'
  AND concat(m.content->>'bodyText', ' ', m.content->>'bodyHtml') !~* 'forwarded message';
--> statement-breakpoint
CREATE TEMP TABLE purchaser_answers ON COMMIT DROP AS
SELECT e.id AS email, e."ledgerPartyId" AS party, v.id AS vendor, d.id AS choice,
  d.kind, d.value, d."actorKind"
FROM "Email" e JOIN LATERAL (
  SELECT o.result FROM "RunOperation" o WHERE o.kind = 'target_outcome'
    AND o.result #>> '{target,entityId}' = e.id::text
    AND o.result #>> '{mailOutcome,checksum}' = e.checksum
    AND o.result#>'{mailOutcome,purchaserGroup}' IS NOT NULL
  ORDER BY o."completedAt" DESC, o.id DESC LIMIT 1
) outcome ON true
JOIN "Vendor" v ON v.id::text = outcome.result #>> '{mailOutcome,purchaserGroup,vendorId}' AND v."deletedAt" IS NULL
JOIN "LedgerParty" party ON party.id = e."ledgerPartyId" AND party."deletedAt" IS NULL
  AND party.kind = 'member' AND party."userId" IS NOT NULL
LEFT JOIN LATERAL (
  SELECT * FROM "Decision" WHERE subject = 'email:' || e.id::text
    AND channel = 'assignment' AND slot = 'purchaser'
  ORDER BY at DESC, id DESC LIMIT 1
) d ON d.value->>'checksum' = e.checksum
WHERE e."deletedAt" IS NULL
  AND outcome.result #>> '{mailOutcome,purchaserGroup,partyId}' = e."ledgerPartyId"::text;
--> statement-breakpoint
CREATE TEMP TABLE purchaser_promotions ON COMMIT DROP AS
SELECT a.id, a."ledgerPartyId" AS party, a."vendorId" AS vendor
FROM "VendorAccount" a
WHERE a."deletedAt" IS NULL AND EXISTS (
  SELECT 1 FROM purchaser_answers p WHERE p.party = a."ledgerPartyId" AND p.vendor = a."vendorId"
    AND p.kind = 'set' AND p."actorKind" = 'member' AND p.value->>'partyId' = a."ledgerPartyId"::text
) AND NOT EXISTS (
  SELECT 1 FROM purchaser_answers p WHERE p.party = a."ledgerPartyId" AND p.vendor = a."vendorId"
    AND p.kind <> 'release' AND (p.kind <> 'set' OR p.value->>'partyId' IS DISTINCT FROM p.party::text)
) AND NOT EXISTS (
  SELECT 1 FROM purchaser_answers p JOIN "SourceOrderObservation" o ON o."emailId" = p.email
  JOIN "Purchase" bought ON bought.id = o."purchaseId" AND bought."deletedAt" IS NULL
  LEFT JOIN "VendorAccount" owner ON owner.id = bought."vendorAccountId"
  WHERE p.party = a."ledgerPartyId" AND p.vendor = a."vendorId"
    AND coalesce(bought."purchaserOverrideId", owner."ledgerPartyId") IS DISTINCT FROM p.party
);
--> statement-breakpoint
UPDATE "VendorAccount" a SET "standingMailPurchaser" = true FROM purchaser_promotions p WHERE p.id = a.id;
--> statement-breakpoint
INSERT INTO "Decision" (channel, subject, slot, field, kind, value, "actorKind", "actorId")
SELECT 'assignment', 'email:' || a.email, 'purchaser', 'purchaser', 'release',
  jsonb_build_object('supersedes', a.choice, 'account', p.id), 'system', 'standing-identity'
FROM purchaser_answers a JOIN purchaser_promotions p USING (party, vendor)
WHERE a.kind = 'set' AND a."actorKind" = 'member';
--> statement-breakpoint
INSERT INTO standing_keys
SELECT 'emailState', email::text, 'index:vendorAccount.standingPurchaser:' || party || ':' || vendor
FROM purchaser_answers ON CONFLICT DO NOTHING;
--> statement-breakpoint
DELETE FROM "ScopeDep" d USING account_heads h
WHERE d."scopeKind" = 'bankEvent' AND d."scopeKey" = h.scope AND h.provider IS NOT NULL
  AND d.key LIKE 'index:financialAccount.statementAlias:["descriptor",%';
--> statement-breakpoint
DELETE FROM "ScopeDep" WHERE (
  "scopeKind" = 'bankEvent' AND (key LIKE 'column:FinancialAccount:%' OR key LIKE 'column:Decision:%'
    OR key = 'index:financialAccount.statementAlias:transfer-roster' OR key LIKE 'index:observation.acceptedDescriptor:%')
) OR ("scopeKind" IN ('bankEvent', 'transferPair') AND key LIKE 'column:LedgerParty:%')
  OR ("scopeKind" = 'purchaseEvent' AND (key LIKE 'index:vendor.name:%' OR key LIKE 'row:Vendor:%'))
  OR ("scopeKind" IN ('purchaseEvent', 'transferPair') AND key LIKE 'row:FinancialAccount:%');
--> statement-breakpoint
INSERT INTO "ScopeDep" ("scopeKind", "scopeKey", key)
SELECT k.kind, k.scope, k.key FROM standing_keys k
JOIN "ScopeState" s ON (s."scopeKind", s."scopeKey") = (k.kind, k.scope)
WHERE s."mergedIntoKey" IS NULL ON CONFLICT DO NOTHING;
--> statement-breakpoint
WITH wanted AS (
  SELECT k.kind, k.scope, jsonb_agg(jsonb_build_array(k.key, coalesce(r.rev, 0)) ORDER BY k.key) AS revisions
  FROM standing_keys k LEFT JOIN "KeyRev" r USING (key)
  GROUP BY k.kind, k.scope
)
UPDATE "ScopeState" s SET "reconciliationBasis" =
  jsonb_set(coalesce(s."reconciliationBasis", '{}'::jsonb), '{revisions}',
    coalesce((
      SELECT jsonb_agg(entry) FROM jsonb_array_elements(
        coalesce(nullif(s."reconciliationBasis"->'revisions', 'null'::jsonb),
          nullif(s."reconciliationBasis"->'evidence', 'null'::jsonb), '[]'::jsonb)
      ) entry WHERE entry->>0 LIKE ANY (ARRAY['row:%', 'index:%', 'decision:%', 'scope-decision:%', 'answer:%', 'binding:%'])
        AND entry->>0 NOT LIKE 'index:vendor.name:%'
        AND entry->>0 NOT LIKE 'index:observation.acceptedDescriptor:%'
        AND entry->>0 <> 'index:financialAccount.statementAlias:transfer-roster'
        AND EXISTS (SELECT 1 FROM "ScopeDep" kept
          WHERE (kept."scopeKind", kept."scopeKey", kept.key) = (wanted.kind, wanted.scope, entry->>0))
        AND NOT EXISTS (SELECT 1 FROM standing_keys k WHERE (k.kind, k.scope, k.key) = (wanted.kind, wanted.scope, entry->>0))
    ), '[]'::jsonb) || wanted.revisions)
FROM wanted WHERE (s."scopeKind",s."scopeKey") = (wanted.kind,wanted.scope)
  AND s."reconciledAt" IS NOT NULL AND s."mergedIntoKey" IS NULL;
--> statement-breakpoint
-- Carry displayed account choices forward against the immutable source head.
WITH questions AS (
  SELECT h.scope, h.head, encode(sha256(convert_to(
    '["financialAccount",' || to_json(substr(k.key, length('index:financialAccount.statementAlias:') + 1))::text || ']', 'UTF8'
  )), 'hex') AS handle, h.provider
  FROM account_heads h JOIN standing_keys k ON (k.kind, k.scope) = ('bankEvent', h.scope)
    AND k.key LIKE 'index:financialAccount.statementAlias:%'
  WHERE h.booked IS NULL
), projected AS (
  SELECT s."scopeKey", jsonb_agg(
    jsonb_set(gap.item, '{actions}', coalesce((
      SELECT jsonb_agg(public.action ORDER BY offered.position, public.priority)
      FROM jsonb_array_elements(gap.item->'actions') WITH ORDINALITY offered(action, position)
      CROSS JOIN LATERAL (
        SELECT offered.action, 1 AS priority WHERE q.provider IS NULL OR offered.action->>'field' <> 'accountId'
        UNION ALL
        SELECT offered.action || jsonb_build_object('field', 'groupAnswer',
          'value', jsonb_build_object('groupKey', q.handle, 'answerTarget', 'financialAccount',
            'choice', offered.action->'value',
            'revision', encode(sha256(convert_to(
              '[' || to_json(q.handle)::text || ',' || (offered.action->'value')::text || ',' || to_json(q.head)::text || ']', 'UTF8'
            )), 'hex'))), 0
        WHERE offered.action->>'field' = 'accountId' AND offered.action->>'subject' = 'bank:' || q.scope
      ) public
    ), '[]'::jsonb)) ORDER BY gap.position) AS gaps
  FROM "ScopeState" s JOIN questions q ON s."scopeKind" = 'bankEvent' AND s."scopeKey" = q.scope
  CROSS JOIN LATERAL jsonb_array_elements(s.gaps) WITH ORDINALITY gap(item, position)
  WHERE s.gaps @> '[{"actions":[{"field":"accountId"}]}]'
  GROUP BY s."scopeKey"
)
UPDATE "ScopeState" s SET gaps = projected.gaps FROM projected
WHERE s."scopeKind" = 'bankEvent' AND s."scopeKey" = projected."scopeKey";
--> statement-breakpoint
DO $$
BEGIN
  RAISE NOTICE 'Standing identity groups: account %, Vendor %, purchaser %. Recorded Decisions kept in full.',
    (SELECT count(*) FROM account_promotions), (SELECT count(*) FROM merchant_promotions),
    (SELECT count(*) FROM purchaser_promotions);
END $$;
