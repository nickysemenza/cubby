//! Unified Worker image & capture inspection (`cubby-media`, `codecs` feature).
//!
//! Consolidates:
//! - Magic-byte format sniffing and zero-pixel header dimension parsing
//!   (PNG, JPEG, GIF, WebP, AVIF, HEIC/HEIF, PDF), replacing `image-dimensions`.
//! - Bounded pixel render verification via [`crate::render_probe`].
//! - Embedded EXIF/GPS/camera/orientation extraction across JPEG, PNG, WebP,
//!   and HEIC/HEIF (ISOBMFF) containers.
//! - Conservative blank-page detection for browser PNG captures.
//!
//! Taking the raw byte slice once across the WASM boundary avoids repeated
//! copies of multi-megabyte uploads.

use std::collections::HashMap;
use std::io::Cursor;

use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

const PDF_CONTENT_TYPE: &str = "application/pdf";
const MAX_METADATA_READ_BYTES: usize = 4 * 1024 * 1024;
const BLANK_CAPTURE_MAX_BYTES: usize = 512 * 1024;
const MAX_DECODED_PNG_BYTES: u64 = 64 * 1024 * 1024;
const BLANK_PNG_INK_SHARE: f64 = 0.005;
const BLANK_PNG_CHANNEL_TOLERANCE: u8 = 16;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(from_wasm_abi))]
pub struct WInspectImageOptions {
    #[serde(default)]
    pub declared_content_type: Option<String>,
    #[serde(default)]
    pub read_dimensions: bool,
    #[serde(default)]
    pub probe_render: bool,
    #[serde(default)]
    pub extract_metadata: bool,
    #[serde(default)]
    pub check_blank_capture: bool,
    /// Upper bound in UTC epoch milliseconds for EXIF `DateTimeOriginal`
    /// (`Date.now() + CLIENT_CLOCK_SKEW_MS`). `None` skips the future-date clamp.
    #[serde(default)]
    pub max_captured_at_ms: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WImageCaptureLocation {
    pub lat: f64,
    pub lng: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub altitude: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WImageSightingCamera {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub make: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lens: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub software: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WImageEmbeddedMetadata {
    pub captured_at_ms: Option<f64>,
    pub captured_at_offset_minutes: Option<i32>,
    pub location: Option<WImageCaptureLocation>,
    pub camera: Option<WImageSightingCamera>,
    pub orientation: Option<u16>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "wasm", derive(Tsify), tsify(into_wasm_abi))]
pub struct WImageInspection {
    pub signature_content_type: Option<String>,
    pub detected_content_type: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// `"decoded"`, `"unchecked"`, or `"failed"` when `probe_render` was requested.
    pub render_status: Option<String>,
    pub render_failure: Option<String>,
    pub metadata: Option<WImageEmbeddedMetadata>,
    /// `"blank"`, `"content"`, or `"unknown"` when `check_blank_capture` was requested.
    pub capture_content: Option<String>,
}

/// Inspect image or PDF bytes in one WASM crossing: magic-byte format sniffing,
/// header dimensions, bounded pixel render verification, EXIF/GPS metadata, and
/// blank-capture detection.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn inspect_image_bytes(bytes: &[u8], options: WInspectImageOptions) -> WImageInspection {
    let signature = signature_content_type(bytes);
    let mut detected = signature.map(str::to_owned);
    let mut width = None;
    let mut height = None;

    if options.read_dimensions
        && let Some(mime) = signature
        && let Some((dims_type, w, h)) = read_dimensions(bytes, mime)
    {
        width = Some(w);
        height = Some(h);
        detected = Some(dims_type.to_owned());
    }

    let (render_status, render_failure) = if options.probe_render {
        if signature == Some(PDF_CONTENT_TYPE) {
            (Some("decoded".to_owned()), None)
        } else {
            match crate::render_probe::probe_image_render(bytes) {
                Ok(status) => (Some(status), None),
                Err(reason) => (Some("failed".to_owned()), Some(reason)),
            }
        }
    } else {
        (None, None)
    };

    let effective_type = options
        .declared_content_type
        .as_deref()
        .map(normalize_mime)
        .filter(|s| !s.is_empty())
        .or_else(|| signature.map(str::to_owned));

    let metadata = if options.extract_metadata {
        effective_type
            .as_deref()
            .and_then(|mime| extract_image_metadata_inner(bytes, mime, options.max_captured_at_ms))
    } else {
        None
    };

    let capture_content = if options.check_blank_capture {
        let mime = effective_type.as_deref().unwrap_or("");
        Some(capture_content_inner(bytes, mime).to_owned())
    } else {
        None
    };

    WImageInspection {
        signature_content_type: signature.map(str::to_owned),
        detected_content_type: detected,
        width,
        height,
        render_status,
        render_failure,
        metadata,
        capture_content,
    }
}

fn normalize_mime(raw: &str) -> String {
    raw.split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

// ---------------------------------------------------------------------------
// Magic-byte sniffing & zero-pixel header dimensions
// ---------------------------------------------------------------------------

fn read_be_u16(bytes: &[u8], offset: usize) -> Option<u16> {
    bytes
        .get(offset..offset.checked_add(2)?)?
        .as_array()
        .copied()
        .map(u16::from_be_bytes)
}

fn read_le_u16(bytes: &[u8], offset: usize) -> Option<u16> {
    bytes
        .get(offset..offset.checked_add(2)?)?
        .as_array()
        .copied()
        .map(u16::from_le_bytes)
}

fn read_be_u32(bytes: &[u8], offset: usize) -> Option<u32> {
    bytes
        .get(offset..offset.checked_add(4)?)?
        .as_array()
        .copied()
        .map(u32::from_be_bytes)
}

fn read_le_u32(bytes: &[u8], offset: usize) -> Option<u32> {
    bytes
        .get(offset..offset.checked_add(4)?)?
        .as_array()
        .copied()
        .map(u32::from_le_bytes)
}

fn read_le_u24(bytes: &[u8], offset: usize) -> Option<u32> {
    let &[b0, b1, b2] = bytes.get(offset..offset.checked_add(3)?)?.as_array()?;
    Some(u32::from_le_bytes([b0, b1, b2, 0]))
}

fn is_avif_brand(brand: &[u8]) -> bool {
    matches!(
        brand.to_ascii_lowercase().as_slice(),
        b"avif" | b"avis" | b"avio"
    )
}

fn is_heic_brand(brand: &[u8]) -> bool {
    matches!(
        brand.to_ascii_lowercase().as_slice(),
        b"heic" | b"heix" | b"hevc" | b"heim" | b"heis"
    )
}

fn is_heif_brand(brand: &[u8]) -> bool {
    matches!(brand.to_ascii_lowercase().as_slice(), b"mif1" | b"msf1")
}

fn iso_base_media_content_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() < 12 || bytes.get(4..8) != Some(b"ftyp") {
        return None;
    }
    let major = bytes.get(8..12)?;
    let ftyp_size = (read_be_u32(bytes, 0)? as usize).min(bytes.len());
    let mut has_avif_compat = false;
    let mut has_heic_compat = false;
    if let Some(compat_bytes) = bytes.get(16..ftyp_size) {
        for compat in compat_bytes.as_chunks::<4>().0 {
            if is_avif_brand(compat) {
                has_avif_compat = true;
            } else if is_heic_brand(compat) {
                has_heic_compat = true;
            }
        }
    }
    if is_avif_brand(major) || has_avif_compat {
        return Some("image/avif");
    }
    if is_heic_brand(major) {
        return Some("image/heic");
    }
    if is_heif_brand(major) {
        return Some(if has_heic_compat {
            "image/heic"
        } else {
            "image/heif"
        });
    }
    None
}

pub fn signature_content_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        return Some("image/webp");
    }
    if bytes.starts_with(b"%PDF-") {
        return Some(PDF_CONTENT_TYPE);
    }
    iso_base_media_content_type(bytes)
}

