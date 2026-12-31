/**
 * Trigger DDL that stamps monotonic `catalogRevision` and `catalogXid` onto
 * every catalog-visible `SearchDocument` insert, update, or soft-delete.
 *
 * Embedding-only updates (`embeddingTextHash`, `embeddedTextHash`, `embeddedAt`)
 * leave `(catalogRevision, catalogXid)` intact so background Vectorize syncs
 * never churn client catalog cursors.
 */
export function searchDocumentCatalogDdl(): string {
  return `CREATE OR REPLACE FUNCTION search_document_stamp_catalog_revision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT'
    OR OLD."catalogRevision" IS NULL
    OR OLD."catalogXid" IS NULL
    OR NEW."catalogRevision" IS NULL
    OR NEW."catalogXid" IS NULL
    OR NEW."entityKind" IS DISTINCT FROM OLD."entityKind"
    OR NEW."entityId" IS DISTINCT FROM OLD."entityId"
    OR NEW.title IS DISTINCT FROM OLD.title
    OR NEW.subtitle IS DISTINCT FROM OLD.subtitle
    OR NEW."typeHint" IS DISTINCT FROM OLD."typeHint"
    OR NEW.aliases IS DISTINCT FROM OLD.aliases
    OR NEW.keywords IS DISTINCT FROM OLD.keywords
    OR NEW.body IS DISTINCT FROM OLD.body
    OR NEW."imageText" IS DISTINCT FROM OLD."imageText"
    OR NEW.emoji IS DISTINCT FROM OLD.emoji
    OR NEW."coverImageKey" IS DISTINCT FROM OLD."coverImageKey"
    OR NEW.facts IS DISTINCT FROM OLD.facts
    OR NEW."deletedAt" IS DISTINCT FROM OLD."deletedAt"
  THEN
    NEW."catalogRevision" := nextval('"SearchDocument_catalogRevision_seq"');
    NEW."catalogXid" := pg_current_xact_id();
  ELSE
    NEW."catalogRevision" := OLD."catalogRevision";
    NEW."catalogXid" := OLD."catalogXid";
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "SearchDocument_stamp_catalog_revision_trigger" ON "SearchDocument";
CREATE TRIGGER "SearchDocument_stamp_catalog_revision_trigger"
BEFORE INSERT OR UPDATE ON "SearchDocument"
FOR EACH ROW
EXECUTE FUNCTION search_document_stamp_catalog_revision();`;
}
