import type { StoredResultSchemas } from "./entity-metadata-types";
import { generatedStoredResultSchemas } from "./generated/entity-stored-result-schemas.gen";

/** Each stored derived value's result validator, by entity and key. */
export const storedResultSchemas: StoredResultSchemas =
  generatedStoredResultSchemas;