fn read_dimensions(bytes: &[u8], mime: &'static str) -> Option<(&'static str, u32, u32)> {
    match mime {
        "image/png" => read_png_dimensions(bytes).map(|(w, h)| ("image/png", w, h)),
        "image/gif" => read_gif_dimensions(bytes).map(|(w, h)| ("image/gif", w, h)),
        "image/jpeg" => read_jpeg_dimensions(bytes).map(|(w, h)| ("image/jpeg", w, h)),
        "image/webp" => read_webp_dimensions(bytes).map(|(w, h)| ("image/webp", w, h)),
        mime @ ("image/avif" | "image/heic" | "image/heif") => {
            read_isobmff_dimensions(bytes).map(|(w, h)| (mime, w, h))
        }
        _ => None,
    }
}

fn read_png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24
        || bytes.get(0..8) != Some(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    {
        return None;
    }
    // Standard PNG puts IHDR at offset 12; Apple CgBI-crushed PNGs prepend a
    // 16-byte CgBI chunk (4 len + 4 tag + 4 data + 4 CRC), placing IHDR at 28.
    let ihdr_offset: usize = if bytes.get(12..16) == Some(b"CgBI") {
        28
    } else {
        12
    };
    if bytes.get(ihdr_offset..ihdr_offset.checked_add(4)?) != Some(b"IHDR") {
        return None;
    }
    let width = read_be_u32(bytes, ihdr_offset.checked_add(4)?)?;
    let height = read_be_u32(bytes, ihdr_offset.checked_add(8)?)?;
    if width == 0 || height == 0 {
        return None;
    }
    Some((width, height))
}

fn read_gif_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let width = u32::from(read_le_u16(bytes, 6)?);
    let height = u32::from(read_le_u16(bytes, 8)?);
    if width == 0 || height == 0 {
        return None;
    }
    Some((width, height))
}

pub(crate) fn jpeg_header_segments(bytes: &[u8]) -> impl Iterator<Item = (u8, &[u8])> {
    let mut remaining = bytes.strip_prefix(b"\xff\xd8").unwrap_or_default();
    std::iter::from_fn(move || {
        loop {
            let marker_start = remaining.iter().position(|&byte| byte == 0xFF)?;
            remaining = &remaining[marker_start..];
            let marker_offset = remaining.iter().position(|&byte| byte != 0xFF)?;
            let marker = remaining[marker_offset];
            remaining = &remaining[marker_offset + 1..];
            // Standalone markers with no payload.
            if marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
                continue;
            }
            if marker == 0xD9 || marker == 0xDA {
                return None;
            }
            let length = usize::from(read_be_u16(remaining, 0)?);
            let payload = remaining.get(2..length)?;
            remaining = &remaining[length..];
            return Some((marker, payload));
        }
    })
}

fn read_jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    for (marker, payload) in jpeg_header_segments(bytes) {
        // SOF0–SOF15, excluding DHT (0xC4), JPG (0xC8), DAC (0xCC).
        // SOF payload starts with precision, height, and width.
        if (0xC0..=0xCF).contains(&marker) && !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
            let height = u32::from(read_be_u16(payload, 1)?);
            let width = u32::from(read_be_u16(payload, 3)?);
            return (width > 0 && height > 0).then_some((width, height));
        }
    }
    None
}

fn read_webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 16 {
        return None;
    }
    let chunk = bytes.get(12..16)?;
    match chunk {
        b"VP8X" => {
            // 12..16: "VP8X", 16..20: chunk size, 20..24: flags, 24..27: width-1, 27..30: height-1
            let w = read_le_u24(bytes, 24)? + 1;
            let h = read_le_u24(bytes, 27)? + 1;
            Some((w, h))
        }
        b"VP8 " => {
            // Chunk payload starts at 20. Frame tag is 3 bytes, sync code 9D 01 2A at 23..26.
            if bytes.get(23..26) != Some(&[0x9D, 0x01, 0x2A]) {
                return None;
            }
            let w = u32::from(read_le_u16(bytes, 26)? & 0x3FFF);
            let h = u32::from(read_le_u16(bytes, 28)? & 0x3FFF);
            if w == 0 || h == 0 {
                return None;
            }
            Some((w, h))
        }
        b"VP8L" => {
            // Chunk payload starts at 20: signature byte 0x2F, followed by 32-bit LE packed dims.
            if *bytes.get(20)? != 0x2F {
                return None;
            }
            let bits = read_le_u32(bytes, 21)?;
            let w = (bits & 0x3FFF) + 1;
            let h = ((bits >> 14) & 0x3FFF) + 1;
            Some((w, h))
        }
        _ => None,
    }
}

#[derive(Clone, Copy)]
struct IsobmffBox {
    kind: [u8; 4],
    payload_start: usize,
    end: usize,
}

