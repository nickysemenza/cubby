import Foundation

/// How a record reference names itself beside its muted qualifier, shared by every native link and
/// chip. A port of web `titleWithoutQualifier` (`record-pill-identity.ts`).
public enum RecordIdentityText {
    /// A title that repeats its qualifier ("Northwind Air round-trip") reads as the part that
    /// differs ("Round-trip"), with the shared part left to the mark and the muted qualifier. A
    /// title that is only the qualifier is kept whole.
    public static func titleWithoutQualifier(_ title: String, qualifier: String?) -> String {
        guard let qualifier, !qualifier.isEmpty, title.count >= qualifier.count,
            title.prefix(qualifier.count).lowercased() == qualifier.lowercased()
        else { return title }
        let separators: Set<Character> = [":", ",", "·", "–", "—", "-"]
        let suffix = title.dropFirst(qualifier.count)
        guard let boundary = suffix.first, boundary.isWhitespace || separators.contains(boundary)
        else { return title }
        let rest = suffix.drop { $0.isWhitespace || separators.contains($0) }
        guard let first = rest.first else { return title }
        return first.uppercased() + rest.dropFirst()
    }

    /// The qualifier to draw after `title`, or nil when it would only repeat it: "Amazon · Amazon"
    /// reads "Amazon", and "1Password · Nicky" never becomes "1Password · Nicky · Nicky".
    public static func distinctQualifier(_ qualifier: String?, title: String) -> String? {
        guard let qualifier = qualifier?.trimmingCharacters(in: .whitespacesAndNewlines),
            !qualifier.isEmpty,
            title.range(of: qualifier, options: [.caseInsensitive, .diacriticInsensitive]) == nil
        else { return nil }
        return qualifier
    }
}
