import Accelerate
import CoreVideo

/// One channel of a bounded-resolution image, row-major and tightly packed.
struct MattePlane: Sendable {
    let width: Int
    let height: Int
    var values: [Float]

    init(width: Int, height: Int, values: [Float]) {
        precondition(values.count == width * height)
        self.width = width
        self.height = height
        self.values = values
    }

    init(width: Int, height: Int, repeating value: Float = 0) {
        self.init(
            width: width, height: height, values: [Float](repeating: value, count: width * height))
    }

    func boxMinimum(radius: Int) -> MattePlane { morphology(radius: radius, vImageMin_PlanarF) }
    func boxMaximum(radius: Int) -> MattePlane { morphology(radius: radius, vImageMax_PlanarF) }

    private typealias Morphology = (
        UnsafePointer<vImage_Buffer>, UnsafePointer<vImage_Buffer>, UnsafeMutableRawPointer?,
        vImagePixelCount, vImagePixelCount, vImagePixelCount, vImagePixelCount, vImage_Flags
    ) -> vImage_Error

    private func morphology(radius: Int, _ operation: Morphology) -> MattePlane {
        guard radius > 0 else { return self }
        var source = values
        var result = self
        let side = vImagePixelCount(radius * 2 + 1)
        source.withUnsafeMutableBytes { input in
            result.values.withUnsafeMutableBytes { output in
                var from = vImage_Buffer(
                    data: input.baseAddress, height: vImagePixelCount(height),
                    width: vImagePixelCount(width), rowBytes: width * MemoryLayout<Float>.stride)
                var to = vImage_Buffer(
                    data: output.baseAddress, height: vImagePixelCount(height),
                    width: vImagePixelCount(width), rowBytes: width * MemoryLayout<Float>.stride)
                _ = operation(&from, &to, nil, 0, 0, side, side, vImage_Flags(kvImageNoFlags))
            }
        }
        return result
    }

    /// One channel of a pixel buffer, 0...1 whatever the storage format.
    init(_ buffer: CVPixelBuffer) {
        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        self.init(width: CVPixelBufferGetWidth(buffer), height: CVPixelBufferGetHeight(buffer))
        guard let base = CVPixelBufferGetBaseAddress(buffer) else { return }
        let bytesPerRow = CVPixelBufferGetBytesPerRow(buffer)
        let format = CVPixelBufferGetPixelFormatType(buffer)
        for y in 0..<height {
            let row = base + y * bytesPerRow
            for x in 0..<width {
                values[y * width + x] =
                    switch format {
                    case kCVPixelFormatType_OneComponent32Float:
                        row.assumingMemoryBound(to: Float.self)[x]
                    case kCVPixelFormatType_OneComponent16Half:
                        Float(row.assumingMemoryBound(to: Float16.self)[x])
                    default: Float(row.assumingMemoryBound(to: UInt8.self)[x]) / 255
                    }
            }
        }
    }

    func cropped(x: Int, y: Int, width: Int, height: Int) -> MattePlane {
        var result: [Float] = []
        result.reserveCapacity(width * height)
        for row in y..<(y + height) {
            let start = row * self.width + x
            result.append(contentsOf: values[start..<(start + width)])
        }
        return MattePlane(width: width, height: height, values: result)
    }

    /// The smallest rectangle holding every value above the threshold.
    func bounds(above threshold: Float) -> CGRect? {
        var minX = width
        var maxX = -1
        var minY = height
        var maxY = -1
        for y in 0..<height {
            for x in 0..<width where values[y * width + x] > threshold {
                minX = min(minX, x)
                maxX = max(maxX, x)
                minY = min(minY, y)
                maxY = y
            }
        }
        guard maxX >= 0 else { return nil }
        return CGRect(x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1)
    }

