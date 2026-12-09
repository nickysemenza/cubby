//! UniFFI bindings for perceptual photo hashing and multi-index Hamming lookup
//! (`recipebridge::photo_hash`).

use std::sync::Arc;

#[derive(uniffi::Enum, Clone, Copy, Debug, PartialEq, Eq)]
pub enum PhotoMatchBasis {
    Content,
    Source,
}

impl From<recipebridge::PhotoMatchBasis> for PhotoMatchBasis {
    fn from(basis: recipebridge::PhotoMatchBasis) -> Self {
        match basis {
            recipebridge::PhotoMatchBasis::Content => Self::Content,
            recipebridge::PhotoMatchBasis::Source => Self::Source,
        }
    }
}

#[derive(uniffi::Enum, Clone, Copy, Debug, PartialEq, Eq)]
pub enum PhotoMatchConfidence {
    Strong,
    Possible,
    Rejected,
}

impl From<recipebridge::PhotoMatchConfidence> for PhotoMatchConfidence {
    fn from(conf: recipebridge::PhotoMatchConfidence) -> Self {
        match conf {
            recipebridge::PhotoMatchConfidence::Strong => Self::Strong,
            recipebridge::PhotoMatchConfidence::Possible => Self::Possible,
            recipebridge::PhotoMatchConfidence::Rejected => Self::Rejected,
        }
    }
}

#[derive(uniffi::Enum, Clone, Copy, Debug, PartialEq, Eq)]
pub enum PhotoMatchReason {
    ExactDistance,
    AspectRatiosAgree,
    MissingAspectRatio,
    AspectRatiosDiffer,
    DistanceTooLarge,
}

impl From<recipebridge::PhotoMatchReason> for PhotoMatchReason {
    fn from(reason: recipebridge::PhotoMatchReason) -> Self {
        match reason {
            recipebridge::PhotoMatchReason::ExactDistance => Self::ExactDistance,
            recipebridge::PhotoMatchReason::AspectRatiosAgree => Self::AspectRatiosAgree,
            recipebridge::PhotoMatchReason::MissingAspectRatio => Self::MissingAspectRatio,
            recipebridge::PhotoMatchReason::AspectRatiosDiffer => Self::AspectRatiosDiffer,
            recipebridge::PhotoMatchReason::DistanceTooLarge => Self::DistanceTooLarge,
        }
    }
}

#[derive(uniffi::Record, Clone, Copy, Debug, PartialEq, Eq)]
pub struct PhotoMatchVerdict {
    pub confidence: PhotoMatchConfidence,
    pub reason: PhotoMatchReason,
}

impl From<recipebridge::PhotoMatchVerdict> for PhotoMatchVerdict {
    fn from(verdict: recipebridge::PhotoMatchVerdict) -> Self {
        Self {
            confidence: verdict.confidence.into(),
            reason: verdict.reason.into(),
        }
    }
}

#[derive(uniffi::Record, Clone, Debug)]
pub struct PhotoHashIndexEntry {
    pub id: String,
    pub perceptual_hash: Option<u64>,
    pub source_hash: Option<u64>,
    pub source_aspect_ratio: Option<f64>,
    pub width: Option<i64>,
    pub height: Option<i64>,
}

impl From<PhotoHashIndexEntry> for recipebridge::PhotoHashIndexEntry {
    fn from(entry: PhotoHashIndexEntry) -> Self {
        Self {
            id: entry.id,
            perceptual_hash: entry.perceptual_hash,
            source_hash: entry.source_hash,
            source_aspect_ratio: entry.source_aspect_ratio,
            width: entry.width,
            height: entry.height,
        }
    }
}

#[derive(uniffi::Record, Clone, Debug)]
pub struct PhotoHashQuery {
    pub perceptual_hash: u64,
    pub aspect_ratio: f64,
    pub source_hash: Option<u64>,
    pub source_aspect_ratio: Option<f64>,
}

impl From<PhotoHashQuery> for recipebridge::PhotoHashQuery {
    fn from(query: PhotoHashQuery) -> Self {
        Self {
            perceptual_hash: query.perceptual_hash,
            aspect_ratio: query.aspect_ratio,
            source_hash: query.source_hash,
            source_aspect_ratio: query.source_aspect_ratio,
        }
    }
}

#[derive(uniffi::Record, Clone, Debug, PartialEq, Eq)]
pub struct PhotoDedupCandidate {
    pub id: String,
    pub basis: PhotoMatchBasis,
    pub confidence: PhotoMatchConfidence,
    pub distance: u32,
}

impl From<recipebridge::PhotoDedupCandidate> for PhotoDedupCandidate {
    fn from(candidate: recipebridge::PhotoDedupCandidate) -> Self {
        Self {
            id: candidate.id,
            basis: candidate.basis.into(),
            confidence: candidate.confidence.into(),
            distance: candidate.distance,
        }
    }
}

/// Compute the 64-bit perceptual DCT hash from a 32×32 RGBA8 pixel buffer (4096 bytes).
#[uniffi::export]
pub fn perceptual_hash_rgba32(rgba: Vec<u8>) -> Option<u64> {
    recipebridge::perceptual_hash_rgba32(&rgba)
}

/// Evaluate a Hamming distance + optional aspect ratios under the shared photo-dedup contract.
#[uniffi::export]
pub fn evaluate_photo_match(
    distance: u32,
    left_aspect_ratio: Option<f64>,
    right_aspect_ratio: Option<f64>,
) -> PhotoMatchVerdict {
    recipebridge::evaluate_photo_match(distance, left_aspect_ratio, right_aspect_ratio).into()
}

/// Exact Hamming-radius-6 Multi-Index Hash lookup table held in native memory across queries.
#[derive(uniffi::Object)]
pub struct PhotoHashIndex {
    inner: recipebridge::PhotoHashIndex,
}

#[uniffi::export]
impl PhotoHashIndex {
    #[uniffi::constructor]
    pub fn new(entries: Vec<PhotoHashIndexEntry>) -> Arc<Self> {
        let converted = entries
            .into_iter()
            .map(recipebridge::PhotoHashIndexEntry::from)
            .collect();
        Arc::new(Self {
            inner: recipebridge::PhotoHashIndex::new(converted),
        })
    }

    pub fn candidates(&self, query: PhotoHashQuery) -> Vec<PhotoDedupCandidate> {
        let q: recipebridge::PhotoHashQuery = query.into();
        self.inner
            .candidates(&q)
            .into_iter()
            .map(PhotoDedupCandidate::from)
            .collect()
    }

    pub fn candidates_batch(&self, queries: Vec<PhotoHashQuery>) -> Vec<Vec<PhotoDedupCandidate>> {
        queries
            .into_iter()
            .map(|query| self.candidates(query))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn photo_hash_index_round_trips_over_ffi_records() {
        let index = PhotoHashIndex::new(vec![PhotoHashIndexEntry {
            id: "IMG-0001".to_string(),
            perceptual_hash: Some(0x1234_5678_9abc_def0),
            source_hash: None,
            source_aspect_ratio: None,
            width: Some(4000),
            height: Some(3000),
        }]);
        let hits = index.candidates(PhotoHashQuery {
            perceptual_hash: 0x1234_5678_9abc_def1,
            aspect_ratio: 4.0 / 3.0,
            source_hash: None,
            source_aspect_ratio: None,
        });
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "IMG-0001");
        assert_eq!(hits[0].confidence, PhotoMatchConfidence::Strong);
        assert_eq!(hits[0].distance, 1);
    }
}
