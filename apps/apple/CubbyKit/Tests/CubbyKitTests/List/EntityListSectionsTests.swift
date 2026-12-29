import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

@Suite("EntityListSections")
struct EntityListSectionsTests {
    private let inventory = EntityCatalog[.inventory]

    // Overlapping paths must show the same canonical row in each membership,
    // even when a page has fewer distinct records than membership slots, while
    // preserving parent and child headers without flattening ancestor labels with slashes.
    @Test func sectionsPreserveHierarchicalParentAndChildHeaders() {
        let alpha = Self.row("Alpha one")
        let beta = Self.row("Beta one")
        let sections = EntityListSection.sections(
            rows: [alpha, beta],
            groups: [
                (key: "[\"A\"]", path: ["A"], label: "A", count: 2, subtree: false),
                (key: "[\"A\",\"x\"]", path: ["A", "x"], label: "X", count: 1, subtree: false),
                (key: "[\"A\",\"y\"]", path: ["A", "y"], label: "Y", count: 2, subtree: false),
                (key: "[\"Empty\"]", path: ["Empty"], label: "Empty", count: 0, subtree: false),
                (key: "[\"Empty\",\"z\"]", path: ["Empty", "z"], label: "Z", count: 0, subtree: false),
            ],
            memberships: [
                (id: alpha.id, path: ["A", "x"]), (id: alpha.id, path: ["A", "y"]),
                (id: beta.id, path: ["A", "y"]),
            ],
            sums: [
                ["A"]: ["quantity": 5],
                ["A", "x"]: ["quantity": 2],
                ["A", "y"]: ["quantity": 3],
            ])
        #expect(sections.map(\.path) == [["A"], ["A", "x"], ["A", "y"]])
        #expect(sections.map(\.label) == ["A", "X", "Y"])
        #expect(sections.map(\.depth) == [0, 1, 1])
        #expect(sections.map(\.isParentGroup) == [true, false, false])
        #expect(sections.map(\.ancestorLabels) == [[], ["A"], ["A"]])
        #expect(sections.map(\.fullLabel) == ["A", "A › X", "A › Y"])
        #expect(sections.map(\.count) == [2, 1, 2])
        #expect(sections.map { $0.sums["quantity"] } == [5, 2, 3])
        #expect(sections.map { $0.rows.map(\.id) } == [[], [alpha.id], [alpha.id, beta.id]])
    }

    @Test func membershipOrderAndDeduplicationAreLocalToTheFullPath() {
        let alpha = Self.row("Alpha")
        let beta = Self.row("Beta")
        let duplicate = EntityRow(
            id: alpha.id, title: "Duplicate", subtitle: nil, imageURL: nil, raw: .null)
        let sections = EntityListSection.sections(
            rows: [alpha, beta, duplicate],
            keeping: ["kept"],
            groups: [
                (key: "a", path: ["A"], label: "A", count: 2, subtree: false),
                (key: "ax", path: ["A", "x"], label: "X in A", count: 2, subtree: false),
                (key: "kept", path: ["A", "kept"], label: "Kept", count: 0, subtree: false),
                (key: "b", path: ["B"], label: "B", count: 1, subtree: false),
                (key: "bx", path: ["B", "x"], label: "X in B", count: 1, subtree: false),
            ],
            memberships: [
                (id: alpha.id, path: ["B", "x"]),
                (id: beta.id, path: ["A", "x"]),
                (id: "missing", path: ["A", "x"]),
                (id: alpha.id, path: ["A", "x"]),
                (id: beta.id, path: ["A", "x"]),
                (id: beta.id, path: ["unknown", "x"]),
            ])
        #expect(sections.map(\.id) == ["a", "ax", "kept", "b", "bx"])
        #expect(sections.map(\.rows) == [[], [beta, alpha], [], [], [alpha]])
    }

    @Test func filteringToASectionIncludesOnlyItsOwnValue() throws {
        let category = [ListGroupDimension(key: "category")]
        var state = EntityFilterState()
        state.set(["has"], for: "categoryPresenceFilter")
        let section = EntityListSection(id: "PCT-TOPS", label: "Tops", count: 2, rows: [])
        let filtered = try #require(inventory.filtering(state, to: section, dimensions: category))
        #expect(
            filtered
                == EntityFilterState([
                    "categoryFilter": ["PCT-TOPS"], "includeSubProductCategories": ["false"],
                ]))