    func scaled(width: Int, height: Int) -> MattePlane {
        guard width != self.width || height != self.height else { return self }
        var source = values
        var result = MattePlane(width: width, height: height)
        source.withUnsafeMutableBytes { input in
            result.values.withUnsafeMutableBytes { output in
                var from = vImage_Buffer(
                    data: input.baseAddress, height: vImagePixelCount(self.height),
                    width: vImagePixelCount(self.width),
                    rowBytes: self.width * MemoryLayout<Float>.stride)
                var to = vImage_Buffer(
                    data: output.baseAddress, height: vImagePixelCount(height),
                    width: vImagePixelCount(width), rowBytes: width * MemoryLayout<Float>.stride)
                _ = vImageScale_PlanarF(&from, &to, nil, vImage_Flags(kvImageEdgeExtend))
            }
        }
        // The resampling filter overshoots at hard edges.
        for i in result.values.indices { result.values[i] = max(0, min(1, result.values[i])) }
        return result
    }

    /// Mean over a square window, clamped at the borders. Cost does not depend on the radius.
    func boxMean(radius: Int) -> MattePlane {
        guard radius > 0 else { return self }
        var rows = self
        values.withUnsafeBufferPointer { input in
            rows.values.withUnsafeMutableBufferPointer { output in
                for y in 0..<height {
                    let start = y * width
                    var sum: Float = 0
                    for x in 0..<min(radius, width) { sum += input[start + x] }
                    var count = Float(min(radius, width))
                    for x in 0..<width {
                        if x + radius < width {
                            sum += input[start + x + radius]
                            count += 1
                        }
                        if x - radius - 1 >= 0 {
                            sum -= input[start + x - radius - 1]
                            count -= 1
                        }
                        output[start + x] = sum / count
                    }
                }
            }
        }
        var result = self
        var sums = [Float](repeating: 0, count: width)
        rows.values.withUnsafeBufferPointer { input in
            result.values.withUnsafeMutableBufferPointer { output in
                for y in 0..<min(radius, height) {
                    for x in 0..<width { sums[x] += input[y * width + x] }
                }
                var count = Float(min(radius, height))
                for y in 0..<height {
                    if y + radius < height {
                        for x in 0..<width { sums[x] += input[(y + radius) * width + x] }
                        count += 1
                    }
                    if y - radius - 1 >= 0 {
                        for x in 0..<width { sums[x] -= input[(y - radius - 1) * width + x] }
                        count -= 1
                    }
                    let scale = 1 / count
                    for x in 0..<width { output[y * width + x] = sums[x] * scale }
                }
            }
        }
        return result
    }
}

/// Combines Vision's coarse foreground mask with two full-resolution segmentations, one of the
/// item and one of the surface around it, into a clean cutout matte.
///
/// Neither segmentation is enough alone. The item's own leaves out hang tags, thin cords and
/// belts that lie apart from the main shape. The surface's covers cast shadows and shows
/// through openings, which is what Vision's mask gets wrong, and leaves out everything lying on
/// it, including things that are not the item. So a pixel is removed only when the surface
/// claims it more strongly than the item does, and Vision's mask settles whatever neither claims.
enum SubjectMatte {
    struct Result: Sendable {
        /// Straight-alpha RGBA, with background color removed from the edge.
        var pixels: [UInt8]
        /// Share of Vision's foreground that refinement removed.
        var removedShare: Double
        /// False when refinement was implausible and Vision's mask was kept.
        var refined: Bool
        /// The smallest rectangle holding every visible pixel.
        var bounds: CGRect?
    }

    /// The surface claiming nearly the whole subject means it cannot be told from the subject.
    static let maximumRemovedShare = 0.7

    /// How much Vision's mask counts against the segmentations, which reach 1 where they are sure.
    private static let visionWeight: Float = 0.15

