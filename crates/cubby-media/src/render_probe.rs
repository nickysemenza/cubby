//! Whether stored image bytes rasterize, within the Worker heap.
//!
//! The verdict is deliberately one-sided: a decoder stricter than browsers
//! would hide covers that render everywhere, so only bytes that cannot
//! deliver every pixel row, or whose decoded pixels are all fully transparent,
//! are unrenderable. Formats and sizes outside the bounded decoders (HEIC,
//! AVIF, oversized frames) are `unchecked`, never a pass or a failure.

use std::io::Cursor;
use std::num::NonZeroU64;

use image::{
    ImageDecoder, ImageError,
    codecs::{jpeg::JpegDecoder, webp::WebPDecoder},
};

use crate::model_image::{MAX_CODEC_WORKING, MAX_PIXELS, exceeds_jpeg_working_memory};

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
const MAX_GIF_FRAME_BYTES: NonZeroU64 = NonZeroU64::new(16 * 1024 * 1024).unwrap();
/// An animation whose first frames are all transparent is not judged further.
const MAX_GIF_FRAMES: usize = 64;
/// Past the full-resolution budget a JPEG decodes at 1/8 scale: every block
/// is still entropy-decoded, only its DC term is transformed. The cap bounds
/// the Huffman work, like the streamed PNG cap.
const MAX_SCALED_JPEG_PIXELS: u64 = MAX_STREAMED_PIXELS;
/// WebP decodes whole frames: the output frame plus the VP8 YUV planes, or
/// the VP8L ARGB scratch and transforms, stay under this per pixel.
const MAX_WEBP_WORKING: u64 = MAX_CODEC_WORKING;
const WEBP_BYTES_PER_PIXEL: u64 = 12;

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
    options.set_memory_limit(gif::MemoryLimit::Bytes(MAX_GIF_FRAME_BYTES));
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

fn probe_webp(bytes: &[u8]) -> Result<Probe, String> {
    let decoder = match WebPDecoder::new(Cursor::new(bytes)) {
        Ok(decoder) => decoder,
        Err(error) => return unrenderable(error),
    };
    let (width, height) = decoder.dimensions();
    if u64::from(width) * u64::from(height) * WEBP_BYTES_PER_PIXEL > MAX_WEBP_WORKING {
        return Ok(Probe::Unchecked);
    }
    // An animation decodes its first frame composited onto the canvas.
    let animated = decoder.has_animation();
    let channels = usize::from(decoder.color_type().channel_count());
    let size = usize::try_from(decoder.total_bytes()).map_err(|e| e.to_string())?;
    let mut pixels = vec![0; size];
    if let Err(error) = decoder.read_image(&mut pixels) {
        return unrenderable(error);
    }
    if visible(&pixels, channels) {
        Ok(Probe::Decoded)
    } else if animated {
        // Later frames may draw; only the first is decoded.
        Ok(Probe::Unchecked)
    } else {
        Err(NO_VISIBLE_PIXEL.into())
    }
}

/// A capability gap in a decoder is not evidence about the file.
fn unrenderable(error: ImageError) -> Result<Probe, String> {
    match error {
        ImageError::Unsupported(_) | ImageError::Limits(_) => Ok(Probe::Unchecked),
        error => Err(error.to_string()),
    }
}

/// DCT coefficients a progressive frame holds until its last scan: two bytes
/// per sample, padded to whole MCUs, for every component. `None` when the
/// frame header cannot be found.
fn jpeg_coefficient_bytes(bytes: &[u8]) -> Option<u64> {
    for (marker, segment) in crate::image_inspect::jpeg_header_segments(bytes) {
        // SOF0–SOF15, less DHT (C4), JPG (C8) and DAC (CC).
        if (0xC0..=0xCF).contains(&marker) && !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
            let height = u64::from(u16::from_be_bytes(*segment.get(1..3)?.as_array()?));
            let width = u64::from(u16::from_be_bytes(*segment.get(3..5)?.as_array()?));
            let count = usize::from(*segment.get(5)?);
            let factors: Vec<(u64, u64)> = segment
                .get(6..6 + 3 * count)?
                .as_chunks::<3>()
                .0
                .iter()
                .map(|[_, factor, _]| (u64::from(factor >> 4), u64::from(factor & 0x0F)))
                .collect();
            let h_max = factors.iter().map(|f| f.0).max()?.max(1);
            let v_max = factors.iter().map(|f| f.1).max()?.max(1);
            let mcus = width.div_ceil(8 * h_max) * height.div_ceil(8 * v_max);
            return Some(factors.iter().map(|(h, v)| mcus * h * v * 64 * 2).sum());
        }
    }
    None
}

