//! Perceptual 64-bit DCT hashing and exact Multi-Index Hashing (MIH) lookup for
//! photo deduplication, shared via `cubby-ffi` (and available natively/on Worker).
//!
//! Algorithm parity with `PerceptualHash64` / `HashIndex` (revision 1):
//! - 32×32 sRGB RGBA -> BT.601 luminance (`0.299 R + 0.587 G + 0.114 B`)
//! - 8×8 low-frequency unnormalized 2D DCT-II using the exact 4-loop summation
//!   order (`gray[y*32 + x] * cos[u][x] * cos[v][y]`) so floating-point rounding
//!   noise on symmetric/solid images stays 100% bit-for-bit identical to rev-1
//!   stored hashes
//! - Median threshold `(sorted[31] + sorted[32]) / 2.0`, MSB-first 64-bit mask
//! - Candidate matching uses `MAX_CANDIDATE_DISTANCE = 6` with 7 disjoint bit
//!   slices (`10 + 9*6 = 64` bits). By the pigeonhole principle, any two 64-bit
//!   hashes with Hamming distance <= 6 must agree identically on at least one
//!   slice, guaranteeing 100% exact recall against brute-force search.

use std::collections::HashMap;
use std::sync::LazyLock;

pub const PHOTO_HASH_ALGORITHM_REVISION: u32 = 1;
pub const MAX_CANDIDATE_DISTANCE: u32 = 6;

const SAMPLE_SIZE: usize = 32;
const DCT_SIZE: usize = 8;

/// Precomputed `cos(pi * (2 * coord + 1) * freq / (2 * 32))` table.
static COSINE_TABLE: LazyLock<[[f64; SAMPLE_SIZE]; DCT_SIZE]> = LazyLock::new(|| {
    let mut table = [[0.0_f64; SAMPLE_SIZE]; DCT_SIZE];
    let denom = (2 * SAMPLE_SIZE) as f64;
    for (freq, row) in table.iter_mut().enumerate() {
        for (coord, cell) in row.iter_mut().enumerate() {
            let angle = std::f64::consts::PI * ((2 * coord + 1) as f64) * (freq as f64) / denom;
            *cell = angle.cos();
        }
    }
    table
});