    /// - Parameters:
    ///   - pixels: opaque RGBA source pixels.
    ///   - vision: Vision's foreground mask scaled to the source.
    ///   - item: segmentation seeded from the inside of `vision`, in 0...1.
    ///   - surroundings: segmentation seeded from well outside `vision`, in 0...1.
    ///   - maskCell: source pixels covered by one native pixel of Vision's mask, which is how
    ///     far its outline can be from the real one.
    static func refine(
        pixels: [UInt8], vision: MattePlane, item: MattePlane, surroundings: MattePlane,
        maskCell: Double
    ) -> Result {
        let reach = max(2, Int((maskCell * 2.5).rounded(.up)))
        let nearSubject = vision.boxMaximum(radius: reach)
        var alpha = MattePlane(width: vision.width, height: vision.height)
        for i in alpha.values.indices {
            let prior = visionWeight * vision.values[i]
            let claimed = max(0, item.values[i]) + prior
            let share = claimed / (claimed + max(0, surroundings.values[i]) + visionWeight - prior)
            let value = min(smoothstep(0.3, 0.5, share), min(1, nearSubject.values[i] * 2))
            alpha.values[i] = value
        }
        keepDoubtfulPatches(&alpha, vision: vision, surroundings: surroundings)

        var remaining = 0.0
        var total = 0.0
        for i in alpha.values.indices {
            total += Double(vision.values[i])
            remaining += Double(min(alpha.values[i], vision.values[i]))
        }
        let removedShare = total > 0 ? 1 - remaining / total : 0
        let refined = removedShare <= maximumRemovedShare
        let matte = refined ? alpha : vision
        return Result(
            pixels: decontaminated(pixels: pixels, alpha: matte),
            removedShare: removedShare, refined: refined, bounds: matte.bounds(above: 0.02))
    }

    /// A hanger loop or cord too fine for the segmentations leaves a small removed patch that
    /// the surface claims without conviction. Vision saw something there, so its mask stands.
    private static func keepDoubtfulPatches(
        _ alpha: inout MattePlane, vision: MattePlane, surroundings: MattePlane
    ) {
        var removed = vision
        for i in removed.values.indices {
            removed.values[i] = vision.values[i] > 0.5 && alpha.values[i] < 0.5 ? 1 : 0
        }
        // Opening drops the rim where Vision's outline is merely looser.
        let limit = alpha.values.count / 3500
        var doubtful = MattePlane(width: alpha.width, height: alpha.height)
        forEachRegion(in: removed.boxMinimum(radius: 3), above: 0.5) { region in
            guard region.count < limit else { return }
            var claim: Float = 0
            for i in region { claim += surroundings.values[Int(i)] }
            guard claim < Float(region.count) * 0.75 else { return }
            for i in region { doubtful.values[Int(i)] = 1 }
        }
        let restored = doubtful.boxMaximum(radius: 5)
        for i in alpha.values.indices where restored.values[i] > 0 {
            alpha.values[i] = max(alpha.values[i], vision.values[i])
        }
    }

    /// Visits each 4-connected region of values above the threshold, as pixel indices.
    private static func forEachRegion(
        in plane: MattePlane, above threshold: Float,
        _ body: (_ region: [Int32]) -> Void
    ) {
        let width = plane.width
        let height = plane.height
        var pending = plane.values.map { $0 > threshold }
        var region: [Int32] = []
        for start in pending.indices where pending[start] {
            region.removeAll(keepingCapacity: true)
            region.append(Int32(start))
            pending[start] = false
            var next = 0
            while next < region.count {
                let i = Int(region[next])
                next += 1
                let x = i % width
                let y = i / width
                if x > 0, pending[i - 1] {
                    pending[i - 1] = false
                    region.append(Int32(i - 1))
                }
                if x + 1 < width, pending[i + 1] {
                    pending[i + 1] = false
                    region.append(Int32(i + 1))
                }
                if y > 0, pending[i - width] {
                    pending[i - width] = false
                    region.append(Int32(i - width))
                }
                if y + 1 < height, pending[i + width] {
                    pending[i + width] = false
                    region.append(Int32(i + width))
                }
            }
            body(region)
        }
    }

