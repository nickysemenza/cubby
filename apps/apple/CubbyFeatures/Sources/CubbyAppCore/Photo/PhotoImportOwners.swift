import Foundation

/// Which account each photo import run on this device belongs to: a small `<run>.owner` file beside
/// the run's own checkpoint, so a run resumes only for whoever chose its photos.
struct PhotoImportOwners {
    let directory: URL

    private func url(for id: String) -> URL { directory.appendingPathComponent("\(id).owner") }

    /// `checkpoint` is any of the run's files.
    func owner(of checkpoint: URL) -> String? {
        try? String(
            contentsOf: checkpoint.deletingPathExtension().appendingPathExtension("owner"), encoding: .utf8)
    }

    func record(_ owner: String, for id: String) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try Data(owner.utf8).write(to: url(for: id), options: .atomic)
    }

    func replace(_ owner: String, with next: String) throws {
        for url in try contents() where url.pathExtension == "owner" && self.owner(of: url) == owner {
            try record(next, for: url.deletingPathExtension().lastPathComponent)
        }
    }

    func claimUnowned(for owner: String) throws {
        for url in try contents()
        where ["json", "selection"].contains(url.pathExtension) && self.owner(of: url) == nil {
            try record(owner, for: url.deletingPathExtension().lastPathComponent)
        }
    }

    /// Removes owner files whose run left nothing behind.
    func sweep(keeping live: Set<String>) throws {
        let all = try contents()
        let runs = Set(
            all.filter { $0.pathExtension != "owner" }.map { $0.deletingPathExtension().lastPathComponent })
        for url in all where url.pathExtension == "owner" {
            let id = url.deletingPathExtension().lastPathComponent
            if !runs.contains(id), !live.contains(id) { try FileManager.default.removeItem(at: url) }
        }
    }

    private func contents() throws -> [URL] {
        guard FileManager.default.fileExists(atPath: directory.path) else { return [] }
        return try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
    }
}