fn read_boxes(bytes: &[u8], start: usize, end: usize) -> Vec<IsobmffBox> {
    let mut boxes = Vec::new();
    let mut offset = start;
    while offset + 8 <= end {
        let Some(size32) = read_be_u32(bytes, offset) else {
            break;
        };
        let Some(&kind) = bytes.get(offset + 4..offset + 8).and_then(<[u8]>::as_array) else {
            break;
        };
        let (header_size, size) = if size32 == 1 {
            if offset + 16 > end {
                break;
            }
            let Some(hi) = read_be_u32(bytes, offset + 8) else {
                break;
            };
            let Some(lo) = read_be_u32(bytes, offset + 12) else {
                break;
            };
            let size64 = (u64::from(hi) << 32) | u64::from(lo);
            let Ok(sz) = usize::try_from(size64) else {
                break;
            };
            (16, sz)
        } else if size32 == 0 {
            (8, end - offset)
        } else {
            (8, size32 as usize)
        };
        if size < header_size || offset.checked_add(size).is_none_or(|e| e > end) {
            break;
        }
        boxes.push(IsobmffBox {
            kind,
            payload_start: offset + header_size,
            end: offset + size,
        });
        offset += size;
    }
    boxes
}

/// Read dimensions for AVIF / HEIC / HEIF from `meta -> iprp -> ipco -> ispe`
/// (with `pitm` + `ipma` primary-item property selection and `irot` rotation).
fn read_isobmff_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let top = read_boxes(bytes, 0, bytes.len());
    let meta = top.into_iter().find(|b| &b.kind == b"meta")?;
    if meta.payload_start + 4 > meta.end {
        return None;
    }
    let meta_children = read_boxes(bytes, meta.payload_start + 4, meta.end);
    let iprp = meta_children.iter().find(|b| &b.kind == b"iprp")?;
    let iprp_children = read_boxes(bytes, iprp.payload_start, iprp.end);
    let ipco = iprp_children.iter().find(|b| &b.kind == b"ipco")?;
    let prop_boxes = read_boxes(bytes, ipco.payload_start, ipco.end);

    // Primary item ID (optional `pitm` FullBox).
    let primary_item_id: Option<u32> =
        meta_children
            .iter()
            .find(|b| &b.kind == b"pitm")
            .and_then(|pitm| {
                let version = *bytes.get(pitm.payload_start)?;
                if version == 0 {
                    read_be_u16(bytes, pitm.payload_start + 4).map(u32::from)
                } else {
                    read_be_u32(bytes, pitm.payload_start + 4)
                }
            });

    // If we have `pitm` and `ipma`, resolve exact property indices (1-based) for the primary item.
    let mut selected_ispe: Option<(u32, u32)> = None;
    let mut rotate_90 = false;
    if let Some(pid) = primary_item_id {
        for ipma in iprp_children.iter().filter(|b| &b.kind == b"ipma") {
            if let Some(indices) = read_ipma_indices(bytes, *ipma, pid) {
                for idx in indices {
                    if idx == 0 || idx > prop_boxes.len() {
                        continue;
                    }
                    let prop = prop_boxes[idx - 1];
                    if &prop.kind == b"ispe"
                        && let Some(dims) = read_ispe(bytes, prop)
                    {
                        selected_ispe = Some(dims);
                    } else if &prop.kind == b"irot"
                        && let Some(&angle) = bytes.get(prop.payload_start)
                        && matches!(angle & 0x03, 1 | 3)
                    {
                        rotate_90 = !rotate_90;
                    }
                }
            }
        }
    }

    if let Some((w, h)) = selected_ispe {
        return Some(if rotate_90 { (h, w) } else { (w, h) });
    }

    // Fallback: pick the largest `ispe` box (matches `image-dimensions` fallback).
    let mut best: Option<(u32, u32)> = None;
    for prop in &prop_boxes {
        if &prop.kind == b"ispe"
            && let Some((w, h)) = read_ispe(bytes, *prop)
        {
            let area = u64::from(w) * u64::from(h);
            let best_area = best.map_or_default(|(bw, bh)| u64::from(bw) * u64::from(bh));
            if area > best_area {
                best = Some((w, h));
            }
        }
    }
    best
}

fn read_ispe(bytes: &[u8], ispe: IsobmffBox) -> Option<(u32, u32)> {
    if ispe.payload_start + 12 > ispe.end {
        return None;
    }
    let w = read_be_u32(bytes, ispe.payload_start + 4)?;
    let h = read_be_u32(bytes, ispe.payload_start + 8)?;
    if w == 0 || h == 0 {
        return None;
    }
    Some((w, h))
}

fn read_ipma_indices(bytes: &[u8], ipma: IsobmffBox, target_item_id: u32) -> Option<Vec<usize>> {
    let mut cur = bytes.get(ipma.payload_start..ipma.end)?;
    let &[version, _, _, flags, c0, c1, c2, c3] = cur.split_off(..8)?.as_array()?;
    let large_index = (flags & 1) != 0;
    let entry_count = u32::from_be_bytes([c0, c1, c2, c3]) as usize;
    let assoc_size = if large_index { 2 } else { 1 };
    for _ in 0..entry_count {
        let item_id = if version < 1 {
            let Some(&raw) = cur.split_off(..2).and_then(<[u8]>::as_array) else {
                break;
            };
            u32::from(u16::from_be_bytes(raw))
        } else {
            let Some(&raw) = cur.split_off(..4).and_then(<[u8]>::as_array) else {
                break;
            };
            u32::from_be_bytes(raw)
        };
        let Some(&assoc_count) = cur.split_off_first() else {
            break;
        };
        let assoc_bytes = usize::from(assoc_count).checked_mul(assoc_size)?;
        let Some(assoc_slice) = cur.split_off(..assoc_bytes) else {
            break;
        };
        if item_id == target_item_id {
            let indices = if large_index {
                assoc_slice
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|&raw| usize::from(u16::from_be_bytes(raw) & 0x7FFF))
                    .collect()
            } else {
                assoc_slice
                    .iter()
                    .map(|&raw| usize::from(raw & 0x7F))
                    .collect()
            };
            return Some(indices);
        }
    }
    None
}

// ---------------------------------------------------------------------------
// EXIF / GPS metadata extraction
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum ByteOrder {
    Le,
    Be,
}

struct TiffContext<'a> {
    bytes: &'a [u8],
    order: ByteOrder,
    tiff_start: usize,
}

#[derive(Clone, Copy)]
struct IfdEntry {
    field_type: u16,
    count: u32,
    value_offset: usize,
}

fn tiff_type_size(field_type: u16) -> usize {
    match field_type {
        1 | 2 | 6 | 7 => 1,
        3 | 8 => 2,
        4 | 9 | 11 => 4,
        5 | 10 | 12 => 8,
        _ => 0,
    }
}

