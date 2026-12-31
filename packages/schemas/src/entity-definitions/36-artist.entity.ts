import { z } from "zod";
import { artistShortcode, productShortcode } from "../identifier-fields.js";
import { defineEntity, defineEntityModel } from "./definition.js";
import { fkEdge } from "./edges";
import {
  aliasList,
  defaultVal,
  hiddenField,
  readField,
  recordBaseFields,
  requiredVal,
} from "./field-policy";

const optionalText = z.string().trim().min(1).nullable();

const artistRefSummary = z.object({
  id: artistShortcode,
  name: z.string(),
});

const productRefSummary = z.object({
  id: productShortcode,
  name: z.string(),
});

const { definition, readSchemas } = defineEntityModel({
  key: "artist",
  edges: [
    fkEdge({
      column: "OutingSetArtist.artistId",
      from: "row:OutingSetArtist",
      to: "artist",
      ownership: {
        kind: "via",
        column: "OutingSetArtist.outingSetId",
        table: "OutingSet",
        owner: "OutingSet.outingId",
      },
      toEnd: {
        role: "history",
        label: "outing sets",
        description:
          "A billing credit placing this artist on a live set or performance.",
      },
      order: 0,
      onDelete: {
        code: "block-live-outing-sets",
        effect: "block",
        description:
          "An artist credited on a live outing set cannot be deleted — detach or merge the credit first.",
      },
      onMerge: {
        code: "repoint-or-dedupe-set-credits",
        effect: "move-dedupe",
        description:
          "Set credits move onto the surviving artist; duplicate credits on the same set collapse while preserving billing order.",
        handler: {
          module: "~/domains/artist/server/repo/artist",
          export: "artistMergeEdgeHandlers",
          member: "moveOutingSetCredits",
        },
      },
    }),
    fkEdge({
      column: "EntityExternalId.entityId",
      from: "row:EntityExternalId",
      to: "artist",
      partitioned: true,
      toEnd: {
        role: "metadata",
        label: "external ids",
        description:
          "External catalog identifiers (Spotify artist ID, MusicBrainz MBID) for this artist.",
      },
      order: 1,
      onDelete: {
        code: "soft-delete-metadata",
        effect: "soft-delete",
        description:
          "External catalog identifiers are soft-deleted with the artist.",
      },
      onMerge: {
        code: "repoint-artist-identifiers",
        effect: "move-dedupe",
        description:
          "External catalog identifiers move onto the surviving artist.",
        handler: {
          module: "~/domains/artist/server/repo/artist",
          export: "artistMergeEdgeHandlers",
          member: "moveExternalIds",
        },
      },
    }),
  ],
  names: { singular: "Artist", plural: "Artists" },
  route: {
    basePath: "artists",
  },
  table: "Artist",
  identifiers: { brand: "ArtistId", shortcode: "ART-" },
  presentation: {
    titleField: "name",
    domain: "plan",
    description:
      "Performers, bands, DJs, and collectives linked across outings and catalog products.",
    emptyState: {
      title: "No artists yet",
      description:
        "Add artists and bands to credit sets on concerts, festivals, and comedy shows.",
      actionLabel: "New Artist",
    },
    sections: [
      {
        kind: "figures",
        id: "totals",
        title: "Totals",
        figures: [
          {
            title: "Sets seen",
            show: "field:setCount",
            jump: "artist-activity",
          },
        ],
      },
      {
        kind: "custom",
        id: "artist-activity",
        title: "Sets & hierarchy",
        weight: "answer",
        draws: [
          "view:artist-activity",
          "field:members",
          "field:groups",
          "field:linkedProducts",
        ],
      },
      {
        kind: "facts",
        id: "notes",
        title: "Notes",
        weight: "content",
        fields: ["notes"],
      },
      {
        kind: "facts",
        id: "about",
        title: "About",
        fields: ["aliases"],
      },
      {
        kind: "facts",
        id: "identifiers",
        title: "External IDs",
        fields: ["spotifyArtistId", "musicbrainzMbid"],
      },
    ],
    detail: {},
    list: {
      rail: [{ field: "setCount" }],
    },
    edit: {
      sections: [
        {
          id: "identity",
          title: "Identity",
          fields: ["name", "aliases", "memberArtistIds"],
        },
        {
          id: "identifiers",
          title: "External IDs",
          fields: ["spotifyArtistId", "musicbrainzMbid"],
        },
        {
          id: "details",
          title: "Details",
          fields: ["notes"],
        },
      ],
    },
  },
  model: {
    fields: [
      {
        key: "name",
        column: true,
        kind: "text",
        control: { kind: "text" },
        display: {
          columnGroup: "Identity",
          priority: "essential",
          mobile: { slot: "title", priority: 1 },
        },
        validation: requiredVal(z.string().trim().min(1).max(200)),
      },
      {
        key: "aliases",
        column: {
          defaultValue: "'{}'::text[]",
          specialized: "text-array",
        },
        kind: "text-array",
        collection: { key: "value" },
        control: { kind: "specialized", renderer: "tag-list" },
        display: {
          preview: true,
          columnGroup: "Identity",
          format: "join",
          mobile: { slot: "subtitle", priority: 10 },
        },
        validation: {
          read: z.array(z.string()).default([]),
          create: aliasList.default([]),
          update: aliasList.optional(),
        },
      },
      {
        key: "notes",
        column: true,
        kind: "text",
        nullable: true,
        control: { kind: "textarea" },
        display: {
          columnGroup: "Details",
          list: false,
        },
        validation: defaultVal(optionalText, null),
      },
      {
        key: "spotifyArtistId",
        kind: "text",
        nullable: true,
        label: "Spotify ID",
        provenance: {
          kind: "relation",
          sources: [{ label: "Spotify artist identifier" }],
        },
        control: { kind: "text" },
        display: {
          columnGroup: "External IDs",
          listHidden: true,
        },
        validation: {
          read: z.string().nullable(),
          create: optionalText.optional(),
          update: optionalText.optional(),
        },
      },
      {
        key: "musicbrainzMbid",
        kind: "text",
        nullable: true,
        label: "MusicBrainz MBID",
        provenance: {
          kind: "relation",
          sources: [{ label: "MusicBrainz artist identifier" }],
        },
        control: { kind: "text" },
        display: {
          columnGroup: "External IDs",
          listHidden: true,
        },
        validation: {
          read: z.string().nullable(),
          create: optionalText.optional(),
          update: optionalText.optional(),
        },
      },
      {
        key: "memberArtistIds",
        kind: "json",
        label: "Members",
        provenance: {
          kind: "relation",
          sources: [{ label: "Artist group membership links" }],
        },
        display: {
          list: false,
          detail: false,
        },
        validation: {
          read: z.array(artistShortcode),
          create: z.array(artistShortcode).optional(),
          update: z.array(artistShortcode).optional(),
        },
      },
      hiddenField("members", "json", z.array(artistRefSummary)),
      hiddenField("groups", "json", z.array(artistRefSummary)),
      hiddenField("linkedProducts", "json", z.array(productRefSummary)),
      readField("setCount", "number", z.number().int().min(0), {
        label: "Sets",
        provenance: {
          kind: "derived",
          sources: [{ label: "OutingSetArtist credits" }],
        },
        display: {
          preview: true,
          columnGroup: "Activity",
          format: "count",
          width: "xs",
          mobile: { slot: "meta", priority: 20 },
        },
      }),
      ...recordBaseFields(artistShortcode),
    ],
    derived: {
      setCount: { type: "number" },
    },
    sort: {
      fields: ["name", "setCount", "createdAt", "updatedAt"],
    },
    intents: {
      fields: {
        full: [
          "name",
          "aliases",
          "memberArtistIds",
          "spotifyArtistId",
          "musicbrainzMbid",
          "notes",
        ],
      },
      create: ["full"],
      update: ["full"],
    },
  },
  storage: {
    indexes: [{ on: ["name"] }],
  },
  filters: {
    audit: true,
    descriptors: [
      {
        columnId: "name",
        field: "search",
        urlKey: "q",
        kind: "text",
        placeholder: "Search artists...",
        deriveSchema: true,
        anyOf: ["name", "aliases"],
      },
    ],
  },
  search: false,
  capabilities: {
    images: { storage: false },
    delete: { mode: "soft", bulk: true },
    merge: true,
    dataQuality: {
      listHidden: true,
      displayImage: false,
      checks: [
        {
          id: "artist_name",
          facet: "identity",
          kind: "defect",
          label: "Name",
          placement: { field: "name" },
          satisfiedLabel: "Artist named",
          message: "Artist is missing a name.",
        },
      ],
    },
  },
  extensions: {
    ports: {
      repository: "~/domains/artist/server/repo/artist",
    },
  },
});

export default defineEntity(definition, () => [], readSchemas);
