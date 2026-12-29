#if os(iOS)
    import CoreImage
    import CubbyKit
    import Foundation
    import ImageIO
    import UIKit

    struct WardrobePairingPhoto {
        let data: Data
        let image: CGImage
        let color: String?

        init?(sourceData: Data) {
            guard let source = CGImageSourceCreateWithData(sourceData as CFData, nil) else { return nil }
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 1280,
            ]
            // Encode only pixels, leaving behind source metadata such as EXIF location.
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
                let data = try? ImageEncoding.encode(image, as: .jpeg(quality: 0.82)),
                data.count <= 2_100_000
            else { return nil }
            self.data = data
            self.image = image
            color = Self.approximateColor(of: image)
        }

        private static func approximateColor(of image: CGImage) -> String? {
            let image = CIImage(cgImage: image)
            guard let filter = CIFilter(name: "CIAreaAverage") else { return nil }
            filter.setValue(image, forKey: kCIInputImageKey)
            filter.setValue(CIVector(cgRect: image.extent), forKey: kCIInputExtentKey)
            guard let average = filter.outputImage else { return nil }

            var rgba = [UInt8](repeating: 0, count: 4)
            CIContext().render(
                average, toBitmap: &rgba, rowBytes: 4, bounds: CGRect(x: 0, y: 0, width: 1, height: 1),
                format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())

            // token-ok: Convert the sampled photo pixel to HSV for matching, independent of UI colors.
            let color = UIColor(
                red: CGFloat(rgba[0]) / 255, green: CGFloat(rgba[1]) / 255, blue: CGFloat(rgba[2]) / 255,
                alpha: 1)
            var hue: CGFloat = 0, saturation: CGFloat = 0, brightness: CGFloat = 0, alpha: CGFloat = 0
            guard color.getHue(&hue, saturation: &saturation, brightness: &brightness, alpha: &alpha) else {
                return nil
            }
            if brightness < 0.18 { return "black" }
            if saturation < 0.14 { return brightness > 0.83 ? "white" : "gray" }
            if brightness < 0.45 && hue > 0.53 && hue < 0.72 { return "navy" }
            if brightness < 0.55 && hue < 0.15 { return "brown" }
            switch hue {
            case ..<0.04, 0.96...: return "red"
            case ..<0.10: return "orange"
            case ..<0.18: return "yellow"
            case ..<0.48: return "green"
            case ..<0.72: return "blue"
            case ..<0.86: return "purple"
            default: return "pink"
            }
        }
    }
#endif
