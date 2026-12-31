import CubbyKitCore
import Nuke
import NukeUI
import SwiftUI

/// One person's identity for an avatar or transfer pair.
///
/// Only a stable identifier (`ledgerParty` shortcode, user ID, or email) selects a deterministic
/// category tone so the person keeps one color across web and Apple. A bare name (`id == nil`)
/// keeps plain initials rather than hashing a client label.
package struct PersonIdentity: Hashable, Sendable {
    package let id: String?
    package let name: String
    package let imageURL: URL?

    package init(id: String? = nil, name: String, imageURL: URL? = nil) {
        let trimmed = id?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.id = trimmed?.isEmpty == false ? trimmed : nil
        self.name = name
        self.imageURL = imageURL
    }
}

/// The people a record is about, in a thumbnail's place: one avatar disc, or two overlapping
/// when they differ. Decorative: the row's title already names them.
package struct PeopleMark: View {
    package let people: [PersonIdentity]
    package let size: CGFloat

    @ScaledMetric(relativeTo: .caption) private var textScale: CGFloat = 1

    package init(people: [PersonIdentity], size: CGFloat) {
        self.people = people
        self.size = size
    }

    package init(person: PersonIdentity, size: CGFloat) {
        self.people = [person]
        self.size = size
    }

    package var body: some View {
        ZStack {
            if people.count == 1 {
                disc(people[0], size: size)
            } else {
                let discSize = size * 0.66
                ForEach(people.prefix(2).stableKeyed { $0.id ?? $0.name }) { entry in
                    let index = entry.position
                    let person = entry.value
                    disc(person, size: discSize)
                        .overlay(Circle().strokeBorder(CubbyTokens.surface, lineWidth: 1.5))
                        .frame(
                            width: size, height: size,
                            alignment: index == 0 ? .topLeading : .bottomTrailing)
                }
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private func disc(_ person: PersonIdentity, size: CGFloat) -> some View {
        if let url = person.imageURL {
            LazyImage(url: url) { state in
                if let image = state.image {
                    image
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                } else {
                    initialsDisc(person, size: size)
                }
            }
            .frame(width: size, height: size)
            .clipShape(Circle())
            .overlay(Circle().strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth))
        } else {
            initialsDisc(person, size: size)
        }
    }

    @ViewBuilder
    private func initialsDisc(_ person: PersonIdentity, size: CGFloat) -> some View {
        let letters = Self.initials(for: person.name)
        let fontSize = min(size * 0.42 * textScale, size * 0.56)
        if let id = person.id {
            let tone = CubbyTokens.categoryRamp[Self.toneIndex(for: id)]
            Text(letters)
                .font(.system(size: fontSize, weight: .semibold))
                .foregroundStyle(CubbyTokens.onAccent)
                .frame(width: size, height: size)
                .background(
                    RadialGradient(
                        stops: [
                            .init(color: tone, location: 0.24),
                            .init(color: tone.mix(with: .black, by: 0.12, in: .device), location: 1),
                        ],
                        center: UnitPoint(x: 0.3, y: 0.28),
                        startRadius: 0,
                        endRadius: size * 0.85
                    ),
                    in: Circle()
                )
        } else {
            Text(letters)
                .font(.system(size: fontSize, weight: .semibold))
                .foregroundStyle(CubbyTokens.foregroundSecondary)
                .frame(width: size, height: size)
                .background(CubbyTokens.well, in: Circle())
                .overlay(Circle().strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth))
        }
    }

    /// Number of deterministic category slots (`CubbyTokens.categoryRamp` and web `--category-1..8`).
    private nonisolated static let toneCount: UInt32 = 8

    /// Stable category slot (`0..<8`) for a person ID, pinned with web `avatarToneIndex` by
    /// `packages/schemas/golden-vectors/person-avatar-tone.json`.
    package nonisolated static func toneIndex(for id: String) -> Int {
        var hash: Int32 = 0
        for unit in id.utf16 {
            hash = hash &* 31 &+ Int32(unit)
        }
        return Int(hash.magnitude % toneCount)
    }

    /// "Alex Rivera" → "AR"; "Sam" → "SA"; "Sam · Household" → "SA"; empty → "?".
    /// Pinned with web `personInitials` by `packages/schemas/golden-vectors/person-avatar-tone.json`.
    package nonisolated static func initials(for name: String) -> String {
        let base = name.components(separatedBy: " · ").first ?? name
        let words =
            base
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(whereSeparator: \.isWhitespace)
            .filter { $0.contains(where: { $0.isLetter || $0.isNumber }) }
        guard let first = words.first else { return "?" }
        if words.count == 1 {
            return String(first.prefix(2)).uppercased()
        }
        guard let last = words.last, let firstChar = first.first, let lastChar = last.first else {
            return "?"
        }
        return "\(firstChar)\(lastChar)".uppercased()
    }

    /// Deduplicates people by stable ID when present, else by name.
    package nonisolated static func deduplicated(_ people: [PersonIdentity]) -> [PersonIdentity] {
        var seen = Set<String>()
        return people.filter { person in
            seen.insert(person.id ?? person.name).inserted
        }
    }

    /// The people a transfer's "From → To" title names, once each: money moved between one
    /// person's own accounts names one. Bare titles carry no stable ID, so they render plain initials.
    package static func inTransferTitle(_ title: String) -> [PersonIdentity] {
        let ends = title.components(separatedBy: " → ")
            .map { $0.trimmingCharacters(in: .whitespaces) }
        guard ends.count == 2, ends.allSatisfy({ !$0.isEmpty }) else { return [] }
        return deduplicated(ends.map { PersonIdentity(name: $0) })
    }

    /// The people drawn for a record of `key` titled `title`; empty for any other kind.
    package static func people(
        key: EntityKey?,
        id: String? = nil,
        title: String,
        imageURL: URL? = nil
    ) -> [PersonIdentity] {
        switch key {
        case .ledgerTransfer: inTransferTitle(title)
        case .ledgerParty:
            title.isEmpty ? [] : [PersonIdentity(id: id, name: title, imageURL: imageURL)]
        default: []
        }
    }
}