fn probe_scaled_jpeg(bytes: &[u8]) -> Result<Probe, String> {
    use jpeg_decoder::{CodingProcess, Decoder, Error};
    let unrenderable = |error: Error| match error {
        Error::Unsupported(_) | Error::Internal(_) => Ok(Probe::Unchecked),
        error => Err(error.to_string()),
    };
    let mut decoder = Decoder::new(Cursor::new(bytes));
    if let Err(error) = decoder.read_info() {
        return unrenderable(error);
    }
    let info = decoder.info().ok_or("JPEG header has no frame")?;
    if u64::from(info.width) * u64::from(info.height) > MAX_SCALED_JPEG_PIXELS {
        return Ok(Probe::Unchecked);
    }
    match info.coding_process {
        CodingProcess::Lossless => return Ok(Probe::Unchecked),
        // Sequential scans stream MCU rows into scaled planes; progressive
        // scans keep the whole frame's coefficients until the last scan.
        CodingProcess::DctProgressive
            if jpeg_coefficient_bytes(bytes).is_none_or(|b| b > MAX_CODEC_WORKING) =>
        {
            return Ok(Probe::Unchecked);
        }
        _ => {}
    }
    if let Err(error) = decoder.scale(1, 1) {
        return unrenderable(error);
    }
    decoder.set_max_decoding_buffer_size(MAX_CODEC_WORKING as usize);
    match decoder.decode() {
        // JPEG has no alpha: decoded pixels are visible.
        Ok(_) => Ok(Probe::Decoded),
        Err(error) => unrenderable(error),
    }
}