impl<'a> TiffContext<'a> {
    fn read_u16(&self, offset: usize) -> Option<u16> {
        let &arr = self.bytes.get(offset..offset.checked_add(2)?)?.as_array()?;
        Some(match self.order {
            ByteOrder::Le => u16::from_le_bytes(arr),
            ByteOrder::Be => u16::from_be_bytes(arr),
        })
    }

    fn read_u32(&self, offset: usize) -> Option<u32> {
        let &arr = self.bytes.get(offset..offset.checked_add(4)?)?.as_array()?;
        Some(match self.order {
            ByteOrder::Le => u32::from_le_bytes(arr),
            ByteOrder::Be => u32::from_be_bytes(arr),
        })
    }

    fn read_i32(&self, offset: usize) -> Option<i32> {
        let &arr = self.bytes.get(offset..offset.checked_add(4)?)?.as_array()?;
        Some(match self.order {
            ByteOrder::Le => i32::from_le_bytes(arr),
            ByteOrder::Be => i32::from_be_bytes(arr),
        })
    }

    fn read_ifd(&self, ifd_offset: usize) -> HashMap<u16, IfdEntry> {
        let mut entries = HashMap::new();
        let Some(absolute) = self.tiff_start.checked_add(ifd_offset) else {
            return entries;
        };
        let Some(entry_count) = self.read_u16(absolute) else {
            return entries;
        };
        for idx in 0..usize::from(entry_count) {
            let Some(entry_offset) = absolute.checked_add(2 + idx * 12) else {
                break;
            };
            if entry_offset + 12 > self.bytes.len() {
                break;
            }
            let (Some(tag), Some(field_type), Some(count)) = (
                self.read_u16(entry_offset),
                self.read_u16(entry_offset + 2),
                self.read_u32(entry_offset + 4),
            ) else {
                break;
            };
            let size = tiff_type_size(field_type).saturating_mul(count as usize);
            let value_offset = if size > 0 && size <= 4 {
                entry_offset + 8
            } else {
                let Some(rel) = self.read_u32(entry_offset + 8) else {
                    continue;
                };
                let Some(abs) = self.tiff_start.checked_add(rel as usize) else {
                    continue;
                };
                abs
            };
            entries.insert(
                tag,
                IfdEntry {
                    field_type,
                    count,
                    value_offset,
                },
            );
        }
        entries
    }

    fn read_ascii(&self, entry: Option<&IfdEntry>) -> Option<String> {
        let entry = entry?;
        if entry.field_type != 2 {
            return None;
        }
        let end = entry.value_offset.checked_add(entry.count as usize)?;
        let raw = self.bytes.get(entry.value_offset..end)?;
        // Decode as ASCII/lossy Latin-1, stripping trailing NULs and trimming whitespace.
        let s: String = raw.iter().map(|&b| char::from(b)).collect();
        let trimmed = s.trim_end_matches('\0').trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_owned())
        }
    }

    fn read_short(&self, entry: Option<&IfdEntry>) -> Option<u16> {
        let entry = entry?;
        if entry.field_type != 3 && entry.field_type != 8 {
            return None;
        }
        self.read_u16(entry.value_offset)
    }

    fn read_byte(&self, entry: Option<&IfdEntry>) -> Option<u8> {
        let entry = entry?;
        self.bytes.get(entry.value_offset).copied()
    }

    fn read_long(&self, entry: Option<&IfdEntry>) -> Option<usize> {
        let entry = entry?;
        if entry.field_type == 3 || entry.field_type == 8 {
            return self.read_short(Some(entry)).map(usize::from);
        }
        if entry.field_type != 4 && entry.field_type != 9 {
            return None;
        }
        self.read_u32(entry.value_offset).map(|v| v as usize)
    }

    fn read_rational(&self, entry: Option<&IfdEntry>, index: u32) -> Option<f64> {
        let entry = entry?;
        if (entry.field_type != 5 && entry.field_type != 10) || index >= entry.count {
            return None;
        }
        let base = entry.value_offset.checked_add((index as usize) * 8)?;
        let (num, den) = if entry.field_type == 10 {
            (
                f64::from(self.read_i32(base)?),
                f64::from(self.read_i32(base + 4)?),
            )
        } else {
            (
                f64::from(self.read_u32(base)?),
                f64::from(self.read_u32(base + 4)?),
            )
        };
        if den == 0.0 {
            return None;
        }
        Some(num / den)
    }
}

const TAG_MAKE: u16 = 0x010F;
const TAG_MODEL: u16 = 0x0110;
const TAG_ORIENTATION: u16 = 0x0112;
const TAG_SOFTWARE: u16 = 0x0131;
const TAG_EXIF_IFD: u16 = 0x8769;
const TAG_GPS_IFD: u16 = 0x8825;
const TAG_DATE_TIME_ORIGINAL: u16 = 0x9003;
const TAG_OFFSET_TIME_ORIGINAL: u16 = 0x9011;
const TAG_LENS_MODEL: u16 = 0xA434;
const TAG_GPS_LAT_REF: u16 = 1;
const TAG_GPS_LAT: u16 = 2;
const TAG_GPS_LNG_REF: u16 = 3;
const TAG_GPS_LNG: u16 = 4;
const TAG_GPS_ALT_REF: u16 = 5;
const TAG_GPS_ALT: u16 = 6;

/// Days since 1970-01-01 using Howard Hinnant's civil-calendar algorithm.
/// Matches `Date.UTC(year, month - 1, day, ...)` for valid civil dates.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn parse_two_digits(s: &str) -> Option<i64> {
    if s.len() != 2 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

fn parse_four_digits(s: &str) -> Option<i64> {
    if s.len() != 4 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

fn parse_exif_datetime(
    dt: &str,
    offset: Option<&str>,
    max_captured_at_ms: Option<f64>,
) -> Option<(f64, Option<i32>)> {
    if dt.len() != 19 {
        return None;
    }
    let b = dt.as_bytes();
    if b[4] != b':' || b[7] != b':' || b[10] != b' ' || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let year = parse_four_digits(&dt[0..4])?;
    let month = parse_two_digits(&dt[5..7])?;
    let day = parse_two_digits(&dt[8..10])?;
    let hour = parse_two_digits(&dt[11..13])?;
    let minute = parse_two_digits(&dt[14..16])?;
    let second = parse_two_digits(&dt[17..19])?;
    let last_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        _ => return None,
    };
    if year == 0 || !(1..=last_day).contains(&day) || hour > 23 || minute > 59 || second > 59 {
        return None;
    }

    let offset_minutes = if let Some(o) = offset {
        if o.len() != 6 {
            return None;
        }
        let ob = o.as_bytes();
        if (ob[0] != b'+' && ob[0] != b'-') || ob[3] != b':' {
            return None;
        }
        let oh = parse_two_digits(&o[1..3])? as i32;
        let om = parse_two_digits(&o[4..6])? as i32;
        if oh > 23 || om > 59 {
            return None;
        }
        let sign = if ob[0] == b'-' { -1 } else { 1 };
        Some(sign * (oh * 60 + om))
    } else {
        None
    };

    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + hour * 3600 + minute * 60 + second
        - i64::from(offset_minutes.unwrap_or(0)) * 60;
    let utc_ms = (secs as f64) * 1000.0;
    if let Some(max_ms) = max_captured_at_ms
        && utc_ms > max_ms
    {
        return None;
    }
    Some((utc_ms, offset_minutes))
}

