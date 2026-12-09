//! Whether stored image bytes rasterize, within the Worker heap.
//!
//! The verdict is deliberately one-sided: a decoder stricter than browsers
//! would hide covers that render everywhere, so only bytes that cannot
//! deliver every pixel row, or whose decoded pixels are all fully transparent,
//! are unrenderable. Formats and sizes outside the bounded decoders are
//! `unchecked`, never a pass or a failure.

use std::io::Cursor;
use std::num::NonZeroU64;

use image::{ImageDecoder, ImageError, codecs::jpeg::JpegDecoder};
#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

/// Every pixel row decoded and at least one pixel is visible.
pub const RENDER_DECODED: &str = "decoded";
/// Headers only: the format or size is outside the bounded decoders.
pub const RENDER_UNCHECKED: &str = "unchecked";

/// Bytes copied into the module; larger files stay header-checked.
pub const MAX_PROBE_SOURCE: usize = 16 * 1024 * 1024;
/// Row-streamed PNG cost is CPU, not memory; cap the work per file.
const MAX_STREAMED_PIXELS: u64 = 64_000_000;
const MAX_STREAMED_EDGE: u32 = 32_768;
/// PNG decoder allocations (row buffers, inflate window), never a frame.
const MAX_PNG_DECODER_BYTES: usize = 8 * 1024 * 1024;
/// One indexed GIF frame at a time.
const MAX_GIF_FRAME_BYTES: u64 = 16 * 1024 * 1024;
/// An animation whose first frames are all transparent is not judged further.
const MAX_GIF_FRAMES: usize = 64;
/// JPEG decodes whole frames; reuse the model-evidence working-memory budget.
const MAX_JPEG_PIXELS: u64 = 6_000_000;
const MAX_JPEG_WORKING: u64 = 48 * 1024 * 1024;
const JPEG_BYTES_PER_PIXEL: u64 = 16;

enum Probe {
    Decoded,
    Unchecked,
}

impl Probe {
    fn tag(self) -> String {
        match self {
            Probe::Decoded => RENDER_DECODED,
            Probe::Unchecked => RENDER_UNCHECKED,
        }
        .to_owned()
    }
}

const NO_VISIBLE_PIXEL: &str = "Image has no visible pixel";

fn visible(data: &[u8], channels: usize) -> bool {
    // Alpha is the last channel of gray+alpha and RGBA rows.
    channels % 2 == 1
        || data
            .chunks_exact(channels)
            .any(|pixel| pixel[channels - 1] != 0)
}

/// Adam7 rows per pass for a `width` × `height` image; empty passes have none.
fn adam7_rows(width: u32, height: u32) -> u64 {
    const PASSES: [(u32, u32, u32, u32); 7] = [
        (0, 0, 8, 8),
        (4, 0, 8, 8),
        (0, 4, 4, 8),
        (2, 0, 4, 4),
        (0, 2, 2, 4),
        (1, 0, 2, 2),
        (0, 1, 1, 2),
    ];
    PASSES
        .iter()
        .filter(|(x0, y0, _, _)| width > *x0 && height > *y0)
        .map(|(_, y0, _, y_step)| u64::from((height - y0).div_ceil(*y_step)))
        .sum()
}

