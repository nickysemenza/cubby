import CubbyKitCore
import SwiftUI

/// The people a record is about, in a thumbnail's place: one initials disc, or two overlapping
/// when they differ. Decorative: the row's title already names them.
package struct PeopleMark: View {
    package let people: [String]
    package let size: CGFloat

    package init(people: [String], size: CGFloat) {
        self.people = people
        self.size = size
    }

    package var body: some View {
        ZStack {
            if people.count == 1 {
                disc(people[0], size: size)
            } else {
                let discSize = size * 0.66
                ForEach(people.prefix(2).stableKeyed { $0 }) { entry in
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

    private func disc(_ person: String, size: CGFloat) -> some View {
        MonogramTile(title: person, domain: EntityKey.ledgerParty.domain, size: size)
            .clipShape(Circle())
    }

    /// The people a transfer's "From → To" title names, once each: money moved between one
    /// person's own accounts names one. Matches web's `transferPeople`.
    package static func inTransferTitle(_ title: String) -> [String] {
        let ends = title.components(separatedBy: " → ")
            .map { $0.trimmingCharacters(in: .whitespaces) }
        guard ends.count == 2, ends.allSatisfy({ !$0.isEmpty }) else { return [] }
        return ends[0] == ends[1] ? [ends[0]] : ends
    }

    /// The people drawn for a record of `key` titled `title`; empty for any other kind.
    package static func people(key: EntityKey?, title: String) -> [String] {
        switch key {
        case .ledgerTransfer: inTransferTitle(title)
        case .ledgerParty: title.isEmpty ? [] : [title]
        default: []
        }
    }
}
