//! Take a representative opaque pixel from a bounded, already-isolated PNG.

use std::io::Cursor;

use image::{DynamicImage, ImageDecoder, Limits, RgbaImage, codecs::png::PngDecoder};

const MAX_SOURCE_BYTES: usize = 3 * 1024 * 1024;
const MAX_PIXELS: u64 = 2_000_000;
const SHADE_SPREAD: u8 = 24;

/// Returns a shade only when one compact group accounts for most opaque pixels.
/// The caller must separately establish that the cutout and color family agree.
#[cfg_attr(feature = "wasm", wasm_bindgen::prelude::wasm_bindgen)]
pub fn sample_garment_swatch(bytes: &[u8]) -> Option<String> {
    if bytes.len() > MAX_SOURCE_BYTES {
        return None;
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(2_048);
    limits.max_image_height = Some(2_048);
    limits.max_alloc = Some(MAX_PIXELS * 8);
    let decoder = PngDecoder::with_limits(Cursor::new(bytes), limits).ok()?;
    let (width, height) = decoder.dimensions();
    if !decoder.color_type().has_alpha()
        || u64::from(width) * u64::from(height) > MAX_PIXELS
        || decoder.is_apng().ok()?
    {
        return None;
    }
    let pixels = DynamicImage::from_decoder(decoder).ok()?.into_rgba8();
    let [red, green, blue] = dominant_opaque_shade(&pixels)?;
    Some(format!("#{red:02X}{green:02X}{blue:02X}"))
}

fn dominant_opaque_shade(pixels: &RgbaImage) -> Option<[u8; 3]> {
    let stride = pixels.width().max(pixels.height()).div_ceil(160).max(1) as usize;
    let mut buckets = [0u32; 512];
    let mut sampled = Vec::new();
    let mut clear = 0;
    for y in (0..pixels.height()).step_by(stride) {
        for x in (0..pixels.width()).step_by(stride) {
            let [r, g, b, a] = pixels.get_pixel(x, y).0;
            if a <= 16 {
                clear += 1;
            }
            if a < 248 {
                continue;
            }
            let bin = ((r as usize) >> 5) << 6 | ((g as usize) >> 5) << 3 | ((b as usize) >> 5);
            buckets[bin] += 1;
            sampled.push(([r, g, b], bin));
        }
    }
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
    use image::{ImageFormat, Rgba};

    #[test]
    fn samples_opaque_pixels_and_ignores_transparent_edges() {
        let pixels = RgbaImage::from_fn(50, 50, |x, _| match x {
            0..=10 => Rgba([240, 230, 210, 0]),
            11..=15 => Rgba([215, 200, 180, 180]),
            _ => Rgba([170, 60, 110, 255]),
        });
        let mut encoded = Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(pixels)
            .write_to(&mut encoded, ImageFormat::Png)
            .unwrap();
        assert_eq!(
            sample_garment_swatch(encoded.get_ref()).as_deref(),
            Some("#AA3C6E")
        );
    }

    #[test]
    fn refuses_full_frames_and_evenly_split_shades() {
        let opaque = RgbaImage::from_pixel(50, 50, Rgba([42, 42, 42, 255]));
        assert_eq!(dominant_opaque_shade(&opaque), None);
        let split = RgbaImage::from_fn(50, 50, |x, _| match x {
            0..=9 => Rgba([0, 0, 0, 0]),
            10..=29 => Rgba([180, 20, 20, 255]),
            _ => Rgba([30, 30, 170, 255]),
        });
        assert_eq!(dominant_opaque_shade(&split), None);
    }
}