fn probe_png(bytes: &[u8]) -> Result<Probe, String> {
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    // Browsers draw pixels behind a bad CRC or Adler-32; so does this probe.
    decoder.ignore_checksums(true);
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    // Palette and tRNS expand with the chunks seen before the first IDAT,
    // which is the transparency browsers apply.
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    decoder.set_limits(png::Limits {
        bytes: MAX_PNG_DECODER_BYTES,
    });
    let mut reader = match decoder.read_info() {
        Ok(reader) => reader,
        Err(png::DecodingError::LimitsExceeded) => return Ok(Probe::Unchecked),
        Err(error) => return Err(error.to_string()),
    };
    let info = reader.info();
    let (width, height) = (info.width, info.height);
    if width > MAX_STREAMED_EDGE
        || height > MAX_STREAMED_EDGE
        || u64::from(width) * u64::from(height) > MAX_STREAMED_PIXELS
    {
        return Ok(Probe::Unchecked);
    }
    let rows = if info.interlaced {
        adam7_rows(width, height)
    } else {
        u64::from(height)
    };
    let channels = match reader.output_color_type().0 {
        png::ColorType::Grayscale => 1,
        png::ColorType::GrayscaleAlpha => 2,
        png::ColorType::Rgb => 3,
        png::ColorType::Rgba => 4,
        png::ColorType::Indexed => return Err("PNG palette was not expanded".into()),
    };
    let mut seen = channels % 2 == 1;
    // Stop at the last expected row: reading on would judge trailing data,
    // an extra scanline or the zlib trailer, which browsers ignore.
    for _ in 0..rows {
        match reader.next_interlaced_row() {
            Ok(Some(row)) => seen = seen || visible(row.data(), channels),
            Ok(None) => return Err("PNG ended before its last row".into()),
            Err(png::DecodingError::LimitsExceeded) => return Ok(Probe::Unchecked),
            Err(error) => return Err(error.to_string()),
        }
    }
    if seen {
        Ok(Probe::Decoded)
    } else {
        Err(NO_VISIBLE_PIXEL.into())
    }
}