fn read_gps_coordinate(
    ctx: &TiffContext<'_>,
    gps: &HashMap<u16, IfdEntry>,
    value_tag: u16,
    ref_tag: u16,
    positive_ref: &str,
) -> Option<f64> {
    let entry = gps.get(&value_tag)?;
    let degrees = ctx.read_rational(Some(entry), 0)?;
    let minutes = ctx.read_rational(Some(entry), 1).unwrap_or(0.0);
    let seconds = ctx.read_rational(Some(entry), 2).unwrap_or(0.0);
    let magnitude = degrees + minutes / 60.0 + seconds / 3600.0;
    let ref_val = ctx.read_ascii(gps.get(&ref_tag));
    if ref_val
        .as_deref()
        .is_some_and(|r| !r.eq_ignore_ascii_case(positive_ref))
    {
        Some(-magnitude)
    } else {
        Some(magnitude)
    }
}

fn parse_tiff(
    bytes: &[u8],
    tiff_start: usize,
    max_captured_at_ms: Option<f64>,
) -> Option<WImageEmbeddedMetadata> {
    if tiff_start.checked_add(8).is_none_or(|e| e > bytes.len()) {
        return None;
    }
    let order = match bytes.get(tiff_start..tiff_start.checked_add(2)?)? {
        b"II" => ByteOrder::Le,
        b"MM" => ByteOrder::Be,
        _ => return None,
    };
    let ctx = TiffContext {
        bytes,
        order,
        tiff_start,
    };
    if ctx.read_u16(tiff_start.checked_add(2)?)? != 42 {
        return None;
    }
    let ifd0_offset = ctx.read_u32(tiff_start.checked_add(4)?)? as usize;
    let ifd0 = ctx.read_ifd(ifd0_offset);

    let make = ctx.read_ascii(ifd0.get(&TAG_MAKE));
    let model = ctx.read_ascii(ifd0.get(&TAG_MODEL));
    let software = ctx.read_ascii(ifd0.get(&TAG_SOFTWARE));
    let orientation = ctx.read_short(ifd0.get(&TAG_ORIENTATION));

    let (captured_at_ms, captured_at_offset_minutes, lens) =
        if let Some(ptr) = ctx.read_long(ifd0.get(&TAG_EXIF_IFD)) {
            let exif_ifd = ctx.read_ifd(ptr);
            let dt = ctx.read_ascii(exif_ifd.get(&TAG_DATE_TIME_ORIGINAL));
            let offset = ctx.read_ascii(exif_ifd.get(&TAG_OFFSET_TIME_ORIGINAL));
            let lens = ctx.read_ascii(exif_ifd.get(&TAG_LENS_MODEL));
            let parsed = dt
                .as_deref()
                .and_then(|s| parse_exif_datetime(s, offset.as_deref(), max_captured_at_ms));
            (parsed.map(|p| p.0), parsed.and_then(|p| p.1), lens)
        } else {
            (None, None, None)
        };

    let location = ctx.read_long(ifd0.get(&TAG_GPS_IFD)).and_then(|ptr| {
        let gps_ifd = ctx.read_ifd(ptr);
        let lat = read_gps_coordinate(&ctx, &gps_ifd, TAG_GPS_LAT, TAG_GPS_LAT_REF, "N")?;
        let lng = read_gps_coordinate(&ctx, &gps_ifd, TAG_GPS_LNG, TAG_GPS_LNG_REF, "E")?;
        let alt_ref = ctx.read_byte(gps_ifd.get(&TAG_GPS_ALT_REF));
        let altitude = ctx
            .read_rational(gps_ifd.get(&TAG_GPS_ALT), 0)
            .map(|mag| if alt_ref == Some(1) { -mag } else { mag });
        Some(WImageCaptureLocation { lat, lng, altitude })
    });

    let camera = if make.is_some() || model.is_some() || lens.is_some() || software.is_some() {
        Some(WImageSightingCamera {
            make,
            model,
            lens,
            software,
        })
    } else {
        None
    };

    Some(WImageEmbeddedMetadata {
        captured_at_ms,
        captured_at_offset_minutes,
        location,
        camera,
        orientation,
    })
}

fn jpeg_exif(bytes: &[u8]) -> Option<&[u8]> {
    jpeg_header_segments(bytes)
        .filter(|&(marker, _)| marker == 0xE1)
        .find_map(|(_, payload)| payload.strip_prefix(b"Exif\0\0"))
}

