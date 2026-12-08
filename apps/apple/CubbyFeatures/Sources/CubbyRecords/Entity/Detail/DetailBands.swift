import CubbyKit

/// Where each declared detail section sits in the record's reading order: the lead, Properties,
/// open standalone sections, the Relations groups and closed Evidence. Web places the same
/// declaration by the same rule, so a record reads alike on both clients.
struct DetailBands {
    /// The first declared non-`fields` section that is not known to be empty, else the first.
    let lead: DetailSection?
    /// The `fields` sections: the Properties groups, titled as declared.
    private(set) var properties: [DetailSection] = []
    /// `fields` sections declared standalone (prose such as Notes), which stay in the record
    /// when Properties moves to the inspector.
    private(set) var prose: [DetailSection] = []
    /// Non-lead slots and timelines declared standalone: open, between Properties and Relations.
    private(set) var standalone: [DetailSection] = []
    /// Non-lead declared relations: groups of the Relations section.
    private(set) var relations: [DetailSection] = []
    /// Every other slot and timeline: closed rows of the Evidence section.
    private(set) var evidence: [DetailSection] = []

    init(sections: [DetailSection], isEmpty: (DetailSection) -> Bool) {
        let content = sections.filter { !$0.isFields }
        lead = content.first { !isEmpty($0) } ?? content.first
        for section in sections where section.id != lead?.id {
            switch section.kind {
            case .fields:
                if section.group == .standalone { prose.append(section) } else { properties.append(section) }
            case .relation:
                relations.append(section)
            case .slot, .timeline:
                if section.group == .standalone {
                    standalone.append(section)
                } else {
                    evidence.append(section)
                }
            }
        }
    }
}

extension DetailSection {
    var isFields: Bool {
        if case .fields = kind { return true }
        return false
    }
}
