//! UniFFI bindings for perceptual photo hashing and multi-index Hamming lookup
//! (`cubby_media::photo_hash`).

use std::sync::Arc;

pub type PhotoMatchBasis = cubby_media::PhotoMatchBasis;
#[uniffi::remote(Enum)]
pub enum PhotoMatchBasis {
    Content,
    Source,
}

pub type PhotoMatchConfidence = cubby_media::PhotoMatchConfidence;
#[uniffi::remote(Enum)]
pub enum PhotoMatchConfidence {
    Strong,
    Possible,
    Rejected,
}

pub type PhotoMatchReason = cubby_media::PhotoMatchReason;
#[uniffi::remote(Enum)]
pub enum PhotoMatchReason {
    ExactDistance,
    AspectRatiosAgree,
    MissingAspectRatio,
    AspectRatiosDiffer,
    DistanceTooLarge,
}

pub type PhotoMatchVerdict = cubby_media::PhotoMatchVerdict;
#[uniffi::remote(Record)]
pub struct PhotoMatchVerdict {
    pub confidence: PhotoMatchConfidence,
    pub reason: PhotoMatchReason,
}

pub type PhotoHashIndexEntry = cubby_media::PhotoHashIndexEntry;
#[uniffi::remote(Record)]
pub struct PhotoHashIndexEntry {
    pub id: String,
    pub perceptual_hash: Option<u64>,
    pub source_hash: Option<u64>,
    pub source_aspect_ratio: Option<f64>,
    pub width: Option<i64>,
    pub height: Option<i64>,
}

pub type PhotoHashQuery = cubby_media::PhotoHashQuery;
#[uniffi::remote(Record)]
pub struct PhotoHashQuery {
    pub perceptual_hash: u64,
    pub aspect_ratio: f64,
    pub source_hash: Option<u64>,
    pub source_aspect_ratio: Option<f64>,
}

pub type PhotoDedupCandidate = cubby_media::PhotoDedupCandidate;
#[uniffi::remote(Record)]
pub struct PhotoDedupCandidate {
    pub id: String,
    pub basis: PhotoMatchBasis,
    pub confidence: PhotoMatchConfidence,
    pub distance: u32,
}

/// Compute the 64-bit perceptual DCT hash from a 32×32 RGBA8 pixel buffer (4096 bytes).
#[uniffi::export]
pub fn perceptual_hash_rgba32(rgba: Vec<u8>) -> Option<u64> {
    cubby_media::perceptual_hash_rgba32(&rgba)
}

/// Evaluate a Hamming distance + optional aspect ratios under the shared photo-dedup contract.
#[uniffi::export]
pub fn evaluate_photo_match(
    distance: u32,
    left_aspect_ratio: Option<f64>,
    right_aspect_ratio: Option<f64>,
) -> PhotoMatchVerdict {
    cubby_media::evaluate_photo_match(distance, left_aspect_ratio, right_aspect_ratio)
}

/// Exact Hamming-radius-6 Multi-Index Hash lookup table held in native memory across queries.
#[derive(uniffi::Object)]
pub struct PhotoHashIndex {
    inner: cubby_media::PhotoHashIndex,
}

#[uniffi::export]
impl PhotoHashIndex {
    #[uniffi::constructor]
    pub fn new(entries: Vec<PhotoHashIndexEntry>) -> Arc<Self> {
        Arc::new(Self {
            inner: cubby_media::PhotoHashIndex::new(entries),
        })
    }

    pub fn candidates(&self, query: PhotoHashQuery) -> Vec<PhotoDedupCandidate> {
        self.inner.candidates(&query)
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