/// Compute the 64-bit perceptual hash from a 32×32 RGBA8 pixel buffer
/// (`4096` bytes, already composited over white by the caller).
/// Returns `None` if `rgba.len() != 32 * 32 * 4`.
pub fn perceptual_hash_rgba32(rgba: &[u8]) -> Option<u64> {
    let (pixels, rem) = rgba.as_chunks::<4>();
    if !rem.is_empty() {
        return None;
    }
    let pixels: &[[u8; 4]; SAMPLE_SIZE * SAMPLE_SIZE] = pixels.as_array()?;
    let cos = &*COSINE_TABLE;

    let mut gray = [0.0_f64; SAMPLE_SIZE * SAMPLE_SIZE];
    for (cell, &[r, g, b, _]) in gray.iter_mut().zip(pixels) {
        *cell = 0.299 * f64::from(r) + 0.587 * f64::from(g) + 0.114 * f64::from(b);
    }

    // Preserve the exact rev-1 4-loop summation order (`gray * cos[u][x] * cos[v][y]`)
    // so near-zero coefficients on flat/step/symmetric images hash bit-for-bit identically.
    let (gray_rows, _) = gray.as_chunks::<SAMPLE_SIZE>();
    let mut coefficients = [0.0_f64; DCT_SIZE * DCT_SIZE];
    for v in 0..DCT_SIZE {
        let cos_v = &cos[v];
        for u in 0..DCT_SIZE {
            let cos_u = &cos[u];
            let mut sum = 0.0_f64;
            for (row, &cv) in gray_rows.iter().zip(cos_v) {
                for (&px, &cu) in row.iter().zip(cos_u) {
                    sum += px * cu * cv;
                }
            }
            coefficients[v * DCT_SIZE + u] = sum;
        }
    }

    let mut sorted = coefficients;
    sorted.sort_by(f64::total_cmp);
    let median = (sorted[31] + sorted[32]) / 2.0;

    let mut hash = 0_u64;
    for (idx, &coeff) in coefficients.iter().enumerate() {
        if coeff > median {
            hash |= 1_u64 << (63 - idx);
        }
    }
    Some(hash)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PhotoMatchBasis {
    Content,
    Source,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PhotoMatchConfidence {
    Strong,
    Possible,
    Rejected,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum PhotoMatchReason {
    ExactDistance,
    AspectRatiosAgree,
    MissingAspectRatio,
    AspectRatiosDiffer,
    DistanceTooLarge,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PhotoMatchVerdict {
    pub confidence: PhotoMatchConfidence,
    pub reason: PhotoMatchReason,
}

/// Evaluate a Hamming distance + optional aspect ratios under the shared
/// photo-dedup decision contract.
pub fn evaluate_photo_match(
    distance: u32,
    left_aspect_ratio: Option<f64>,
    right_aspect_ratio: Option<f64>,
) -> PhotoMatchVerdict {
    if distance <= 2 {
        return PhotoMatchVerdict {
            confidence: PhotoMatchConfidence::Strong,
            reason: PhotoMatchReason::ExactDistance,
        };
    }
    if distance <= MAX_CANDIDATE_DISTANCE {
        let (Some(left), Some(right)) = (left_aspect_ratio, right_aspect_ratio) else {
            return PhotoMatchVerdict {
                confidence: PhotoMatchConfidence::Possible,
                reason: PhotoMatchReason::MissingAspectRatio,
            };
        };
        let denominator = left.abs().max(right.abs());
        let agrees = denominator > 0.0 && (left - right).abs() / denominator <= 0.02;
        return if agrees {
            PhotoMatchVerdict {
                confidence: PhotoMatchConfidence::Strong,
                reason: PhotoMatchReason::AspectRatiosAgree,
            }
        } else {
            PhotoMatchVerdict {
                confidence: PhotoMatchConfidence::Possible,
                reason: PhotoMatchReason::AspectRatiosDiffer,
            }
        };
    }
    PhotoMatchVerdict {
        confidence: PhotoMatchConfidence::Rejected,
        reason: PhotoMatchReason::DistanceTooLarge,
    }
}

#[derive(Clone, Debug)]
pub struct PhotoHashIndexEntry {
    pub id: String,
    pub perceptual_hash: Option<u64>,
    pub source_hash: Option<u64>,
    pub source_aspect_ratio: Option<f64>,
    pub width: Option<i64>,
    pub height: Option<i64>,
}

#[derive(Clone, Debug)]
pub struct PhotoHashQuery {
    pub perceptual_hash: u64,
    pub aspect_ratio: f64,
    pub source_hash: Option<u64>,
    pub source_aspect_ratio: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PhotoDedupCandidate {
    pub id: String,
    pub basis: PhotoMatchBasis,
    pub confidence: PhotoMatchConfidence,
    pub distance: u32,
}

/// 7 disjoint bit-slices covering all 64 bits: `[10, 9, 9, 9, 9, 9, 9]`.
const NUM_SLICES: usize = 7;
const SLICE_SHIFTS: [u32; NUM_SLICES] = [0, 10, 19, 28, 37, 46, 55];
const SLICE_MASKS: [u64; NUM_SLICES] = [0x3FF, 0x1FF, 0x1FF, 0x1FF, 0x1FF, 0x1FF, 0x1FF];
const SLICE_SIZES: [usize; NUM_SLICES] = [1024, 512, 512, 512, 512, 512, 512];

#[inline]
fn slice_bucket(hash: u64, slice: usize) -> usize {
    ((hash >> SLICE_SHIFTS[slice]) & SLICE_MASKS[slice]) as usize
}

/// Compact CSR-backed Multi-Index Hash table over a slice of `(hash, entry_idx)`.
struct MihTable {
    hashes: Vec<u64>,
    entry_indices: Vec<u32>,
    /// For each of the 7 slices: `offsets[bucket]..offsets[bucket + 1]` slices into `buckets`.
    offsets: Vec<Vec<u32>>,
    buckets: Vec<Vec<u32>>,
}

impl MihTable {
    fn build(items: Vec<(u64, u32)>) -> Self {
        let len = items.len();
        let mut hashes = Vec::with_capacity(len);
        let mut entry_indices = Vec::with_capacity(len);
        for (h, idx) in items {
            hashes.push(h);
            entry_indices.push(idx);
        }

        let mut offsets = Vec::with_capacity(NUM_SLICES);
        let mut buckets = Vec::with_capacity(NUM_SLICES);

        for (s, &num_buckets) in SLICE_SIZES.iter().enumerate() {
            let mut counts = vec![0_u32; num_buckets + 1];
            for &h in &hashes {
                let b = slice_bucket(h, s);
                counts[b + 1] += 1;
            }
            for i in 1..=num_buckets {
                counts[i] += counts[i - 1];
            }
            let mut cursor = counts.clone();
            let mut flat = vec![0_u32; len];
            for (pos, &h) in hashes.iter().enumerate() {
                let b = slice_bucket(h, s);
                let dst = cursor[b] as usize;
                flat[dst] = pos as u32;
                cursor[b] += 1;
            }
            offsets.push(counts);
            buckets.push(flat);
        }

        Self {
            hashes,
            entry_indices,
            offsets,
            buckets,
        }
    }

    #[inline]
    fn for_each_within(&self, query_hash: u64, max_dist: u32, mut visit: impl FnMut(u32, u32)) {
        if self.hashes.is_empty() {
            return;
        }
        // Pigeonhole exactness holds for 7 disjoint slices up to `MAX_CANDIDATE_DISTANCE` (6);
        // fall back to linear scan for larger radii so callers never get silent under-recall.
        if max_dist > MAX_CANDIDATE_DISTANCE {
            for (pos, &h) in self.hashes.iter().enumerate() {
                let dist = (query_hash ^ h).count_ones();
                if dist <= max_dist {
                    visit(self.entry_indices[pos], dist);
                }
            }
            return;
        }
        // Check each of the 7 slices; deduplicate multi-slice hits cheaply by
        // only emitting on the FIRST slice where the candidate matches the query.
        for s in 0..NUM_SLICES {
            let b = slice_bucket(query_hash, s);
            let start = self.offsets[s][b] as usize;
            let end = self.offsets[s][b + 1] as usize;
            let bucket = &self.buckets[s][start..end];
            for &pos_u32 in bucket {
                let pos = pos_u32 as usize;
                let h = self.hashes[pos];
                let diff = query_hash ^ h;
                let dist = diff.count_ones();
                if dist > max_dist {
                    continue;
                }
                // Deduplicate across slices: skip if an earlier slice also had 0 diff.
                let mut seen_earlier = false;
                for prev in 0..s {
                    if ((diff >> SLICE_SHIFTS[prev]) & SLICE_MASKS[prev]) == 0 {
                        seen_earlier = true;
                        break;
                    }
                }
                if !seen_earlier {
                    visit(self.entry_indices[pos], dist);
                }
            }
        }
    }
}

struct StoredEntry {
    id: String,
    content_ratio: Option<f64>,
    source_ratio: Option<f64>,
}

fn normalized_ratio(width: Option<i64>, height: Option<i64>) -> Option<f64> {
    let (Some(w), Some(h)) = (width, height) else {
        return None;
    };
    if w <= 0 || h <= 0 {
        return None;
    }
    let hi = w.max(h) as f64;
    let lo = w.min(h) as f64;
    Some(hi / lo)
}

fn normalize_aspect(ratio: f64) -> f64 {
    if ratio > 0.0 {
        ratio.max(1.0 / ratio)
    } else {
        ratio
    }
}

/// Exact Hamming-radius-6 multi-index for photo deduplication.
pub struct PhotoHashIndex {
    entries: Vec<StoredEntry>,
    content_table: MihTable,
    source_table: MihTable,
}

impl PhotoHashIndex {
    pub fn new(entries: Vec<PhotoHashIndexEntry>) -> Self {
        let mut stored = Vec::with_capacity(entries.len());
        let mut content_items = Vec::with_capacity(entries.len());
        let mut source_items = Vec::new();

        for (idx, entry) in entries.into_iter().enumerate() {
            let idx_u32 = idx as u32;
            if let Some(h) = entry.perceptual_hash {
                content_items.push((h, idx_u32));
            }
            if let Some(h) = entry.source_hash {
                source_items.push((h, idx_u32));
            }
            stored.push(StoredEntry {
                id: entry.id,
                content_ratio: normalized_ratio(entry.width, entry.height),
                source_ratio: entry.source_aspect_ratio.map(normalize_aspect),
            });
        }

        Self {
            entries: stored,
            content_table: MihTable::build(content_items),
            source_table: MihTable::build(source_items),
        }
    }

    pub fn candidates(&self, query: &PhotoHashQuery) -> Vec<PhotoDedupCandidate> {
        let mut best: HashMap<(u32, PhotoMatchBasis), (PhotoMatchConfidence, u32)> = HashMap::new();
        let q_aspect = normalize_aspect(query.aspect_ratio);
        let q_source_aspect = query.source_aspect_ratio.map(normalize_aspect);

        let mut record = |entry_idx: u32,
                          basis: PhotoMatchBasis,
                          distance: u32,
                          lhs_ratio: Option<f64>,
                          rhs_ratio: Option<f64>| {
            let verdict = evaluate_photo_match(distance, lhs_ratio, rhs_ratio);
            if verdict.confidence == PhotoMatchConfidence::Rejected {
                return;
            }
            let key = (entry_idx, basis);
            match best.get_mut(&key) {
                None => {
                    best.insert(key, (verdict.confidence, distance));
                }
                Some((cur_conf, cur_dist)) => {
                    let better = (verdict.confidence == PhotoMatchConfidence::Strong
                        && *cur_conf == PhotoMatchConfidence::Possible)
                        || (verdict.confidence == *cur_conf && distance < *cur_dist);
                    if better {
                        *cur_conf = verdict.confidence;
                        *cur_dist = distance;
                    }
                }
            }
        };

        // Content basis: query.perceptual_hash and optional query.source_hash vs entry.perceptual_hash
        self.content_table.for_each_within(
            query.perceptual_hash,
            MAX_CANDIDATE_DISTANCE,
            |idx, dist| {
                let rhs_ratio = self.entries[idx as usize].content_ratio;
                record(
                    idx,
                    PhotoMatchBasis::Content,
                    dist,
                    Some(q_aspect),
                    rhs_ratio,
                );
            },
        );
        if let Some(q_src) = query.source_hash {
            self.content_table
                .for_each_within(q_src, MAX_CANDIDATE_DISTANCE, |idx, dist| {
                    let rhs_ratio = self.entries[idx as usize].content_ratio;
                    record(
                        idx,
                        PhotoMatchBasis::Content,
                        dist,
                        q_source_aspect,
                        rhs_ratio,
                    );
                });
        }

        // Source basis: optional query.source_hash and query.perceptual_hash vs entry.source_hash
        if let Some(q_src) = query.source_hash {
            self.source_table
                .for_each_within(q_src, MAX_CANDIDATE_DISTANCE, |idx, dist| {
                    let rhs_ratio = self.entries[idx as usize].source_ratio;
                    record(
                        idx,
                        PhotoMatchBasis::Source,
                        dist,
                        q_source_aspect,
                        rhs_ratio,
                    );
                });
        }
        self.source_table.for_each_within(
            query.perceptual_hash,
            MAX_CANDIDATE_DISTANCE,
            |idx, dist| {
                let rhs_ratio = self.entries[idx as usize].source_ratio;
                record(
                    idx,
                    PhotoMatchBasis::Source,
                    dist,
                    Some(q_aspect),
                    rhs_ratio,
                );
            },
        );

        // Merge duplicate `id` entries if the input list ever repeated an `id`,
        // matching Swift's `[CandidateKey(id, basis): DedupCandidate]` map.
        let mut by_id: HashMap<(&str, PhotoMatchBasis), (PhotoMatchConfidence, u32)> =
            HashMap::with_capacity(best.len());
        for ((idx, basis), (conf, dist)) in best {
            let id = self.entries[idx as usize].id.as_str();
            match by_id.get_mut(&(id, basis)) {
                None => {
                    by_id.insert((id, basis), (conf, dist));
                }
                Some((cur_conf, cur_dist)) => {
                    let better = (conf == PhotoMatchConfidence::Strong
                        && *cur_conf == PhotoMatchConfidence::Possible)
                        || (conf == *cur_conf && dist < *cur_dist);
                    if better {
                        *cur_conf = conf;
                        *cur_dist = dist;
                    }
                }
            }
        }

        let mut out: Vec<PhotoDedupCandidate> = by_id
            .into_iter()
            .map(
                |((id, basis), (confidence, distance))| PhotoDedupCandidate {
                    id: id.to_string(),
                    basis,
                    confidence,
                    distance,
                },
            )
            .collect();
        out.sort_by(|a, b| {
            let conf_rank = |c: PhotoMatchConfidence| match c {
                PhotoMatchConfidence::Strong => 0_u8,
                PhotoMatchConfidence::Possible => 1_u8,
                PhotoMatchConfidence::Rejected => 2_u8,
            };
            let basis_rank = |basis: PhotoMatchBasis| match basis {
                PhotoMatchBasis::Content => 0_u8,
                PhotoMatchBasis::Source => 1_u8,
            };
            conf_rank(a.confidence)
                .cmp(&conf_rank(b.confidence))
                .then_with(|| a.distance.cmp(&b.distance))
                .then_with(|| a.id.cmp(&b.id))
                .then_with(|| basis_rank(a.basis).cmp(&basis_rank(b.basis)))
        });
        out
    }

    pub fn candidates_batch(&self, queries: &[PhotoHashQuery]) -> Vec<Vec<PhotoDedupCandidate>> {
        queries.iter().map(|q| self.candidates(q)).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn brute_force_dct(rgba: &[u8]) -> u64 {
        let cos = &*COSINE_TABLE;
        let gray: Vec<f64> = rgba
            .as_chunks::<4>()
            .0
            .iter()
            .map(|px| {
                0.299 * f64::from(px[0]) + 0.587 * f64::from(px[1]) + 0.114 * f64::from(px[2])
            })
            .collect();
        let mut coeffs = Vec::with_capacity(64);
        for v in 0..8 {
            for u in 0..8 {
                let mut sum = 0.0;
                for y in 0..32 {
                    for x in 0..32 {
                        sum += gray[y * 32 + x] * cos[u][x] * cos[v][y];
                    }
                }
                coeffs.push(sum);
            }
        }
        let mut sorted = coeffs.clone();
        sorted.sort_by(f64::total_cmp);
        let median = (sorted[31] + sorted[32]) / 2.0;
        let mut hash = 0_u64;
        for (i, &c) in coeffs.iter().enumerate() {
            if c > median {
                hash |= 1_u64 << (63 - i);
            }
        }
        hash
    }

    #[test]
    fn dct_matches_rev1_golden_and_edge_images() {
        let mut rgba = vec![255_u8; 32 * 32 * 4];
        for y in 0..32 {
            for x in 0..32 {
                let idx = (y * 32 + x) * 4;
                rgba[idx] = ((x * 7 + y * 13) % 256) as u8;
                rgba[idx + 1] = ((x * 3 + y * 19 + 40) % 256) as u8;
                rgba[idx + 2] = ((x * 11 + y * 5 + 90) % 256) as u8;
            }
        }
        assert_eq!(
            perceptual_hash_rgba32(&rgba).unwrap(),
            brute_force_dct(&rgba)
        );

        // Sharp 32x32 step, solid white, and mirror-symmetric inputs must match
        // the rev-1 naive 4-loop summation order bit-for-bit.
        let mut step = vec![255_u8; 32 * 32 * 4];
        for y in 0..32 {
            for x in 0..16 {
                let idx = (y * 32 + x) * 4;
                step[idx] = 0;
                step[idx + 1] = 0;
                step[idx + 2] = 0;
            }
        }
        assert_eq!(
            perceptual_hash_rgba32(&step).unwrap(),
            brute_force_dct(&step)
        );

        let solid = vec![255_u8; 32 * 32 * 4];
        assert_eq!(
            perceptual_hash_rgba32(&solid).unwrap(),
            brute_force_dct(&solid)
        );
    }

    #[test]
    fn mih_index_matches_brute_force_exactly() {
        let mut state = 0x1234_5678_9abc_def0_u64;
        let mut next = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };

        let mut entries = Vec::new();
        for i in 0..500 {
            entries.push(PhotoHashIndexEntry {
                id: format!("IMG-{i:04}"),
                perceptual_hash: Some(next()),
                source_hash: if i % 3 == 0 { Some(next()) } else { None },
                source_aspect_ratio: Some(1.33),
                width: Some(4000),
                height: Some(3000),
            });
        }
        let index = PhotoHashIndex::new(entries.clone());

        let brute_force = |query: &PhotoHashQuery| -> Vec<PhotoDedupCandidate> {
            let mut best: HashMap<(String, PhotoMatchBasis), (PhotoMatchConfidence, u32)> =
                HashMap::new();
            let q_aspect = normalize_aspect(query.aspect_ratio);
            let q_source_aspect = query.source_aspect_ratio.map(normalize_aspect);
            let mut consider = |id: &str,
                                basis: PhotoMatchBasis,
                                h1: u64,
                                h2: u64,
                                lhs_ratio: Option<f64>,
                                rhs_ratio: Option<f64>| {
                let dist = (h1 ^ h2).count_ones();
                if dist > MAX_CANDIDATE_DISTANCE {
                    return;
                }
                let verdict = evaluate_photo_match(dist, lhs_ratio, rhs_ratio);
                if verdict.confidence == PhotoMatchConfidence::Rejected {
                    return;
                }
                let key = (id.to_string(), basis);
                match best.get_mut(&key) {
                    None => {
                        best.insert(key, (verdict.confidence, dist));
                    }
                    Some((cur_conf, cur_dist)) => {
                        let better = (verdict.confidence == PhotoMatchConfidence::Strong
                            && *cur_conf == PhotoMatchConfidence::Possible)
                            || (verdict.confidence == *cur_conf && dist < *cur_dist);
                        if better {
                            *cur_conf = verdict.confidence;
                            *cur_dist = dist;
                        }
                    }
                }
            };

            for entry in &entries {
                let content_ratio = normalized_ratio(entry.width, entry.height);
                let source_ratio = entry.source_aspect_ratio.map(normalize_aspect);
                if let Some(eh) = entry.perceptual_hash {
                    consider(
                        &entry.id,
                        PhotoMatchBasis::Content,
                        query.perceptual_hash,
                        eh,
                        Some(q_aspect),
                        content_ratio,
                    );
                    if let Some(qh) = query.source_hash {
                        consider(
                            &entry.id,
                            PhotoMatchBasis::Content,
                            qh,
                            eh,
                            q_source_aspect,
                            content_ratio,
                        );
                    }
                }
                if let Some(es) = entry.source_hash {
                    if let Some(qh) = query.source_hash {
                        consider(
                            &entry.id,
                            PhotoMatchBasis::Source,
                            qh,
                            es,
                            q_source_aspect,
                            source_ratio,
                        );
                    }
                    consider(
                        &entry.id,
                        PhotoMatchBasis::Source,
                        query.perceptual_hash,
                        es,
                        Some(q_aspect),
                        source_ratio,
                    );
                }
            }

            let mut out: Vec<PhotoDedupCandidate> = best
                .into_iter()
                .map(
                    |((id, basis), (confidence, distance))| PhotoDedupCandidate {
                        id,
                        confidence,
                        distance,
                        basis,
                    },
                )
                .collect();
            out.sort_by(|a, b| {
                a.distance
                    .cmp(&b.distance)
                    .then_with(|| a.id.cmp(&b.id))
                    .then_with(|| (a.basis as u8).cmp(&(b.basis as u8)))
            });
            out
        };

        let normalize = |mut v: Vec<PhotoDedupCandidate>| {
            v.sort_by(|a, b| {
                a.distance
                    .cmp(&b.distance)
                    .then_with(|| a.id.cmp(&b.id))
                    .then_with(|| (a.basis as u8).cmp(&(b.basis as u8)))
            });
            v
        };

        // Plant near matches at distances 0..=7 across arbitrary bit positions,
        // exercising both content-only and four-route (content + source) queries.
        for dist in 0..=7_u32 {
            let base_content = entries[42].perceptual_hash.unwrap();
            let base_source = entries[42].source_hash.unwrap();
            let mut mask = 0_u64;
            for k in 0..dist {
                mask |= 1_u64 << ((k * 9 + 3) % 64);
            }
            for query in [
                PhotoHashQuery {
                    perceptual_hash: base_content ^ mask,
                    aspect_ratio: 4.0 / 3.0,
                    source_hash: None,
                    source_aspect_ratio: None,
                },
                PhotoHashQuery {
                    perceptual_hash: base_content ^ mask,
                    aspect_ratio: 4.0 / 3.0,
                    source_hash: Some(base_source ^ mask),
                    source_aspect_ratio: Some(1.33),
                },
                PhotoHashQuery {
                    perceptual_hash: base_source ^ mask,
                    aspect_ratio: 4.0 / 3.0,
                    source_hash: Some(base_content ^ mask),
                    source_aspect_ratio: Some(1.33),
                },
            ] {
                let got = normalize(index.candidates(&query));
                let expected = brute_force(&query);
                assert_eq!(got, expected, "mismatch at dist={dist}");
                if dist <= MAX_CANDIDATE_DISTANCE {
                    assert!(
                        got.iter().any(|c| c.id == "IMG-0042" && c.distance == dist),
                        "missed distance {dist}"
                    );
                } else {
                    assert!(
                        !got.iter().any(|c| c.id == "IMG-0042"),
                        "unexpected hit at distance {dist}"
                    );
                }
            }
        }
    }
}
