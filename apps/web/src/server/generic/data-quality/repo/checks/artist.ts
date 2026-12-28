import { artist } from "~/server/db/schema";
import { qualityRecords } from "~/server/generic/data-quality/repo/builders";
import { filled } from "~/server/generic/data-quality/repo/rules";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadArtistQualityRecords = qualityRecords("artist", artist, {
  name: artist.name,
});

const ARTIST_QUALITY_RULES_VERSION = 1;

export const artistChecks = defineStoredEntityChecks({
  entity: "artist",
  table: artist,
  rulesVersion: ARTIST_QUALITY_RULES_VERSION,
  load: loadArtistQualityRecords,
  checks: {
    artist_name: { pass: { name: filled } },
  },
});
