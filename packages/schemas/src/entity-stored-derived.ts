/**
 * Every stored derived value declared in the entity manifest (ADR 0021). The
 * manifest is data; the result validators live in `entity-stored-results` so
 * database code that only routes derived values never initializes them.
 */
export { generatedStoredDerived as storedDerivedManifest } from "./generated/entity-stored-derived.gen";
