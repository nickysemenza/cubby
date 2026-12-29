//! Take a representative opaque pixel from a bounded, already-isolated PNG.

use std::io::Cursor;

use png::{BitDepth, ColorType, Decoder, Limits, Transformations};

const MAX_SOURCE_BYTES: usize = 6 * 1024 * 1024;
const MAX_EDGE: u32 = 2_048;
const MAX_DECODER_BYTES: usize = 8 * 1024 * 1024;
const MAX_INTERLACED_BYTES: usize = 16 * 1024 * 1024;
const SHADE_SPREAD: u8 = 24;

/// Returns a shade only when one compact group accounts for most opaque pixels.
/// The caller must separately establish that the cutout and color family agree.
#[cfg_attr(feature = "wasm", wasm_bindgen::prelude::wasm_bindgen)]
pub fn sample_garment_swatch(bytes: &[u8]) -> Option<String> {
    if bytes.len() > MAX_SOURCE_BYTES {
        return None;
    }
    let mut decoder = Decoder::new(Cursor::new(bytes));
    decoder.set_limits(Limits {
        bytes: MAX_DECODER_BYTES,
    });
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    decoder.set_transformations(Transformations::EXPAND);
    let header = decoder.read_header_info().ok()?;
    let (width, height, interlaced) = (header.width, header.height, header.interlaced);
    if width > MAX_EDGE || height > MAX_EDGE {
        return None;
    }
    let mut reader = decoder.read_info().ok()?;
    if reader.info().is_animated() {
        return None;
    }
    let (color, depth) = reader.output_color_type();
    let channels = match color {
        ColorType::GrayscaleAlpha => 2,
        ColorType::Rgba => 4,
        _ => return None,
    };
    let channel_bytes = match depth {
        BitDepth::Eight => 1,
        BitDepth::Sixteen => 2,
        _ => return None,
    };
    let stride = width.max(height).div_ceil(160).max(1) as usize;
    let mut buckets = [0u32; 512];
    let mut sampled = Vec::new();
    let mut clear = 0;
    let mut sample_row = |row: &[u8]| {
        for pixel in row.chunks_exact(channels * channel_bytes).step_by(stride) {
            let channel = |index: usize| {
                if channel_bytes == 1 {
                    return pixel[index];
                }
                let value = u16::from_be_bytes([pixel[index * 2], pixel[index * 2 + 1]]);
                // Match the rounded conversion used by image's RGBA8 decoder path.
                ((u32::from(value) + 128) / 257) as u8
            };
            let a = channel(channels - 1);
            if a <= 16 {
                clear += 1;
            }
            if a < 248 {
                continue;
            }
            let r = channel(0);
            let [r, g, b] = if channels == 4 {
                [r, channel(1), channel(2)]
            } else {
                [r; 3]
            };
            let bin = ((r as usize) >> 5) << 6 | ((g as usize) >> 5) << 3 | ((b as usize) >> 5);
            buckets[bin] += 1;
            sampled.push(([r, g, b], bin));
        }
    };
    if interlaced {
        // Adam7 passes do not arrive in row order. Keep this full-frame fallback bounded.
        let size = reader
            .output_buffer_size()
            .filter(|&size| size <= MAX_INTERLACED_BYTES)?;
        let mut frame = vec![0; size];
        let info = reader.next_frame(&mut frame).ok()?;
        for row in frame.chunks_exact(info.line_size).step_by(stride) {
            sample_row(row);
        }
    } else {
        for y in 0..height as usize {
            let row = reader.next_row().ok()??;
            if y % stride == 0 {
                sample_row(row.data());
            }
        }
        // Read through the end of the image data, where the decoder verifies the IDAT trailer.
        if reader.next_row().ok()?.is_some() {
            return None;
        }
    }
    let [red, green, blue] = dominant_opaque_shade(&sampled, clear, &buckets)?;
    Some(format!("#{red:02X}{green:02X}{blue:02X}"))
}

