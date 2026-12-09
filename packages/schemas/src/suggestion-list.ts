import { z } from "zod";

import { shortcodeEntities } from "./generated/entity-roster.gen";
import { anyShortcodeSchema, nonEmptyTuple } from "./identifier-fields";

const shortcodeEntity = z.enum(shortcodeEntities);
/** A record by shortcode and kind; clients resolve its label and marks. */
export const suggestionRecordRef = z.object({
  entity: shortcodeEntity,
  id: anyShortcodeSchema(nonEmptyTuple(shortcodeEntities)),
});
export type SuggestionRecordRef = z.infer<typeof suggestionRecordRef>;

/** The most subject records one decision read may scope to. */
export const SUGGESTION_RECORD_IDS_MAX = 250;
