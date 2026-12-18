import { artist } from "~/server/db/schema";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const loadArtistQualityRecords = qualityCheck.records("artist", artist, {
  name: artist.name,
});

const ARTIST_QUALITY_RULES_VERSION = 1;

type ArtistQualityRecord = Awaited<
  ReturnType<typeof loadArtistQualityRecords>
>[number];

export const artistChecks = defineStoredEntityChecks({
  entity: "artist",
  table: artist,
  rulesVersion: ARTIST_QUALITY_RULES_VERSION,
  load: loadArtistQualityRecords,
  checks: {
    artist_name: qualityCheck.observed<ArtistQualityRecord>(
      (record) => record.name.trim().length > 0,
    ),
  },
});