    /// Edge pixels mix item and table. Repaint them with the color of the nearest solid item
    /// pixels so no table color survives over another background.
    private static func decontaminated(pixels: [UInt8], alpha: MattePlane) -> [UInt8] {
        let width = alpha.width
        let height = alpha.height
        let interior = alpha.boxMinimum(radius: 2)
        // A cord too thin to have an interior keeps its own color rather than a distant one.
        let nearInterior = interior.boxMaximum(radius: 5)
        let softened = alpha.boxMean(radius: 2)
        var weight = MattePlane(width: width, height: height)
        for i in weight.values.indices { weight.values[i] = interior.values[i] > 0.97 ? 1 : 0 }
        let item = FilledColor(pixels: pixels, weight: weight)
        var result = pixels
        for y in 0..<height {
            for x in 0..<width {
                let i = y * width + x
                let opacity = alpha.values[i]
                let replacement = nearInterior.values[i] * min(1, max(0, (1 - softened.values[i]) * 2.5))
                if opacity > 0, replacement > 0 {
                    let color = item.color(x: x, y: y)
                    for c in 0..<3 {
                        let own = Float(pixels[i * 4 + c]) / 255
                        let mixed = own + (color[c] - own) * replacement
                        result[i * 4 + c] = UInt8(max(0, min(255, mixed * 255 + 0.5)))
                    }
                }
                result[i * 4 + 3] = UInt8(max(0, min(255, opacity * 255 + 0.5)))
            }
        }
        return result
    }

    /// Weighted color, extended into zero-weight areas from progressively coarser averages.
    private struct FilledColor {
        private let width: Int
        private let colors: [SIMD4<Float>]

        init(pixels: [UInt8], weight: MattePlane) {
            var base = [SIMD4<Float>](repeating: .zero, count: weight.values.count)
            for i in base.indices where weight.values[i] > 0 {
                base[i] =
                    SIMD4(
                        Float(pixels[i * 4]) / 255, Float(pixels[i * 4 + 1]) / 255,
                        Float(pixels[i * 4 + 2]) / 255, 1) * weight.values[i]
            }
            var layers = [(width: weight.width, height: weight.height, sums: base)]
            while let last = layers.last, last.width > 1 || last.height > 1 {
                let w = (last.width + 1) / 2
                let h = (last.height + 1) / 2
                var sums = [SIMD4<Float>](repeating: .zero, count: w * h)
                for y in 0..<last.height {
                    for x in 0..<last.width {
                        sums[(y / 2) * w + x / 2] += last.sums[y * last.width + x]
                    }
                }
                layers.append((w, h, sums))
            }
            var coarse = layers.removeLast()
            coarse.sums = coarse.sums.map { $0.w > 0 ? $0 / $0.w : .zero }
            while let layer = layers.popLast() {
                var filled = layer.sums
                for y in 0..<layer.height {
                    for x in 0..<layer.width {
                        let i = y * layer.width + x
                        if filled[i].w > 0 {
                            filled[i] /= filled[i].w
                        } else {
                            filled[i] = Self.sample(
                                coarse.sums, coarse.width, coarse.height,
                                (Float(x) + 0.5) / 2 - 0.5, (Float(y) + 0.5) / 2 - 0.5)
                        }
                    }
                }
                coarse = (layer.width, layer.height, filled)
            }
            width = coarse.width
            colors = coarse.sums
        }

        func color(x: Int, y: Int) -> SIMD4<Float> { colors[y * width + x] }

        private static func sample(
            _ colors: [SIMD4<Float>], _ width: Int, _ height: Int, _ x: Float, _ y: Float
        ) -> SIMD4<Float> {
            let cx = max(0, min(Float(width - 1), x))
            let cy = max(0, min(Float(height - 1), y))
            let x0 = Int(cx)
            let y0 = Int(cy)
            let x1 = min(width - 1, x0 + 1)
            let y1 = min(height - 1, y0 + 1)
            let fx = cx - Float(x0)
            let fy = cy - Float(y0)
            let top = colors[y0 * width + x0] * (1 - fx) + colors[y0 * width + x1] * fx
            let bottom = colors[y1 * width + x0] * (1 - fx) + colors[y1 * width + x1] * fx
            return top * (1 - fy) + bottom * fy
        }
    }

    private static func smoothstep(_ low: Float, _ high: Float, _ value: Float) -> Float {
        let t = max(0, min(1, (value - low) / (high - low)))
        return t * t * (3 - 2 * t)
    }
}