fn png_exif(bytes: &[u8]) -> Option<&[u8]> {
    if bytes.len() < 8 || bytes.get(0..8) != Some(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    {
        return None;
    }
    let mut offset = 8_usize;
    while offset.checked_add(8).is_some_and(|e| e <= bytes.len()) {
        let length = read_be_u32(bytes, offset)? as usize;
        let kind = bytes.get(offset + 4..offset + 8)?;
        let data_start = offset + 8;
        let data_end = data_start.checked_add(length)?;
        let next = data_end.checked_add(4)?;
        if kind == b"IEND" || next > bytes.len() {
            break;
        }
        if kind == b"eXIf" {
            return bytes.get(data_start..data_end);
        }
        offset = next;
    }
    None
}

fn find_tiff_start_in_webp(bytes: &[u8]) -> Option<usize> {
    if bytes.len() < 12 || bytes.get(0..4) != Some(b"RIFF") || bytes.get(8..12) != Some(b"WEBP") {
        return None;
    }
    let mut offset = 12_usize;
    while offset.checked_add(8).is_some_and(|e| e <= bytes.len()) {
        let fourcc = bytes.get(offset..offset + 4)?;
        let size = read_le_u32(bytes, offset + 4)? as usize;
        let data_start = offset + 8;
        if fourcc == b"EXIF" {
            if size >= 6 && bytes.get(data_start..data_start.checked_add(6)?) == Some(b"Exif\0\0") {
                return data_start.checked_add(6);
            }
            return Some(data_start);
        }
        let Some(end) = data_start.checked_add(size) else {
            break;
        };
        if end > bytes.len() {
            break;
        }
        let Some(next) = end.checked_add(size % 2) else {
            break;
        };
        offset = next;
    }
    None
}

fn read_sized_be(cur: &mut &[u8], size: usize) -> Option<u64> {
    if size > 8 {
        return None;
    }
    let chunk = cur.split_off(..size)?;
    Some(
        chunk
            .iter()
            .fold(0_u64, |acc, &b| (acc << 8) | u64::from(b)),
    )
}

fn find_exif_item_id(bytes: &[u8], iinf: IsobmffBox) -> Option<u32> {
    let version = *bytes.get(iinf.payload_start)?;
    let count_size = if version == 0 { 2 } else { 4 };
    let start = iinf.payload_start + 4 + count_size;
    if start > iinf.end {
        return None;
    }
    for infe in read_boxes(bytes, start, iinf.end) {
        if &infe.kind != b"infe" {
            continue;
        }
        let infe_ver = *bytes.get(infe.payload_start)?;
        if infe_ver < 2 {
            continue;
        }
        let id_size = if infe_ver == 2 { 2 } else { 4 };
        let id_off = infe.payload_start + 4;
        if id_off + id_size + 6 > infe.end {
            continue;
        }
        let item_id = if id_size == 2 {
            u32::from(read_be_u16(bytes, id_off)?)
        } else {
            read_be_u32(bytes, id_off)?
        };
        if bytes.get(id_off + id_size + 2..id_off + id_size + 6) == Some(b"Exif") {
            return Some(item_id);
        }
    }
    None
}

fn find_exif_data_start(bytes: &[u8], iloc: IsobmffBox, exif_item_id: u32) -> Option<usize> {
    let mut cur = bytes.get(iloc.payload_start..iloc.end)?;
    let &[version, _, _, _, sizes, base_sizes] = cur.split_off(..6)?.as_array()?;
    let offset_size = usize::from(sizes >> 4);
    let length_size = usize::from(sizes & 0x0F);
    let base_offset_size = usize::from(base_sizes >> 4);
    let index_size = if version == 1 || version == 2 {
        usize::from(base_sizes & 0x0F)
    } else {
        0
    };
    let item_id_size = if version == 2 { 4 } else { 2 };
    let extent_record_size = index_size + offset_size + length_size;
    let item_count = read_sized_be(&mut cur, item_id_size)? as usize;

    for _ in 0..item_count {
        let item_id = read_sized_be(&mut cur, item_id_size)? as u32;
        let construction_method = if version == 1 || version == 2 {
            read_sized_be(&mut cur, 2)? & 0x0F
        } else {
            0
        };
        cur.split_off(..2)?; // data_reference_index
        let base_offset = read_sized_be(&mut cur, base_offset_size)?;
        let extent_count = read_sized_be(&mut cur, 2)? as usize;
        // Crafted HEIC files can set all extent field sizes to 0 with huge
        // `extent_count`; avoid spinning when extents consume zero bytes.
        if extent_record_size == 0 {
            if item_id == exif_item_id {
                return if construction_method == 0 && extent_count > 0 {
                    usize::try_from(base_offset).ok()
                } else {
                    None
                };
            }
            continue;
        }
        let total_extent_bytes = extent_count.checked_mul(extent_record_size)?;
        let mut extents = cur.split_off(..total_extent_bytes)?;
        if item_id == exif_item_id {
            if construction_method != 0 || extent_count == 0 {
                return None;
            }
            if index_size > 0 {
                read_sized_be(&mut extents, index_size)?;
            }
            let extent_offset = read_sized_be(&mut extents, offset_size)?;
            let _extent_length = read_sized_be(&mut extents, length_size)?;
            return base_offset
                .checked_add(extent_offset)
                .and_then(|v| usize::try_from(v).ok());
        }
    }
    None
}

fn find_tiff_start_in_heic(bytes: &[u8]) -> Option<usize> {
    if bytes.len() < 12 || bytes.get(4..8) != Some(b"ftyp") {
        return None;
    }
    let brand = bytes.get(8..12)?;
    if !is_heic_brand(brand) && !is_heif_brand(brand) {
        return None;
    }
    let top = read_boxes(bytes, 0, bytes.len());
    let meta = top.into_iter().find(|b| &b.kind == b"meta")?;
    if meta.payload_start + 4 > meta.end {
        return None;
    }
    let children = read_boxes(bytes, meta.payload_start + 4, meta.end);
    let iinf = children.iter().find(|b| &b.kind == b"iinf")?;
    let iloc = children.iter().find(|b| &b.kind == b"iloc")?;
    let exif_item_id = find_exif_item_id(bytes, *iinf)?;
    let data_start = find_exif_data_start(bytes, *iloc, exif_item_id)?;
    let tiff_header_offset = read_be_u32(bytes, data_start)? as usize;
    data_start.checked_add(4)?.checked_add(tiff_header_offset)
}

fn extract_image_metadata_inner(
    bytes: &[u8],
    content_type: &str,
    max_captured_at_ms: Option<f64>,
) -> Option<WImageEmbeddedMetadata> {
    let bounded = if bytes.len() > MAX_METADATA_READ_BYTES {
        &bytes[..MAX_METADATA_READ_BYTES]
    } else {
        bytes
    };
    let (tiff_bytes, tiff_start) = match content_type {
        "image/jpeg" => (jpeg_exif(bounded)?, 0),
        "image/png" => (png_exif(bounded)?, 0),
        "image/webp" => (bounded, find_tiff_start_in_webp(bounded)?),
        "image/heic" | "image/heif" => (bounded, find_tiff_start_in_heic(bounded)?),
        _ => return None,
    };
    parse_tiff(tiff_bytes, tiff_start, max_captured_at_ms)
}

// ---------------------------------------------------------------------------
// Blank browser capture detection (PNG)
// ---------------------------------------------------------------------------

fn png_capture_content(bytes: &[u8]) -> &'static str {
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    // IHDR's color type is at byte 25. Enable checksums before the decoder
    // consumes the header for indexed captures.
    let indexed = bytes.get(25) == Some(&(png::ColorType::Indexed as u8));
    decoder.ignore_checksums(!indexed);
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    let Ok(header) = decoder.read_header_info() else {
        return "unknown";
    };
    if header.bit_depth != png::BitDepth::Eight || header.interlaced {
        return "unknown";
    }
    if header.color_type == png::ColorType::Indexed {
        decoder.set_transformations(png::Transformations::EXPAND);
    }
    let Ok(mut reader) = decoder.read_info() else {
        return "unknown";
    };
    let info = reader.info();
    let channels = reader.output_color_type().0.samples();
    let width = u64::from(info.width);
    let height = u64::from(info.height);
    if width == 0 || height == 0 {
        return "unknown";
    }
    let row_bytes = width.saturating_mul(channels as u64);
    if row_bytes.saturating_add(1).saturating_mul(height) > MAX_DECODED_PNG_BYTES {
        return "unknown";
    }
    let allowed = ((width * height) as f64 * BLANK_PNG_INK_SHARE).floor() as u64;
    let mut page: Option<[u8; 4]> = None;
    let mut ink = 0_u64;

    for _ in 0..height {
        let Ok(Some(row)) = reader.next_row() else {
            return "unknown";
        };
        let data = row.data();
        if data.len() < (row_bytes as usize) {
            return "unknown";
        }
        let page_px = *page.get_or_insert_with(|| {
            let mut p = [0_u8; 4];
            p[..channels].copy_from_slice(&data[..channels]);
            p
        });
        for pixel in data[..row_bytes as usize].chunks_exact(channels) {
            let mut differs = false;
            for c in 0..channels {
                if pixel[c].abs_diff(page_px[c]) > BLANK_PNG_CHANNEL_TOLERANCE {
                    differs = true;
                    break;
                }
            }
            if differs {
                ink += 1;
                if ink > allowed {
                    return "content";
                }
            }
        }
    }
    if reader.finish().is_ok() {
        "blank"
    } else {
        "unknown"
    }
}

