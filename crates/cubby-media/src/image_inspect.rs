//! Unified Worker image & capture inspection (`cubby-media`, `codecs` feature).
//!
//! Consolidates:
//! - Magic-byte format sniffing and zero-pixel header dimension parsing
//!   (PNG, JPEG, GIF, WebP, AVIF, HEIC/HEIF, PDF), replacing `image-dimensions`.
//! - Bounded pixel render verification via [`crate::render_probe`].
//! - Embedded EXIF/GPS/camera/orientation extraction across JPEG, PNG, WebP,
//!   and HEIC/HEIF (ISOBMFF) containers.
//! - Conservative blank-page detection for browser PDF and PNG captures.
//!
//! Taking the raw byte slice once across the WASM boundary avoids repeated
//! copies of multi-megabyte uploads.

use std::collections::HashMap;
use std::io::{Cursor, Read};

use flate2::read::ZlibDecoder;
use serde::{Deserialize, Serialize};
#[cfg(feature = "wasm")]
use tsify_next::Tsify;
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

const PDF_CONTENT_TYPE: &str = "application/pdf";
const MAX_METADATA_READ_BYTES: usize = 4 * 1024 * 1024;
const BLANK_CAPTURE_MAX_BYTES: usize = 512 * 1024;
const MAX_INFLATED_BYTES: usize = 16 * 1024 * 1024;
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
        && let Some((dims_type, w, h)) = read_dimensions(bytes)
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
    let slice = bytes.get(offset..offset.checked_add(2)?)?;
    Some(u16::from_be_bytes([slice[0], slice[1]]))
}

