import CoreGraphics
import CubbyKit
import Foundation
import Photos

/// Selection intent is committed before PhotoKit starts downloading originals. Preparation
/// can therefore restart after termination; a failed asset remains named in the selection.
package nonisolated struct PhotoImportSelectionCheckpoint: Codable {
    package nonisolated struct Entry: Codable {
        package var id: String
        package var assetIdentifier: String?
        package var fileURL: URL?
        package var filename: String?
        package var capturedAt: Date?
    }
    package var entries: [Entry]
    package var runID: RunShortcode?
    package var createRun: PhotoImportCreateRunInput?
    package var cancelled = false
    package var notificationsRequested = false

    package nonisolated struct Unavailable: Identifiable {
        package let entry: Entry
        package let error: String
        package var id: String { entry.id }
    }

    package nonisolated struct Recovery {
        package var items: [PhotoSelectionItem] = []
        package var unavailable: [Unavailable] = []
    }

    private enum RecoveryError: LocalizedError {
        case missingSource

        var errorDescription: String? { "The saved selection has no photo source." }
    }

    package static func prepare(
        items: [PhotoSelectionItem], runID: RunShortcode?, createRun: PhotoImportCreateRunInput?,
        notificationsRequested: Bool, at url: URL
    ) throws -> Self {
        let directory = url.deletingPathExtension().appendingPathExtension("files")
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var committed = false
        defer {
            if !committed { try? FileManager.default.removeItem(at: directory) }
        }
        var journalDirectory = url.deletingLastPathComponent()
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try journalDirectory.setResourceValues(values)
        let entries = try items.enumerated().map { index, item in
            switch item.source {
            case .library(let asset):
                return Entry(
                    id: item.id, assetIdentifier: asset.localIdentifier,
                    filename: item.importFilename, capturedAt: item.capturedAt)
            case .file(let file):
                let destination = directory.appendingPathComponent("\(index)")
                try FileManager.default.copyItem(at: file.url, to: destination)
                return Entry(
                    id: item.id, fileURL: destination, filename: file.filename, capturedAt: file.capturedAt)
            }
        }
        let archive = Self(
            entries: entries, runID: runID, createRun: createRun,
            notificationsRequested: notificationsRequested)
        try JSONEncoder().encode(archive).write(to: url, options: .atomic)
        committed = true
        return archive
    }

    @MainActor package func selection() async -> Recovery {
        var result = Recovery()
        for entry in entries {
            guard !Task.isCancelled else { break }
            do {
                if let identifier = entry.assetIdentifier {
                    guard
                        let asset = await PhotoLibraryIO.shared.asset(identifier: identifier)
                    else {
                        throw PhotoLibraryFailure.cloudUnavailable
                    }
                    let preview: CGImage
                    do { preview = try await PhotoLibraryIO.shared.thumbnail(for: asset) } catch {
                        guard
                            let fallback = CGContext(
                                data: nil, width: 2, height: 2,
                                bitsPerComponent: 8, bytesPerRow: 8, space: CGColorSpaceCreateDeviceRGB(),
                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)?.makeImage()
                        else { throw error }
                        preview = fallback
                    }
                    result.items.append(PhotoSelectionItem(asset: asset, preview: preview))
                } else if let url = entry.fileURL {
                    let imported = try PhotoFile.importing(url, filename: entry.filename)
                    let file: PhotoFile
                    if let capturedAt = entry.capturedAt, capturedAt != imported.capturedAt {
                        file = try PhotoFile(
                            url: imported.url, filename: imported.filename, contentType: imported.contentType,
                            size: imported.size, width: imported.width, height: imported.height,
                            capturedAt: capturedAt,
                            captureTimeZoneOffsetMinutes: imported.captureTimeZoneOffsetMinutes,
                            camera: imported.camera, gpsLocation: imported.gpsLocation)
                    } else {
                        file = imported
                    }
                    result.items.append(
                        PhotoSelectionItem(file: file, preview: try file.thumbnail(), id: entry.id))
                } else {
                    throw RecoveryError.missingSource
                }
            } catch {
                result.unavailable.append(Unavailable(entry: entry, error: error.userMessage))
            }
        }
        return result
    }
}