fn capture_content_inner(bytes: &[u8], content_type: &str) -> &'static str {
    if bytes.len() > BLANK_CAPTURE_MAX_BYTES {
        return "content";
    }
    if content_type == "image/png" && bytes.get(1..4) == Some(b"PNG") {
        return png_capture_content(bytes);
    }
    // Without rendering, a PDF can appear blank while carrying visible evidence.
    "unknown"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pdf_capture_content_is_unknown() {
        let pdf = b"%PDF-1.4\n1 0 obj\n<< /Length 4 >>\nstream\nq Q\nendstream\nendobj\n%%EOF\n";
        assert_eq!(capture_content_inner(pdf, PDF_CONTENT_TYPE), "unknown");
    }

    fn indexed_png(palette: &[u8], transparency: Option<&[u8]>) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, 2, 1);
        encoder.set_color(png::ColorType::Indexed);
        encoder.set_palette(palette);
        if let Some(alpha) = transparency {
            encoder.set_trns(alpha);
        }
        let mut writer = encoder.write_header().unwrap();
        writer.write_image_data(&[0, 1]).unwrap();
        writer.finish().unwrap();
        bytes
    }

    #[test]
    fn indexed_png_uses_palette_colors_and_transparency() {
        let classify = |palette, transparency| {
            capture_content_inner(&indexed_png(palette, transparency), "image/png")
        };
        assert_eq!(classify(&[255, 255, 255, 0, 0, 0], None), "content");
        assert_eq!(classify(&[0, 0, 0, 0, 0, 0], Some(&[0])), "content");
        assert_eq!(classify(&[255, 255, 255, 255, 255, 255], None), "blank");
    }

    #[test]
    fn indexed_png_requires_valid_idat_crc_and_iend_to_be_blank() {
        let mut bytes = indexed_png(&[255; 6], None);
        let iend = bytes
            .array_windows::<4>()
            .position(|kind| kind == b"IEND")
            .unwrap()
            - 4;
        assert_eq!(
            capture_content_inner(&bytes[..iend], "image/png"),
            "unknown"
        );
        // Flip only the CRC at the end of IDAT, leaving the encoded pixels intact.
        bytes[iend - 1] ^= 1;
        assert_eq!(capture_content_inner(&bytes, "image/png"), "unknown");
    }

    // Little-endian TIFF with one IFD entry for orientation (6).
    const ORIENTATION_TIFF: &[u8] =
        b"II\x2a\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0";

    #[test]
    fn jpeg_exif_after_marker_fill() {
        let mut jpeg = b"\xff\xd8\xff\xff\xe1".to_vec();
        jpeg.extend_from_slice(&((2 + 6 + ORIENTATION_TIFF.len()) as u16).to_be_bytes());
        jpeg.extend_from_slice(b"Exif\0\0");
        jpeg.extend_from_slice(ORIENTATION_TIFF);
        jpeg.extend_from_slice(b"\xff\xff\xc0\0\x07\x08\0\x02\0\x03\xff\xd9");
        assert_eq!(read_jpeg_dimensions(&jpeg), Some((3, 2)));
        assert_eq!(
            extract_image_metadata_inner(&jpeg, "image/jpeg", None)
                .unwrap()
                .orientation,
            Some(6)
        );
        // The TIFF must fit inside APP1, even if the bytes that follow look valid.
        jpeg[5..7].copy_from_slice(&8_u16.to_be_bytes());
        assert!(extract_image_metadata_inner(&jpeg, "image/jpeg", None).is_none());
    }

    #[test]
    fn png_exif_after_image_data() {
        let mut bytes = Vec::new();
        let mut writer = png::Encoder::new(&mut bytes, 1, 1).write_header().unwrap();
        writer.write_image_data(&[0]).unwrap();
        writer.write_chunk(png::chunk::tEXt, b"Test\0data").unwrap();
        writer
            .write_chunk(png::chunk::eXIf, ORIENTATION_TIFF)
            .unwrap();
        writer.finish().unwrap();
        assert_eq!(
            extract_image_metadata_inner(&bytes, "image/png", None)
                .unwrap()
                .orientation,
            Some(6)
        );
        let exif_kind = bytes
            .array_windows::<4>()
            .position(|kind| kind == b"eXIf")
            .unwrap();
        let without_exif_crc = &bytes[..exif_kind + 4 + ORIENTATION_TIFF.len()];
        assert!(extract_image_metadata_inner(without_exif_crc, "image/png", None).is_none());
    }

    #[test]
    fn exif_datetime_rejects_invalid_civil_values() {
        let leap_day = "2024:02:29 23:59:59";
        let (_, offset) = parse_exif_datetime(leap_day, Some("+05:45"), None).unwrap();
        assert_eq!(offset, Some(345));
        for dt in [
            "1900:02:29 12:00:00",
            "2024:04:31 12:00:00",
            "2024:02:29 24:00:00",
            "2024:02:29 23:60:00",
            "2024:02:29 23:59:60",
        ] {
            assert!(parse_exif_datetime(dt, None, None).is_none(), "{dt}");
        }
        for offset in ["+24:00", "-01:60", "invalid"] {
            assert!(
                parse_exif_datetime(leap_day, Some(offset), None).is_none(),
                "{offset}"
            );
        }
    }

    #[test]
    fn exif_datetime_matches_js_date_utc() {
        let (ms, off) = parse_exif_datetime("2024:03:15 10:30:00", Some("-07:00"), None).unwrap();
        // 2024-03-15T17:30:00.000Z = 1710523800000
        assert_eq!(ms as i64, 1_710_523_800_000);
        assert_eq!(off, Some(-420));

        let (ms2, off2) = parse_exif_datetime("2023:01:01 00:00:00", None, None).unwrap();
        // 2023-01-01T00:00:00.000Z = 1672531200000
        assert_eq!(ms2 as i64, 1_672_531_200_000);
        assert_eq!(off2, None);
    }

    fn isobmff_box(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut out = ((8 + payload.len()) as u32).to_be_bytes().to_vec();
        out.extend_from_slice(kind);
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn plain_heif_keeps_heif_content_type_when_reading_dimensions() {
        let build = |compat: &[u8; 4]| {
            let mut ftyp_payload = Vec::new();
            ftyp_payload.extend_from_slice(b"mif1");
            ftyp_payload.extend_from_slice(&0u32.to_be_bytes());
            ftyp_payload.extend_from_slice(compat);

            let mut ispe_payload = vec![0u8; 4]; // version + flags
            ispe_payload.extend_from_slice(&320u32.to_be_bytes());
            ispe_payload.extend_from_slice(&240u32.to_be_bytes());
            let ipco = isobmff_box(b"ipco", &isobmff_box(b"ispe", &ispe_payload));
            let iprp = isobmff_box(b"iprp", &ipco);
            let mut meta_payload = vec![0u8; 4];
            meta_payload.extend_from_slice(&iprp);

            let mut bytes = isobmff_box(b"ftyp", &ftyp_payload);
            bytes.extend_from_slice(&isobmff_box(b"meta", &meta_payload));
            bytes
        };

        let plain_heif = build(b"mif1");
        let without_dims = inspect_image_bytes(&plain_heif, WInspectImageOptions::default());
        let with_dims = inspect_image_bytes(
            &plain_heif,
            WInspectImageOptions {
                read_dimensions: true,
                ..Default::default()
            },
        );
        assert_eq!(
            without_dims.detected_content_type.as_deref(),
            Some("image/heif")
        );
        assert_eq!(
            with_dims.detected_content_type.as_deref(),
            Some("image/heif")
        );
        assert_eq!((with_dims.width, with_dims.height), (Some(320), Some(240)));

        let heic_compat = build(b"heic");
        let heic = inspect_image_bytes(
            &heic_compat,
            WInspectImageOptions {
                read_dimensions: true,
                ..Default::default()
            },
        );
        assert_eq!(heic.detected_content_type.as_deref(), Some("image/heic"));
        assert_eq!((heic.width, heic.height), (Some(320), Some(240)));
    }

    #[test]
    fn heic_iloc_v1_rejects_non_file_construction_method() {
        let build_heic = |construction_method: u16| {
            let mut ftyp_payload = Vec::new();
            ftyp_payload.extend_from_slice(b"heic");
            ftyp_payload.extend_from_slice(&0u32.to_be_bytes());
            ftyp_payload.extend_from_slice(b"heic");
            let ftyp = isobmff_box(b"ftyp", &ftyp_payload);

            // infe v2: item_id = 1, item_protection_index = 0, item_type = "Exif"
            let mut infe_payload = vec![2, 0, 0, 0];
            infe_payload.extend_from_slice(&1u16.to_be_bytes());
            infe_payload.extend_from_slice(&0u16.to_be_bytes());
            infe_payload.extend_from_slice(b"Exif");
            let infe = isobmff_box(b"infe", &infe_payload);

            let mut iinf_payload = vec![0, 0, 0, 0]; // version 0
            iinf_payload.extend_from_slice(&1u16.to_be_bytes()); // entry_count = 1
            iinf_payload.extend_from_slice(&infe);
            let iinf = isobmff_box(b"iinf", &iinf_payload);

            // Reserve exact iloc size first so we know the file offset of the Exif payload.
            let build_iloc = |offset: u32| {
                let mut payload = vec![1, 0, 0, 0]; // version 1
                payload.push(0x44); // offset_size = 4, length_size = 4
                payload.push(0x00); // base_offset_size = 0, index_size = 0
                payload.extend_from_slice(&1u16.to_be_bytes()); // item_count = 1
                payload.extend_from_slice(&1u16.to_be_bytes()); // item_id = 1
                payload.extend_from_slice(&construction_method.to_be_bytes());
                payload.extend_from_slice(&0u16.to_be_bytes()); // data_reference_index
                payload.extend_from_slice(&1u16.to_be_bytes()); // extent_count = 1
                payload.extend_from_slice(&offset.to_be_bytes());
                payload.extend_from_slice(&((4 + ORIENTATION_TIFF.len()) as u32).to_be_bytes());
                isobmff_box(b"iloc", &payload)
            };

            let dummy_iloc = build_iloc(0);
            let mut meta_payload = vec![0u8; 4];
            meta_payload.extend_from_slice(&iinf);
            meta_payload.extend_from_slice(&dummy_iloc);
            let data_offset = (ftyp.len() + 8 + meta_payload.len()) as u32;

            let iloc = build_iloc(data_offset);
            let mut meta_payload = vec![0u8; 4];
            meta_payload.extend_from_slice(&iinf);
            meta_payload.extend_from_slice(&iloc);
            let meta = isobmff_box(b"meta", &meta_payload);

            let mut bytes = ftyp;
            bytes.extend_from_slice(&meta);
            bytes.extend_from_slice(&0u32.to_be_bytes()); // tiff_header_offset = 0
            bytes.extend_from_slice(ORIENTATION_TIFF);
            bytes
        };

        let file_offset_heic = build_heic(0);
        assert_eq!(
            extract_image_metadata_inner(&file_offset_heic, "image/heic", None)
                .unwrap()
                .orientation,
            Some(6)
        );
        let idat_offset_heic = build_heic(1);
        assert!(extract_image_metadata_inner(&idat_offset_heic, "image/heic", None).is_none());
    }
}