fn read_le_u16(bytes: &[u8], offset: usize) -> Option<u16> {
    let slice = bytes.get(offset..offset.checked_add(2)?)?;
    Some(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_be_u32(bytes: &[u8], offset: usize) -> Option<u32> {
    let slice = bytes.get(offset..offset.checked_add(4)?)?;
    Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_le_u32(bytes: &[u8], offset: usize) -> Option<u32> {
    let slice = bytes.get(offset..offset.checked_add(4)?)?;
    Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_le_u24(bytes: &[u8], offset: usize) -> Option<u32> {
    let slice = bytes.get(offset..offset.checked_add(3)?)?;
    Some(u32::from(slice[0]) | (u32::from(slice[1]) << 8) | (u32::from(slice[2]) << 16))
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
    let ftyp_size = read_be_u32(bytes, 0).map_or(bytes.len(), |s| (s as usize).min(bytes.len()));
    let mut has_avif_compat = false;
    let mut has_heic_compat = false;
    if ftyp_size >= 16 {
        let mut off = 16;
        while off + 4 <= ftyp_size {
            if let Some(compat) = bytes.get(off..off + 4) {
                if is_avif_brand(compat) {
                    has_avif_compat = true;
                } else if is_heic_brand(compat) {
                    has_heic_compat = true;
                }
            }
            off += 4;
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
    if bytes.len() >= 3 && bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.len() >= 6 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        return Some("image/webp");
    }
    if bytes.len() >= 5 && bytes.starts_with(b"%PDF-") {
        return Some(PDF_CONTENT_TYPE);
    }
    iso_base_media_content_type(bytes)
}

fn read_dimensions(bytes: &[u8]) -> Option<(&'static str, u32, u32)> {
    match signature_content_type(bytes)? {
        "image/png" => read_png_dimensions(bytes).map(|(w, h)| ("image/png", w, h)),
        "image/gif" => read_gif_dimensions(bytes).map(|(w, h)| ("image/gif", w, h)),
        "image/jpeg" => read_jpeg_dimensions(bytes).map(|(w, h)| ("image/jpeg", w, h)),
        "image/webp" => read_webp_dimensions(bytes).map(|(w, h)| ("image/webp", w, h)),
        mime @ ("image/avif" | "image/heic" | "image/heif") => {
            read_isobmff_dimensions(bytes).map(|(w, h)| {
                // `image-dimensions` reports HEIF brands with HEIC compatible brand as `heic`.
                let detected = if mime == "image/heif" {
                    "image/heic"
                } else {
                    mime
                };
                (detected, w, h)
            })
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

fn read_jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return None;
    }
    let mut offset = 2;
    while offset + 2 <= bytes.len() {
        if bytes[offset] != 0xFF {
            offset += 1;
            continue;
        }
        while offset + 1 < bytes.len() && bytes[offset + 1] == 0xFF {
            offset += 1;
        }
        let marker = *bytes.get(offset + 1)?;
        // Standalone markers with no payload.
        if marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
            offset += 2;
            continue;
        }
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        let length = usize::from(read_be_u16(bytes, offset.checked_add(2)?)?);
        let next_offset = offset.checked_add(2)?.checked_add(length)?;
        if length < 2 || next_offset > bytes.len() {
            break;
        }
        // SOF0–SOF15, excluding DHT (0xC4), JPG (0xC8), DAC (0xCC).
        // SOF layout: 2-byte length + 1-byte precision + 2-byte height + 2-byte width (>= 7 bytes).
        if (0xC0..=0xCF).contains(&marker) && !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
            if length < 7 {
                return None;
            }
            let height = u32::from(read_be_u16(bytes, offset.checked_add(5)?)?);
            let width = u32::from(read_be_u16(bytes, offset.checked_add(7)?)?);
            if width > 0 && height > 0 {
                return Some((width, height));
            }
            return None;
        }
        offset = next_offset;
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
        let Some(kind_slice) = bytes.get(offset + 4..offset + 8) else {
            break;
        };
        let kind = [kind_slice[0], kind_slice[1], kind_slice[2], kind_slice[3]];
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
            let best_area = best.map_or(0, |(bw, bh)| u64::from(bw) * u64::from(bh));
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
    if ipma
        .payload_start
        .checked_add(8)
        .is_none_or(|e| e > ipma.end)
    {
        return None;
    }
    let slice = bytes.get(..ipma.end)?;
    let version = *slice.get(ipma.payload_start)?;
    let flags = u32::from(*slice.get(ipma.payload_start + 3)?);
    let large_index = (flags & 1) != 0;
    let entry_count = read_be_u32(slice, ipma.payload_start + 4)? as usize;
    let mut pos = ipma.payload_start + 8;
    let item_id_size = if version < 1 { 2 } else { 4 };
    let assoc_size = if large_index { 2 } else { 1 };
    for _ in 0..entry_count {
        if pos.checked_add(item_id_size)?.checked_add(1)? > ipma.end {
            break;
        }
        let item_id = if version < 1 {
            let v = u32::from(read_be_u16(slice, pos)?);
            pos += 2;
            v
        } else {
            let v = read_be_u32(slice, pos)?;
            pos += 4;
            v
        };
        let assoc_count = usize::from(*slice.get(pos)?);
        pos += 1;
        let assoc_bytes = assoc_count.checked_mul(assoc_size)?;
        if pos.checked_add(assoc_bytes).is_none_or(|e| e > ipma.end) {
            break;
        }
        let mut indices = Vec::new();
        for _ in 0..assoc_count {
            let idx = if large_index {
                let raw = read_be_u16(slice, pos)?;
                pos += 2;
                usize::from(raw & 0x7FFF)
            } else {
                let raw = *slice.get(pos)?;
                pos += 1;
                usize::from(raw & 0x7F)
            };
            if item_id == target_item_id {
                indices.push(idx);
            }
        }
        if item_id == target_item_id {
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
        let s = self.bytes.get(offset..offset.checked_add(2)?)?;
        Some(match self.order {
            ByteOrder::Le => u16::from_le_bytes([s[0], s[1]]),
            ByteOrder::Be => u16::from_be_bytes([s[0], s[1]]),
        })
    }

    fn read_u32(&self, offset: usize) -> Option<u32> {
        let s = self.bytes.get(offset..offset.checked_add(4)?)?;
        Some(match self.order {
            ByteOrder::Le => u32::from_le_bytes([s[0], s[1], s[2], s[3]]),
            ByteOrder::Be => u32::from_be_bytes([s[0], s[1], s[2], s[3]]),
        })
    }

    fn read_i32(&self, offset: usize) -> Option<i32> {
        let s = self.bytes.get(offset..offset.checked_add(4)?)?;
        Some(match self.order {
            ByteOrder::Le => i32::from_le_bytes([s[0], s[1], s[2], s[3]]),
            ByteOrder::Be => i32::from_be_bytes([s[0], s[1], s[2], s[3]]),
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
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    let offset_minutes = offset.and_then(|o| {
        if o.len() != 6 {
            return None;
        }
        let ob = o.as_bytes();
        if (ob[0] != b'+' && ob[0] != b'-') || ob[3] != b':' {
            return None;
        }
        let oh = parse_two_digits(&o[1..3])? as i32;
        let om = parse_two_digits(&o[4..6])? as i32;
        let sign = if ob[0] == b'-' { -1 } else { 1 };
        Some(sign * (oh * 60 + om))
    });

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

fn find_tiff_start_in_jpeg(bytes: &[u8]) -> Option<usize> {
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return None;
    }
    let mut offset = 2;
    while offset + 4 <= bytes.len() {
        if bytes[offset] != 0xFF {
            offset += 1;
            continue;
        }
        let marker = bytes[offset + 1];
        if marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
            offset += 2;
            continue;
        }
        if marker == 0xD9 {
            break;
        }
        let length = usize::from(read_be_u16(bytes, offset + 2)?);
        if marker == 0xE1 {
            let segment_start = offset + 4;
            if bytes.get(segment_start..segment_start + 6) == Some(b"Exif\0\0") {
                return Some(segment_start + 6);
            }
        }
        if marker == 0xDA || length < 2 {
            break;
        }
        offset = offset.checked_add(2 + length)?;
    }
    None
}

fn find_tiff_start_in_png(bytes: &[u8]) -> Option<usize> {
    if bytes.len() < 8 || bytes.get(0..8) != Some(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    {
        return None;
    }
    let mut offset = 8_usize;
    while offset.checked_add(8).is_some_and(|e| e <= bytes.len()) {
        let length = read_be_u32(bytes, offset)? as usize;
        let kind = bytes.get(offset + 4..offset + 8)?;
        let data_start = offset + 8;
        if kind == b"eXIf" {
            return Some(data_start);
        }
        let Some(next) = data_start
            .checked_add(length)
            .and_then(|e| e.checked_add(4))
        else {
            break;
        };
        if kind == b"IDAT" || next > bytes.len() {
            break;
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

fn read_sized_be(bytes: &[u8], end: usize, pos: &mut usize, size: usize) -> Option<u64> {
    if size == 0 {
        return Some(0);
    }
    if size > 8 || pos.checked_add(size).is_none_or(|e| e > end) {
        return None;
    }
    let mut value = 0_u64;
    for i in 0..size {
        value = (value << 8) | u64::from(bytes[*pos + i]);
    }
    *pos += size;
    Some(value)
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
    let version = *bytes.get(iloc.payload_start)?;
    let sizes = *bytes.get(iloc.payload_start + 4)?;
    let base_sizes = *bytes.get(iloc.payload_start + 5)?;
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
    let mut pos = iloc.payload_start.checked_add(6)?;
    let item_count = read_sized_be(bytes, iloc.end, &mut pos, item_id_size)? as usize;

    for _ in 0..item_count {
        let item_id = read_sized_be(bytes, iloc.end, &mut pos, item_id_size)? as u32;
        if version == 1 || version == 2 {
            pos = pos.checked_add(2)?;
        }
        pos = pos.checked_add(2)?; // data_reference_index
        let base_offset = read_sized_be(bytes, iloc.end, &mut pos, base_offset_size)?;
        let extent_count = read_sized_be(bytes, iloc.end, &mut pos, 2)? as usize;
        // Crafted HEIC files can set all extent field sizes to 0 with huge
        // `extent_count`; avoid spinning when extents consume zero bytes.
        if extent_record_size == 0 {
            if item_id == exif_item_id {
                return if extent_count > 0 {
                    usize::try_from(base_offset).ok()
                } else {
                    None
                };
            }
            continue;
        }
        let total_extent_bytes = extent_count.checked_mul(extent_record_size)?;
        if pos
            .checked_add(total_extent_bytes)
            .is_none_or(|e| e > iloc.end)
        {
            return None;
        }
        if item_id == exif_item_id {
            if extent_count == 0 {
                return None;
            }
            if index_size > 0 {
                read_sized_be(bytes, iloc.end, &mut pos, index_size)?;
            }
            let extent_offset = read_sized_be(bytes, iloc.end, &mut pos, offset_size)?;
            let _extent_length = read_sized_be(bytes, iloc.end, &mut pos, length_size)?;
            return base_offset
                .checked_add(extent_offset)
                .and_then(|v| usize::try_from(v).ok());
        }
        pos = pos.checked_add(total_extent_bytes)?;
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
    let tiff_start = match content_type {
        "image/jpeg" => find_tiff_start_in_jpeg(bounded),
        "image/png" => find_tiff_start_in_png(bounded),
        "image/webp" => find_tiff_start_in_webp(bounded),
        "image/heic" | "image/heif" => find_tiff_start_in_heic(bounded),
        _ => None,
    }?;
    parse_tiff(bounded, tiff_start, max_captured_at_ms)
}

// ---------------------------------------------------------------------------
// Blank browser capture detection (PDF & PNG)
// ---------------------------------------------------------------------------

fn inflate_bounded(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut decoder = ZlibDecoder::new(bytes);
    let mut out = Vec::new();
    let mut buf = [0_u8; 8192];
    loop {
        match decoder.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if out.len() + n > MAX_INFLATED_BYTES {
                    return None;
                }
                out.extend_from_slice(&buf[..n]);
            }
            Err(_) => {
                // PDF writers pad streams with end-of-line bytes after the zlib
                // trailer; keep bytes already decoded before the trailing error.
                if out.is_empty() {
                    return None;
                }
                break;
            }
        }
    }
    Some(out)
}

fn is_pdf_name_char(b: u8) -> bool {
    !b.is_ascii_whitespace() && !matches!(b, b'/' | b'[' | b']' | b'<' | b'>' | b'(' | b')')
}

/// Checks for PDF content-painting operators matching `blank-capture.ts`:
/// `(\)|>)\s*(Tj|'|")`, `\]\s*TJ`, `/<name>\s+Do\b`, `(^|\s)BI\s`, `/<name>\s+sh\b`.
fn pdf_stream_paints_content(data: &[u8]) -> bool {
    let len = data.len();
    let mut i = 0;
    while i < len {
        match data[i] {
            b')' | b'>' => {
                let mut j = i + 1;
                while j < len && data[j].is_ascii_whitespace() {
                    j += 1;
                }
                if data.get(j..j + 2) == Some(b"Tj") || matches!(data.get(j), Some(b'\'' | b'"')) {
                    return true;
                }
            }
            b']' => {
                let mut j = i + 1;
                while j < len && data[j].is_ascii_whitespace() {
                    j += 1;
                }
                if data.get(j..j + 2) == Some(b"TJ") {
                    return true;
                }
            }
            b'/' => {
                let mut j = i + 1;
                while j < len && is_pdf_name_char(data[j]) {
                    j += 1;
                }
                if j > i + 1 && j < len && data[j].is_ascii_whitespace() {
                    while j < len && data[j].is_ascii_whitespace() {
                        j += 1;
                    }
                    if (data.get(j..j + 2) == Some(b"Do") || data.get(j..j + 2) == Some(b"sh"))
                        && data
                            .get(j + 2)
                            .is_none_or(|b| !b.is_ascii_alphanumeric() && *b != b'_')
                    {
                        return true;
                    }
                }
            }
            b'B' if data.get(i + 1) == Some(&b'I')
                && (i == 0 || data[i - 1].is_ascii_whitespace())
                && data.get(i + 2).is_some_and(u8::is_ascii_whitespace) =>
            {
                return true;
            }
            _ => {}
        }
        i += 1;
    }
    false
}

fn pdf_has_image_subtype(bytes: &[u8]) -> bool {
    let needle = b"/Subtype";
    let mut start = 0;
    while let Some(rel) = find_subslice(&bytes[start..], needle) {
        let mut j = start + rel + needle.len();
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if bytes.get(j..j + 6) == Some(b"/Image")
            && bytes
                .get(j + 6)
                .is_none_or(|b| !b.is_ascii_alphanumeric() && *b != b'_')
        {
            return true;
        }
        start += rel + needle.len();
    }
    false
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn rfind_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).rposition(|w| w == needle)
}

fn extract_pdf_decode_filters(dict: &[u8]) -> Vec<&[u8]> {
    let mut filters = Vec::new();
    let mut i = 0;
    while i < dict.len() {
        if dict[i] == b'/' {
            let start = i + 1;
            let mut end = start;
            while end < dict.len() && (dict[end].is_ascii_alphanumeric() || dict[end] == b'_') {
                end += 1;
            }
            let word = &dict[start..end];
            if word.len() > b"Decode".len() && word.ends_with(b"Decode") {
                filters.push(word);
            }
            i = end;
        } else {
            i += 1;
        }
    }
    filters
}

fn pdf_capture_content(bytes: &[u8]) -> &'static str {
    if pdf_has_image_subtype(bytes) {
        return "content";
    }
    let mut cursor = 0;
    let mut streams = 0_usize;
    while let Some(rel) = find_subslice(&bytes[cursor..], b"stream") {
        let keyword = cursor + rel;
        cursor = keyword + b"stream".len();
        if keyword >= 3 && &bytes[keyword - 3..keyword] == b"end" {
            continue;
        }
        let mut start = cursor;
        if bytes.get(start) == Some(&b'\r') {
            start += 1;
        }
        if bytes.get(start) == Some(&b'\n') {
            start += 1;
        }
        let Some(end_rel) = find_subslice(&bytes[start..], b"endstream") else {
            return "unknown";
        };
        let end = start + end_rel;
        cursor = end + b"endstream".len();

        let dict_start = rfind_subslice(&bytes[..keyword], b"obj").unwrap_or(0);
        let filters = extract_pdf_decode_filters(&bytes[dict_start..keyword]);
        streams += 1;

        let raw = &bytes[start..end];
        if filters.is_empty() {
            if pdf_stream_paints_content(raw) {
                return "content";
            }
        } else if filters.len() == 1 && filters[0] == b"FlateDecode" {
            let Some(inflated) = inflate_bounded(raw) else {
                return "unknown";
            };
            if pdf_stream_paints_content(&inflated) {
                return "content";
            }
        } else {
            return "unknown";
        }
    }
    if streams > 0 { "blank" } else { "unknown" }
}

fn png_capture_content(bytes: &[u8]) -> &'static str {
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.ignore_checksums(true);
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    decoder.set_transformations(png::Transformations::IDENTITY);
    let Ok(mut reader) = decoder.read_info() else {
        return "unknown";
    };
    let info = reader.info();
    if info.bit_depth != png::BitDepth::Eight || info.interlaced {
        return "unknown";
    }
    let channels = match info.color_type {
        png::ColorType::Grayscale | png::ColorType::Indexed => 1_usize,
        png::ColorType::GrayscaleAlpha => 2,
        png::ColorType::Rgb => 3,
        png::ColorType::Rgba => 4,
    };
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
    "blank"
}

fn capture_content_inner(bytes: &[u8], content_type: &str) -> &'static str {
    if bytes.len() > BLANK_CAPTURE_MAX_BYTES {
        return "content";
    }
    if content_type == PDF_CONTENT_TYPE && bytes.starts_with(b"%PDF-") {
        return pdf_capture_content(bytes);
    }
    if content_type == "image/png" && bytes.get(1..4) == Some(b"PNG") {
        return png_capture_content(bytes);
    }
    "unknown"
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::ZlibEncoder};
    use std::io::Write;

    fn deflate_zlib(data: &[u8]) -> Vec<u8> {
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
        enc.write_all(data).unwrap();
        enc.finish().unwrap()
    }

    fn pdf_with_stream(content: &str) -> Vec<u8> {
        let stream = deflate_zlib(content.as_bytes());
        let mut out = format!(
            "%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n2 0 obj\n<< /Length {} /Filter /FlateDecode >>\nstream\n",
            stream.len()
        )
        .into_bytes();
        out.extend_from_slice(&stream);
        out.extend_from_slice(b"\nendstream\nendobj\n%%EOF\n");
        out
    }

    #[test]
    fn pdf_blank_and_content_detection() {
        assert_eq!(
            capture_content_inner(
                &pdf_with_stream("1 1 1 rg 0 0 612 792 re f\n"),
                PDF_CONTENT_TYPE
            ),
            "blank"
        );
        assert_eq!(
            capture_content_inner(
                &pdf_with_stream("BT /F1 12 Tf 72 700 Td (Order 112-0000000) Tj ET\n"),
                PDF_CONTENT_TYPE
            ),
            "content"
        );
        assert_eq!(
            capture_content_inner(
                &pdf_with_stream("q 612 0 0 792 0 0 cm /Im0 Do Q\n"),
                PDF_CONTENT_TYPE
            ),
            "content"
        );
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
}
