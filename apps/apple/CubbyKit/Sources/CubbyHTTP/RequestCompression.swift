import Foundation
import zlib

/// Gzip for large request bodies. JSON pages of Health readings repeat their keys and sources, so
/// upload size, not the server, limits how fast a long import runs.
package enum RequestCompression {
    /// Smaller bodies gain less than the work costs.
    static let minimumBytes = 64 * 1024

    /// Off the caller's actor: a page takes several milliseconds. Nil sends the body as it is.
    @concurrent static func gzipIfLarge(_ body: Data) async -> Data? {
        guard body.count >= minimumBytes else { return nil }
        guard let compressed = gzip(body), compressed.count < body.count else { return nil }
        return compressed
    }

    package static func gzip(_ body: Data) -> Data? {
        var stream = z_stream()
        // 15 window bits plus 16 selects the gzip wrapper, which Workers can decode.
        guard
            deflateInit2_(
                &stream, Z_BEST_SPEED, Z_DEFLATED, 15 + 16, 8, Z_DEFAULT_STRATEGY, ZLIB_VERSION,
                Int32(MemoryLayout<z_stream>.size)) == Z_OK
        else { return nil }
        defer { deflateEnd(&stream) }
        var output = Data(count: Int(deflateBound(&stream, uLong(body.count))))
        let status = body.withUnsafeBytes { input in
            output.withUnsafeMutableBytes { buffer in
                stream.next_in = UnsafeMutablePointer(
                    mutating: input.bindMemory(to: Bytef.self).baseAddress)
                stream.avail_in = uInt(input.count)
                stream.next_out = buffer.bindMemory(to: Bytef.self).baseAddress
                stream.avail_out = uInt(buffer.count)
                return deflate(&stream, Z_FINISH)
            }
        }
        guard status == Z_STREAM_END else { return nil }
        let written = Int(stream.total_out)
        guard written > 0 else { return Data() }
        return output.withUnsafeBytes { buffer in
            guard let baseAddress = buffer.baseAddress else { return Data() }
            return Data(bytes: baseAddress, count: written)
        }
    }
}
