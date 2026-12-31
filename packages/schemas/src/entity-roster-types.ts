// Types only, importing nothing heavier than the entity key and icon names:
// `generated/entity-roster.gen.ts` satisfies this type, and `identifiers.ts`
// reads that roster, so anything imported here joins nearly every program.
import type { CrossPlatformIconName } from "@cubby/schemas/values/icons";
import type { Entity } from "./entity-core";

export type EntityRosterData = Record<
  Entity,
  {
    singular: string;
    plural: string | null;
    /** The registry icon named by the entity key (`packages/schemas/src/values/icons.ts`). */
    icon: CrossPlatformIconName;
    icons: { emoji: string };
    domain: string | null;
    titleField: string;
    recordIconEntityField: string | null;
    recordEmojiField: string | null;
    recordQualifierField: string | null;
    /**
     * The one fact a record pill may carry: the first `list.rail` field when
     * its value explains itself without a column header (money, a date).
     */
    recordFact: {
      field: string;
      format: "currency" | "date" | "timestamp";
    } | null;
    recordGlyph: {
      field: string;
      glyphs: Readonly<Record<string, CrossPlatformIconName>>;
    } | null;
    merge: boolean;
    /** `specialized`: web merges through its own flow, not the generic kernel dialog. */
    mergeFlow: "generic" | "specialized";
    /** Whether merges of this entity record a write receipt and support generic undo. */
    mergeUndo: boolean;
    graph: boolean;
    shortcodePrefix: string | null;
    browserRoutes: boolean;
    hasImages: boolean;
    imageStorage: false | "gallery" | "cover" | "logo";
    /** Review families this entity declares. */
    suggestionFamilies: readonly string[];
    searchable: boolean;
    embeddable: boolean;
    auditable: boolean;
    countable: boolean;
    displayImages: boolean;
  }
>;