fn dominant_opaque_shade(
    sampled: &[([u8; 3], usize)],
    clear: usize,
    buckets: &[u32; 512],
) -> Option<[u8; 3]> {
    if sampled.len() < 128 || clear < sampled.len().div_ceil(9) {
        return None;
    }
    let (peak, _) = buckets.iter().enumerate().max_by_key(|&(_, count)| count)?;
    let mut sums = [0u32; 3];
    for &(rgb, _) in sampled.iter().filter(|&&(_, bin)| bin == peak) {
        for (sum, channel) in sums.iter_mut().zip(rgb) {
            *sum += u32::from(channel);
        }
    }
    let center = sums.map(|sum| (sum / buckets[peak]) as u8);
    let agreeing = |sample: &&([u8; 3], usize)| {
        sample
            .0
            .iter()
            .zip(center)
            .all(|(channel, target)| channel.abs_diff(target) <= SHADE_SPREAD)
    };
    if sampled.iter().filter(agreeing).count() * 10 < sampled.len() * 7 {
        return None;
    }
    sampled
        .iter()
        .filter(agreeing)
        .min_by_key(|sample| {
            sample
                .0
                .iter()
                .zip(center)
                .map(|(channel, target)| u32::from(channel.abs_diff(target)))
                .sum::<u32>()
        })
        .map(|(rgb, _)| *rgb)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};

    fn encode(pixels: RgbaImage) -> Vec<u8> {
        let mut encoded = Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(pixels)
            .write_to(&mut encoded, ImageFormat::Png)
            .unwrap();
        encoded.into_inner()
    }

    #[test]
    fn samples_opaque_pixels_and_ignores_transparent_edges() {
        let pixels = RgbaImage::from_fn(50, 50, |x, _| match x {
            0..=10 => Rgba([240, 230, 210, 0]),
            11..=15 => Rgba([215, 200, 180, 180]),
            _ => Rgba([170, 60, 110, 255]),
        });
        assert_eq!(
            sample_garment_swatch(&encode(pixels)).as_deref(),
            Some("#AA3C6E")
        );
    }

    #[test]
    fn samples_a_full_size_cutout_above_three_mib() {
        let mut noise = 1u32;
        let pixels = RgbaImage::from_fn(2048, 2048, |x, _| match x {
            0..768 => {
                // Invisible RGB channels can occupy most of the encoded bytes.
                noise ^= noise << 13;
                noise ^= noise >> 17;
                noise ^= noise << 5;
                let [r, g, b, _] = noise.to_le_bytes();
                Rgba([r, g, b, 0])
            }
            _ => Rgba([170, 60, 110, 255]),
        });
        let mut encoded = Vec::new();
        let mut encoder = png::Encoder::new(&mut encoded, pixels.width(), pixels.height());
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_filter(png::Filter::NoFilter);
        encoder
            .write_header()
            .unwrap()
            .write_image_data(pixels.as_raw())
            .unwrap();
        assert!(
            (3 * 1024 * 1024 + 1..=6 * 1024 * 1024).contains(&encoded.len()),
            "encoded PNG is {} bytes",
            encoded.len()
        );
        assert_eq!(sample_garment_swatch(&encoded).as_deref(), Some("#AA3C6E"));
    }

    #[test]
    fn refuses_full_frames_and_evenly_split_shades() {
        let opaque = RgbaImage::from_pixel(50, 50, Rgba([42, 42, 42, 255]));
        assert_eq!(sample_garment_swatch(&encode(opaque)), None);
        let split = RgbaImage::from_fn(50, 50, |x, _| match x {
            0..=9 => Rgba([0, 0, 0, 0]),
            10..=29 => Rgba([180, 20, 20, 255]),
            _ => Rgba([30, 30, 170, 255]),
        });
        assert_eq!(sample_garment_swatch(&encode(split)), None);
    }
}