fn probe_gif(bytes: &[u8]) -> Result<Probe, String> {
    let mut options = gif::DecodeOptions::new();
    options.set_color_output(gif::ColorOutput::Indexed);
    options.check_frame_consistency(false);
    options.set_memory_limit(gif::MemoryLimit::Bytes(
        NonZeroU64::new(MAX_GIF_FRAME_BYTES).ok_or("GIF frame budget is zero")?,
    ));
    let mut decoder = options
        .read_info(Cursor::new(bytes))
        .map_err(|e| e.to_string())?;
    if u64::from(decoder.width()) * u64::from(decoder.height()) > MAX_STREAMED_PIXELS {
        return Ok(Probe::Unchecked);
    }
    for _ in 0..MAX_GIF_FRAMES {
        match decoder.read_next_frame() {
            Ok(Some(frame)) => {
                let transparent = frame.transparent;
                if frame.buffer.iter().any(|&index| Some(index) != transparent) {
                    return Ok(Probe::Decoded);
                }
            }
            Ok(None) => return Err(NO_VISIBLE_PIXEL.into()),
            Err(gif::DecodingError::MemoryLimit | gif::DecodingError::OutOfMemory) => {
                return Ok(Probe::Unchecked);
            }
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(Probe::Unchecked)
}

fn probe_jpeg(bytes: &[u8]) -> Result<Probe, String> {
    let unrenderable = |error: ImageError| match error {
        // A capability gap in this decoder is not evidence about the file.
        ImageError::Unsupported(_) | ImageError::Limits(_) => Ok(Probe::Unchecked),
        error => Err(error.to_string()),
    };
    let decoder = match JpegDecoder::new(Cursor::new(bytes)) {
        Ok(decoder) => decoder,
        Err(error) => return unrenderable(error),
    };
    let (width, height) = decoder.dimensions();
    let padded = u64::from(width.div_ceil(32) * 32) * u64::from(height.div_ceil(32) * 32);
    if u64::from(width) * u64::from(height) > MAX_JPEG_PIXELS
        || padded * JPEG_BYTES_PER_PIXEL > MAX_JPEG_WORKING
    {
        return Ok(Probe::Unchecked);
    }
    let size = usize::try_from(decoder.total_bytes()).map_err(|e| e.to_string())?;
    let mut pixels = vec![0; size];
    match decoder.read_image(&mut pixels) {
        // JPEG has no alpha: decoded pixels are visible.
        Ok(()) => Ok(Probe::Decoded),
        Err(error) => unrenderable(error),
    }
}

/// Rasterize `bytes` within Worker budgets. `Ok("decoded")`: every row decoded
/// with a visible pixel. `Ok("unchecked")`: the format (WebP, AVIF, HEIC) or
/// size is outside the bounded decoders. `Err(reason)`: the bytes do not render.
#[cfg_attr(feature = "wasm", wasm_bindgen)]
pub fn probe_image_render(bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > MAX_PROBE_SOURCE {
        return Ok(Probe::Unchecked.tag());
    }
    let probe = match image::guess_format(bytes) {
        Ok(image::ImageFormat::Png) => probe_png(bytes),
        Ok(image::ImageFormat::Gif) => probe_gif(bytes),
        Ok(image::ImageFormat::Jpeg) => probe_jpeg(bytes),
        _ => Ok(Probe::Unchecked),
    };
    probe.map(Probe::tag)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, ImageFormat, Rgb, RgbImage, Rgba, RgbaImage};

    fn encode(image: DynamicImage, format: ImageFormat) -> Vec<u8> {
        let mut bytes = Cursor::new(Vec::new());
        image.write_to(&mut bytes, format).unwrap();
        bytes.into_inner()
    }

    fn opaque(format: ImageFormat) -> Vec<u8> {
        encode(
            DynamicImage::ImageRgb8(RgbImage::from_pixel(24, 16, Rgb([200, 40, 40]))),
            format,
        )
    }

    fn transparent_png() -> Vec<u8> {
        encode(
            DynamicImage::ImageRgba8(RgbaImage::from_pixel(24, 16, Rgba([0, 0, 0, 0]))),
            ImageFormat::Png,
        )
    }

    /// Byte offset just past the last IDAT chunk's CRC.
    fn after_last_idat(png: &[u8]) -> usize {
        let mut offset = 8;
        let mut end = 0;
        while offset + 8 <= png.len() {
            let length = u32::from_be_bytes(png[offset..offset + 4].try_into().unwrap()) as usize;
            let next = offset + 12 + length;
            if &png[offset + 4..offset + 8] == b"IDAT" {
                end = next;
            }
            offset = next;
        }
        end
    }

    fn chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut out = (data.len() as u32).to_be_bytes().to_vec();
        out.extend_from_slice(kind);
        out.extend_from_slice(data);
        // Deliberately wrong CRC: checksums are ignored.
        out.extend_from_slice(&[0, 0, 0, 0]);
        out
    }

    #[test]
    fn opaque_images_decode() {
        for format in [ImageFormat::Png, ImageFormat::Jpeg, ImageFormat::Gif] {
            assert_eq!(probe_image_render(&opaque(format)).unwrap(), RENDER_DECODED);
        }
    }

    #[test]
    fn fully_transparent_images_do_not_render() {
        assert_eq!(
            probe_image_render(&transparent_png()).unwrap_err(),
            NO_VISIBLE_PIXEL
        );
        let gif = encode(
            DynamicImage::ImageRgba8(RgbaImage::from_pixel(8, 8, Rgba([0, 0, 0, 0]))),
            ImageFormat::Gif,
        );
        assert_eq!(probe_image_render(&gif).unwrap_err(), NO_VISIBLE_PIXEL);
        let mut partly = RgbaImage::from_pixel(24, 16, Rgba([0, 0, 0, 0]));
        partly.put_pixel(23, 15, Rgba([0, 0, 0, 1]));
        let partly = encode(DynamicImage::ImageRgba8(partly), ImageFormat::Png);
        assert_eq!(probe_image_render(&partly).unwrap(), RENDER_DECODED);
    }

    #[test]
    fn truncated_or_corrupt_pixel_data_does_not_render() {
        let png = opaque(ImageFormat::Png);
        let end = after_last_idat(&png);
        // Cut inside the image data: the last rows never arrive.
        assert!(probe_image_render(&png[..end - 16]).is_err());
        let mut corrupt = png.clone();
        let idat = end - 12 - 4;
        corrupt[idat - 8..idat].fill(0xff);
        assert!(probe_image_render(&corrupt).is_err());
        let jpeg = opaque(ImageFormat::Jpeg);
        assert!(probe_image_render(&jpeg[..40]).is_err());
        let gif = opaque(ImageFormat::Gif);
        assert!(probe_image_render(&gif[..gif.len() / 2]).is_err());
    }

    #[test]
    fn browser_tolerated_damage_still_renders() {
        let png = opaque(ImageFormat::Png);
        let end = after_last_idat(&png);
        // Trailing bytes after the image data and a missing IEND.
        let mut trailing = png[..end].to_vec();
        trailing.extend_from_slice(b"garbage after the pixels");
        assert_eq!(probe_image_render(&trailing).unwrap(), RENDER_DECODED);
        // Every CRC zeroed.
        let mut bad_crc = png[..8].to_vec();
        let mut offset = 8;
        while offset + 8 <= png.len() {
            let length = u32::from_be_bytes(png[offset..offset + 4].try_into().unwrap()) as usize;
            let kind: [u8; 4] = png[offset + 4..offset + 8].try_into().unwrap();
            bad_crc.extend(chunk(&kind, &png[offset + 8..offset + 8 + length]));
            offset += 12 + length;
        }
        assert_eq!(probe_image_render(&bad_crc).unwrap(), RENDER_DECODED);
    }

    #[test]
    fn palette_transparency_after_image_data_is_not_applied() {
        // 1×1 palette PNG: one opaque red entry, tRNS (alpha 0) after IDAT.
        let mut header = Vec::new();
        header.extend_from_slice(&1u32.to_be_bytes());
        header.extend_from_slice(&1u32.to_be_bytes());
        header.extend_from_slice(&[8, 3, 0, 0, 0]);
        // zlib stream for one filter byte and palette index 0.
        let idat = [0x78, 0x01, 0x63, 0x60, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01];
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        png.extend(chunk(b"IHDR", &header));
        png.extend(chunk(b"PLTE", &[255, 0, 0]));
        let before = png.clone();
        png.extend(chunk(b"IDAT", &idat));
        png.extend(chunk(b"tRNS", &[0]));
        png.extend(chunk(b"IEND", &[]));
        assert_eq!(probe_image_render(&png).unwrap(), RENDER_DECODED);
        // The same tRNS before IDAT hides the only pixel.
        let mut hidden = before;
        hidden.extend(chunk(b"tRNS", &[0]));
        hidden.extend(chunk(b"IDAT", &idat));
        hidden.extend(chunk(b"IEND", &[]));
        assert_eq!(probe_image_render(&hidden).unwrap_err(), NO_VISIBLE_PIXEL);
    }

    #[test]
    fn interlaced_rows_are_counted_without_a_frame_buffer() {
        assert_eq!(adam7_rows(1, 1), 1);
        assert_eq!(adam7_rows(8, 8), 1 + 1 + 1 + 2 + 2 + 4 + 4);
        assert_eq!(adam7_rows(1, 8), 1 + 1 + 2 + 4);
    }

    #[test]
    fn unsupported_formats_and_budgets_are_unchecked() {
        assert_eq!(
            probe_image_render(b"RIFF\0\0\0\0WEBPVP8 ").unwrap(),
            RENDER_UNCHECKED
        );
        assert_eq!(
            probe_image_render(&vec![0; MAX_PROBE_SOURCE + 1]).unwrap(),
            RENDER_UNCHECKED
        );
        let large = encode(
            DynamicImage::ImageRgb8(RgbImage::from_pixel(3000, 2100, Rgb([1, 2, 3]))),
            ImageFormat::Jpeg,
        );
        assert_eq!(probe_image_render(&large).unwrap(), RENDER_UNCHECKED);
    }
}