fn probe_jpeg(bytes: &[u8]) -> Result<Probe, String> {
    let decoder = match JpegDecoder::new(Cursor::new(bytes)) {
        Ok(decoder) => decoder,
        Err(error) => return unrenderable(error),
    };
    let (width, height) = decoder.dimensions();
    if u64::from(width) * u64::from(height) > MAX_PIXELS
        || exceeds_jpeg_working_memory(width, height)
    {
        return probe_scaled_jpeg(bytes);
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
/// with a visible pixel. `Ok("unchecked")`: the format (AVIF, HEIC) or size is
/// outside the bounded decoders. `Err(reason)`: the bytes do not render.
pub fn probe_image_render(bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > MAX_PROBE_SOURCE {
        return Ok(Probe::Unchecked.tag());
    }
    let probe = match image::guess_format(bytes) {
        Ok(image::ImageFormat::Png) => probe_png(bytes),
        Ok(image::ImageFormat::Gif) => probe_gif(bytes),
        Ok(image::ImageFormat::Jpeg) => probe_jpeg(bytes),
        Ok(image::ImageFormat::WebP) => probe_webp(bytes),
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
        while let Some(header) = png.get(offset..offset + 8)
            && let Some(&len_bytes) = header[..4].as_array()
        {
            let length = u32::from_be_bytes(len_bytes) as usize;
            let next = offset + 12 + length;
            if &header[4..8] == b"IDAT" {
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
        while let Some(header) = png.get(offset..offset + 8)
            && let Some(&len_bytes) = header[..4].as_array()
            && let Some(&kind) = header[4..8].as_array()
        {
            let length = u32::from_be_bytes(len_bytes) as usize;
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

    /// A 1×1 lossy (VP8) WebP; the encoder in `image` is lossless-only.
    const LOSSY_WEBP: [u8; 42] = [
        0x52, 0x49, 0x46, 0x46, 0x22, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38,
        0x20, 0x16, 0x00, 0x00, 0x00, 0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a, 0x01, 0x00, 0x01, 0x00,
        0x0e, 0xc0, 0xfe, 0x25, 0xa4, 0x00, 0x03, 0x70, 0x00, 0x00, 0x00, 0x00,
    ];

    fn noisy(width: u32, height: u32) -> RgbImage {
        RgbImage::from_fn(width, height, |x, y| {
            Rgb([(x * 7 + y) as u8, (y * 13) as u8, (x ^ y) as u8])
        })
    }

    fn progressive_jpeg(image: &RgbImage) -> Vec<u8> {
        let mut out = Vec::new();
        let mut encoder = jpeg_encoder::Encoder::new(&mut out, 80);
        encoder.set_progressive(true);
        encoder.set_sampling_factor(jpeg_encoder::SamplingFactor::F_2_2);
        encoder
            .encode(
                image.as_raw(),
                image.width() as u16,
                image.height() as u16,
                jpeg_encoder::ColorType::Rgb,
            )
            .unwrap();
        out
    }

    #[test]
    fn webp_decodes_lossless_and_lossy() {
        assert_eq!(
            probe_image_render(&opaque(ImageFormat::WebP)).unwrap(),
            RENDER_DECODED
        );
        assert_eq!(probe_image_render(&LOSSY_WEBP).unwrap(), RENDER_DECODED);
        let mut partly = RgbaImage::from_pixel(24, 16, Rgba([0, 0, 0, 0]));
        partly.put_pixel(23, 15, Rgba([0, 0, 0, 1]));
        let partly = encode(DynamicImage::ImageRgba8(partly), ImageFormat::WebP);
        assert_eq!(probe_image_render(&partly).unwrap(), RENDER_DECODED);
    }

    #[test]
    fn transparent_or_corrupt_webp_does_not_render() {
        let transparent = encode(
            DynamicImage::ImageRgba8(RgbaImage::from_pixel(24, 16, Rgba([0, 0, 0, 0]))),
            ImageFormat::WebP,
        );
        assert_eq!(
            probe_image_render(&transparent).unwrap_err(),
            NO_VISIBLE_PIXEL
        );
        let webp = encode(DynamicImage::ImageRgb8(noisy(64, 48)), ImageFormat::WebP);
        assert!(probe_image_render(&webp[..webp.len() / 2]).is_err());
        assert!(probe_image_render(&LOSSY_WEBP[..30]).is_err());
        let mut corrupt = webp.clone();
        corrupt[24..].fill(0xff);
        assert!(probe_image_render(&corrupt).is_err());
    }

    #[test]
    fn large_jpegs_decode_at_reduced_scale() {
        // 6.3 MP: past the full-resolution budget.
        let image = noisy(3000, 2100);
        let baseline = encode(DynamicImage::ImageRgb8(image.clone()), ImageFormat::Jpeg);
        assert_eq!(probe_image_render(&baseline).unwrap(), RENDER_DECODED);
        let progressive = progressive_jpeg(&image);
        assert_eq!(
            jpeg_coefficient_bytes(&progressive),
            // 4:2:0 — four luma blocks and one block per chroma plane per MCU.
            Some(3000u64.div_ceil(16) * 2100u64.div_ceil(16) * 6 * 64 * 2)
        );
        assert_eq!(probe_image_render(&progressive).unwrap(), RENDER_DECODED);
        // Truncated scan data is not every row.
        assert!(probe_image_render(&baseline[..baseline.len() / 2]).is_err());
        assert!(probe_image_render(&progressive[..progressive.len() / 2]).is_err());
    }

    #[test]
    fn unsupported_formats_and_budgets_are_unchecked() {
        let mut png = encode(
            DynamicImage::ImageRgb8(RgbImage::from_pixel(1, 1, Rgb([1, 2, 3]))),
            ImageFormat::Png,
        );
        assert_eq!(probe_image_render(&png).unwrap(), RENDER_DECODED);
        png.resize(MAX_PROBE_SOURCE + 1, 0);
        assert_eq!(probe_image_render(&png).unwrap(), RENDER_UNCHECKED);

        // HEIC stays header-only.
        assert_eq!(
            probe_image_render(b"\0\0\0\x18ftypheic\0\0\0\0heicmif1").unwrap(),
            RENDER_UNCHECKED
        );
        // A WebP frame past the working-memory budget.
        let wide = encode(
            DynamicImage::ImageRgb8(RgbImage::from_pixel(2100, 2100, Rgb([1, 2, 3]))),
            ImageFormat::WebP,
        );
        assert_eq!(probe_image_render(&wide).unwrap(), RENDER_UNCHECKED);
    }

    #[test]
    fn jpeg_coefficient_bytes_skips_standalone_markers_and_stops_at_sos_or_eoi() {
        let progressive = progressive_jpeg(&noisy(64, 48));
        let expected = jpeg_coefficient_bytes(&progressive).expect("progressive SOF");
        // Insert standalone TEM (0x01) and RST0 (0xD0) markers right after SOI.
        let mut with_standalone = b"\xff\xd8\xff\x01\xff\xd0".to_vec();
        with_standalone.extend_from_slice(&progressive[2..]);
        assert_eq!(jpeg_coefficient_bytes(&with_standalone), Some(expected));

        // SOS (0xDA) or EOI (0xD9) before SOF must stop scanning instead of reading past them.
        assert_eq!(
            jpeg_coefficient_bytes(
                b"\xff\xd8\xff\xda\x00\x02\xff\xc2\x00\x0b\x08\x00\x10\x00\x10\x01\x01\x11\x00"
            ),
            None
        );
        assert_eq!(
            jpeg_coefficient_bytes(
                b"\xff\xd8\xff\xd9\xff\xc2\x00\x0b\x08\x00\x10\x00\x10\x01\x01\x11\x00"
            ),
            None
        );
    }
}