        let none = EntityListSection(
            id: EntityListSection.noValueKey, label: "No category", count: 1, rows: [])
        #expect(
            inventory.filtering(filtered, to: none, dimensions: category)
                == EntityFilterState(["categoryPresenceFilter": ["none"]]))

        // A level section holding its key's descendants keeps them in the filtered list.
        let tops = EntityListSection(id: "PCT-TOPS", label: "Tops", count: 3, subtree: true, rows: [])
        #expect(
            inventory.filtering(state, to: tops, dimensions: [.init(key: "category", level: 1)])
                == EntityFilterState([
                    "categoryFilter": ["PCT-TOPS"], "includeSubProductCategories": ["true"],
                ]))

        // Placement declares no No value filter, so its no-value section has no header action.
        #expect(inventory.filtering(state, to: none, dimensions: [.init(key: "placement")]) == nil)
    }

    // A nested section filters by every dimension in its path; an ancestor's own section decides
    // whether its value keeps descendants. Dates select their bucket's calendar days, flags their
    // value, and a level section whose filter cannot include descendants offers no filter.
    @Test func filteringToANestedSectionFiltersEveryDimension() throws {
        let dimensions: [ListGroupDimension] = [
            .init(key: "location", level: 1), .init(key: "placement"),
        ]
        let nested = EntityListSection(
            id: "[\"LOC-GARAGE\",\"stock\"]", label: "Stock", count: 2,
            path: ["LOC-GARAGE", "stock"], rows: [])
        #expect(
            inventory.filtering(
                EntityFilterState(), to: nested, dimensions: dimensions,
                subtrees: [["LOC-GARAGE"]: true])
                == EntityFilterState([
                    "locationIdFilter": ["LOC-GARAGE"], "includeSubLocations": ["true"],
                    "placementFilter": ["stock"],
                ]))

        let verified = [ListGroupDimension(key: "verifiedAt", bucket: "month")]
        let february = EntityListSection(id: "2024-02-01", label: "Feb 2024", count: 1, rows: [])
        #expect(
            inventory.filtering(EntityFilterState(), to: february, dimensions: verified)
                == EntityFilterState(["verifiedFrom": ["2024-02-01"], "verifiedTo": ["2024-02-29"]]))
        for (bucket, start, end) in [
            ("day", "2026-03-08", "2026-03-08"), ("week", "2026-03-02", "2026-03-08"),
            ("quarter", "2026-01-01", "2026-03-31"), ("year", "2024-01-01", "2024-12-31"),
        ] {
            let section = EntityListSection(id: start, label: start, count: 1, rows: [])
            #expect(
                inventory.filtering(
                    EntityFilterState(), to: section, dimensions: [.init(key: "verifiedAt", bucket: bucket)])
                    == EntityFilterState(["verifiedFrom": [start], "verifiedTo": [end]]))
        }
        let unverified = EntityListSection(
            id: EntityListSection.noValueKey, label: "Not verified", count: 1, rows: [])
        #expect(
            inventory.filtering(EntityFilterState(), to: unverified, dimensions: verified)
                == EntityFilterState(["verifiedPresenceFilter": ["none"]]))

        let ingredient = EntityCatalog[.ingredient]
        let onHand = EntityListSection(id: "true", label: "Yes", count: 1, rows: [])
        #expect(
            ingredient.filtering(EntityFilterState(), to: onHand, dimensions: [.init(key: "usuallyOnHand")])
                == EntityFilterState(["usuallyOnHand": ["true"]]))
        let noProduct = EntityListSection(id: "false", label: "No", count: 1, rows: [])
        #expect(
            ingredient.filtering(EntityFilterState(), to: noProduct, dimensions: [.init(key: "hasProduct")])
                == EntityFilterState(["productPresenceFilter": ["none"]]))

        // The parent task filter offers no native "Include sub-…" toggle, so a level section
        // holding descendants cannot filter.
        let task = EntityCatalog[.task]
        let parent = EntityListSection(id: "TSK-2345", label: "Parent", count: 2, subtree: true, rows: [])
        #expect(
            task.filtering(
                EntityFilterState(), to: parent, dimensions: [.init(key: "parentTaskId", level: 1)])
                == nil)
    }

    // Hide keeps the grouping and drops exactly the section's records: its value joins the
    // excluded values beside any include values in the section's own sub-… scope, and the
    // no-value section excludes the No value rows, as web's section exclusion does.
    @Test func hidingASectionExcludesItsValue() throws {
        let category = ListGroupDimension(key: "category")
        let state = EntityFilterState([
            "categoryFilter": ["PCT-CLOTHING"], "categoryExclude": ["PCT-SOCKS"],
            "includeSubProductCategories": ["false"],
        ])
        let outerwear = EntityListSection(id: "PCT-OUTER", label: "Outerwear", count: 2, rows: [])
        let hidden = try #require(inventory.hiding(state, section: outerwear, dimension: category))
        #expect(
            hidden
                == EntityFilterState([
                    "categoryFilter": ["PCT-CLOTHING"], "categoryExclude": ["PCT-SOCKS", "PCT-OUTER"],
                    "includeSubProductCategories": ["false"],
                ]))
        #expect(inventory.hiding(hidden, section: outerwear, dimension: category) == hidden)

        // A level section takes its descendants with it, unless that would widen the existing
        // exact include filter: mixed scopes cannot share one sub-… toggle.
        let leveled = ListGroupDimension(key: "category", level: 1)
        let level = EntityListSection(id: "PCT-OUTER", label: "Outerwear", count: 3, subtree: true, rows: [])
        #expect(inventory.hiding(state, section: level, dimension: leveled) == nil)
        #expect(
            inventory.hiding(
                EntityFilterState(["includeSubProductCategories": ["false"]]), section: level,
                dimension: leveled)
                == EntityFilterState(["categoryExclude": ["PCT-OUTER"]]))
        #expect(
            inventory.hiding(EntityFilterState(), section: outerwear, dimension: category)
                == EntityFilterState([
                    "categoryExclude": ["PCT-OUTER"], "includeSubProductCategories": ["false"],
                ]))

        let none = EntityListSection(
            id: EntityListSection.noValueKey, label: "No category", count: 1, rows: [])
        let picked = EntityFilterState([
            "categoryFilter": ["PCT-CLOTHING"], "categoryPresenceFilter": ["none"],
        ])
        #expect(
            inventory.hiding(picked, section: none, dimension: category)
                == EntityFilterState([
                    "categoryFilter": ["PCT-CLOTHING"], "categoryExclude": [EntityListSection.noValueKey],
                ]))
        #expect(
            inventory.hiding(EntityFilterState(), section: none, dimension: category)
                == EntityFilterState(["categoryExclude": [EntityListSection.noValueKey]]))

        // Placement declares no No value, so its no-value section cannot hide; a nested section
        // or a date bucket cannot hide exactly either.
        #expect(inventory.hiding(state, section: none, dimension: .init(key: "placement")) == nil)
        let nested = EntityListSection(
            id: "[\"PCT-OUTER\",\"stock\"]", label: "Stock", count: 1,
            path: ["PCT-OUTER", "stock"], rows: [])
        #expect(inventory.hiding(state, section: nested, dimension: category) == nil)
        let february = EntityListSection(id: "2024-02-01", label: "Feb 2024", count: 1, rows: [])
        #expect(
            inventory.hiding(
                EntityFilterState(), section: february, dimension: .init(key: "verifiedAt", bucket: "month"))
                == nil)
    }

    @Test func listInputCarriesTheGroupByChoice() throws {
        let input = try inventory.listInput(
            page: 1, pageSize: 20, sort: nil, filters: EntityFilterState(), groupBy: [.init(key: "category")])
        #expect(input["groupBy"]?.arrayValue?.first?["key"] == "category")
        #expect(input["groupLevel"] == nil)
        let leveled = try inventory.listInput(
            page: 1, pageSize: 20, sort: nil, filters: EntityFilterState(),
            groupBy: [.init(key: "category", level: 2)])
        #expect(leveled["groupBy"]?.arrayValue?.first?["level"] == 2)

        let multi = try inventory.listInput(
            page: 1, pageSize: 20, sort: nil,
            filters: EntityFilterState(), groupBy: [.init(key: "category", level: 2), .init(key: "location")])
        #expect(multi["groupBy"]?.arrayValue?.count == 2)
        #expect(multi["groupBy"]?.arrayValue?.last?["key"] == "location")

        // A hidden section reaches the kernel body as the exclude key's value list.
        let hidden = try inventory.listInput(
            page: 1, pageSize: 20, sort: nil,
            filters: EntityFilterState(["categoryExclude": ["PCT-OUTER", "PCT-SOCKS"]]),
            groupBy: [.init(key: "category")])
        #expect(hidden["filters"]?["categoryExclude"] == ["PCT-OUTER", "PCT-SOCKS"])
    }

    // Levels come from the declaration: a related record whose entity nests offers them, a value
    // field says why it has none.
    @Test func groupingChoicesDeclareTheirLevels() throws {
        let category = try #require(inventory.groupChoice("category"))
        #expect(category.levels == 3)
        #expect(category.levelReason == nil)
        #expect(category.filter?.subtree == "includeSubProductCategories")
        let placement = try #require(inventory.groupChoice("placement"))
        #expect(placement.levels == 0)
        #expect(
            placement.levelReason
                == "Placement is a value, not a record with parents, so it has no levels.")
        let wardrobe = try #require(inventory.presentation.savedViews.first { $0.id == "wardrobe" })
        #expect(wardrobe.groupBy.map(\.key) == ["category"])
        #expect(wardrobe.groupBy.first?.level == 2)
    }

    private static func row(_ title: String) -> EntityRow {
        EntityRow(id: "INV-\(title)", title: title, subtitle: nil, imageURL: nil, raw: .object([:]))
    }
}
