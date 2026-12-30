import CoreGraphics
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI
import Testing

@testable import CubbyRecordWorkflows

/// Headless logic and geometry checks for native field resolution ledgers across narrow Mac docked
/// widths, phone widths, popover widths, Dynamic Type accessibility sizes, and light/dark themes.
@Suite("Field ledger rendering")
@MainActor
struct FieldLedgerRenderingTests {
    private static func decodeEvidence(_ json: JSONValue) throws
        -> FieldExplanationOutputResolutionEvidence
    {
        try json.decoded(FieldExplanationOutputResolutionEvidence.self)
    }

    private static func categoryLedgerEvidence() throws -> FieldExplanationOutputResolutionEvidence {
        let rows: [JSONValue] = [
            [
                "entity": .null, "id": .null, "title": "Expense override",
                "trailing": "Synthetic landscaping", "at": "2026-12-18T14:32:00Z",
                "state": ["kind": "done", "label": "Used"],
                "lines": [["text": "Direct choice on this expense takes priority."]],
            ],
            [
                "entity": "vendor", "id": "VEN-4K7M", "title": "Vendor food context",
                "trailing": .null, "state": ["kind": "skipped", "label": "Continue"],
                "lines": [
                    ["text": "Only applies to food at an eligible merchant.", "tone": "muted"]
                ],
            ],
            [
                "entity": "productCategory", "id": "PCT-4K7M", "title": "Synthetic mulch category",
                "trailing": .null, "state": ["kind": "skipped", "label": "Not set"],
                "lines": [],
            ],
            [
                "entity": "purchase", "id": "PUR-4K7M", "title": "Purchase default",
                "trailing": "Synthetic gardening", "at": "2026-12-16T10:15:00Z",
                "state": ["kind": "skipped", "label": "Evaluated · overridden"],
                "lines": [["text": "Purchase default would apply after reset.", "tone": "muted"]],
            ],
            [
                "entity": "vendor", "id": "VEN-8P2N", "title": "Vendor default without a Product",
                "trailing": "Synthetic household",
                "state": ["kind": "skipped", "label": "Blocks fallback"],
                "lines": [
                    [
                        "text": "Mixed merchant default is blocked from deciding this line.",
                        "tone": "warning",
                    ]
                ],
            ],
            [
                "entity": .null, "id": .null, "title": "Matching expense overrides",
                "trailing": .null, "state": ["kind": "skipped", "label": "No eligible match"],
                "lines": [],
            ],
        ]
        let steps: [JSONValue] = [
            [
                "source": "self", "reason": "explicit", "effect": "used", "rowIndex": 0,
                "observed": [
                    ["label": "Expense override", "entity": .null, "value": "Synthetic landscaping"]
                ],
            ],
            [
                "source": "vendor", "reason": "vendor_disabled", "effect": "fallback", "rowIndex": 1,
                "observed": [
                    [
                        "label": "Merchant policy",
                        "entity": ["entityKind": "vendor", "entityId": "VEN-4K7M"],
                        "value": ["name": "Synthetic supply house", "mixed": true],
                    ]
                ],
            ],
            [
                "source": "productCategory", "reason": "not_set", "effect": "fallback", "rowIndex": 2,
                "observed": [
                    [
                        "label": "Synthetic mulch category",
                        "entity": ["entityKind": "productCategory", "entityId": "PCT-4K7M"],
                        "value": ["mode": "inherit", "category": .null],
                    ]
                ],
            ],
            [
                "source": "purchase", "reason": "assigned", "effect": "overridden", "rowIndex": 3,
                "observed": [
                    [
                        "label": "Order default",
                        "entity": ["entityKind": "purchase", "entityId": "PUR-4K7M"],
                        "value": ["name": "Synthetic spring order", "items": 4],
                    ]
                ],
            ],
            [
                "source": "vendor", "reason": "vendor_unusable", "effect": "blocked", "rowIndex": 4,
                "observed": [
                    [
                        "label": "Blocked vendor policy",
                        "entity": ["entityKind": "vendor", "entityId": "VEN-8P2N"],
                        "value": ["name": "Synthetic mixed store", "mixedMerchant": true],
                    ]
                ],
            ],
            [
                "source": "self", "reason": "not_set", "effect": "fallback", "rowIndex": 5,
                "observed": [
                    ["label": "Matching expense overrides", "entity": .null, "value": .null]
                ],
            ],
        ]
        return try decodeEvidence([
            "chain": [
                "kind": "records", "presentation": "timeline", "rows": .array(rows),
                "empty": "Nothing to inherit from",
            ],
            "steps": .array(steps),
            "fallbackSource": [
                "entityKind": "purchase", "entityId": "PUR-4K7M", "name": "Synthetic spring order",
            ],
            "outcome": "resolved",
        ])
    }

    private static func unsetCategoryEvidence() throws -> FieldExplanationOutputResolutionEvidence {
        let specs: [(String, String?, String?, String)] = [
            ("This expense", nil, nil, "Not set"),
            ("Vendor food context", "vendor", "VEN-4K7M", "Not set"),
            ("Purchase default", "purchase", "PUR-4K7M", "Not set"),
            ("Vendor default without a Product", "vendor", "VEN-4K7M", "Not set"),
            ("Matching expense overrides", nil, nil, "No eligible match"),
        ]
        let rows: [JSONValue] = specs.map { title, entity, id, label in
            [
                "entity": entity.map(JSONValue.string) ?? .null,
                "id": id.map(JSONValue.string) ?? .null,
                "title": .string(title),
                "trailing": .null,
                "state": ["kind": "skipped", "label": .string(label)],
                "lines": [],
            ]
        }
        let steps: [JSONValue] = specs.enumerated().map { index, spec in
            [
                "source": .string(spec.1 ?? "self"),
                "reason": "not_set",
                "effect": "fallback",
                "rowIndex": .number(Double(index)),
                "observed": [
                    [
                        "label": .string(spec.0),
                        "entity": spec.1.flatMap { entity in
                            spec.2.map { id in
                                JSONValue.object(["entityKind": .string(entity), "entityId": .string(id)])
                            }
                        } ?? .null,
                        "value": .null,
                    ]
                ],
            ]
        }
        return try decodeEvidence([
            "chain": [
                "kind": "records", "presentation": "timeline", "rows": .array(rows),
                "empty": "Nothing to inherit from",
            ],
            "steps": .array(steps),
            "fallbackSource": .null,
            "outcome": "unset",
        ])
    }

    private static func allocatedProjectEvidence() throws -> FieldExplanationOutputResolutionEvidence {
        let contributors: [JSONValue] = (1...3).map { index in
            [
                "chain": [
                    "kind": "records", "presentation": "timeline",
                    "title": .string("Synthetic share \(index)"),
                    "empty": "No principal line",
                    "rows": [
                        [
                            "entity": "expense", "id": .string("EXP-\(index)K7M"),
                            "title": .string("Synthetic share \(index)"),
                            "trailing": .string("Synthetic project \(index)"),
                            "lines": [["text": .string("$\(index * 10).00; positive allocation basis")]],
                        ],
                        [
                            "entity": .null, "id": .null,
                            "title": "Principal item override",
                            "trailing": .string("Synthetic project \(index)"),
                            "state": ["kind": "done", "label": "Used"],
                            "lines": [["text": "Assigned on the principal line.", "tone": "muted"]],
                        ],
                    ],
                ],
                "steps": [
                    [
                        "source": "self", "reason": "assigned", "effect": "used", "rowIndex": 1,
                        "observed": [
                            [
                                "label": "Principal item override", "entity": .null,
                                "value": .string("PRJ-\(index)K7M"),
                            ]
                        ],
                    ]
                ],
            ]
        }
        return try decodeEvidence([
            "chain": [
                "kind": "records", "presentation": "timeline", "rows": [],
                "empty": "Follows contributing items", "footer": "3 allocation shares",
            ],
            "contributors": .array(contributors),
            "fallbackSource": .null,
            "outcome": "mixed",
        ])
    }

    private static func unitPriceWithKitEvidence() throws -> FieldExplanationOutputResolutionEvidence {
        return try decodeEvidence([
            "chain": [
                "kind": "records", "presentation": "timeline",
                "rows": [
                    [
                        "entity": .null, "id": .null, "title": "This product",
                        "trailing": "$40", "state": ["kind": "done", "label": "Used"],
                        "lines": [],
                    ],
                    [
                        "entity": .null, "id": .null, "title": "Expense-derived unit price",
                        "trailing": "$25",
                        "state": ["kind": "skipped", "label": "Evaluated · overridden"],
                        "lines": [],
                    ],
                ],
                "empty": "Nothing to inherit from",
                "footer": "2 acquisition contributions",
            ],
            "steps": [
                [
                    "source": "self", "reason": "assigned", "effect": "used", "rowIndex": 0,
                    "observed": [["label": "This product", "entity": .null, "value": 40]],
                ],
                [
                    "source": "self", "reason": "assigned", "effect": "overridden", "rowIndex": 1,
                    "observed": [
                        ["label": "Expense-derived unit price", "entity": .null, "value": 25]
                    ],
                ],
            ],
            "contributors": [
                [
                    "chain": [
                        "kind": "records", "presentation": "timeline",
                        "title": "Synthetic direct acquisition", "empty": "No price sample",
                        "rows": [
                            [
                                "entity": "expense", "id": "EXP-4K7M",
                                "title": "Synthetic direct acquisition",
                                "time": ["kind": "date", "value": "2026-12-10"],
                                "trailing": "$25",
                                "state": ["kind": "done", "label": "Price sample"],
                                "lines": [["text": "$50.00 ÷ 2 units"]],
                            ]
                        ],
                    ]
                ],
                [
                    "chain": [
                        "kind": "records", "presentation": "timeline",
                        "title": "Synthetic kit acquisition", "empty": "No price sample",
                        "rows": [
                            [
                                "entity": "expense", "id": "EXP-8P2N",
                                "title": "Synthetic kit acquisition",
                                "time": ["kind": "date", "value": "2026-12-12"],
                                "trailing": "$24.50",
                                "state": ["kind": "done", "label": "Price sample"],
                                "lines": [["text": "$98.00 × 0.5 · 2 units × 1"]],
                            ],
                            [
                                "entity": "product", "id": "PRD-8P2N",
                                "title": "Synthetic starter kit",
                                "trailing": "Kit projection · 1 hop",
                            ],
                        ],
                    ]
                ],
            ],
            "fallbackSource": .null,
            "outcome": "resolved",
        ])
    }

    // MARK: - Model & Semantics

    private static func resetPreviewSource(
        entityKind: String, entityID: String, name: String?
    ) throws -> FieldEnvelope.Source {
        let envelope = try #require(
            FieldEnvelope(
                .object([
                    "current": .object([
                        "assignment": .object([
                            "kind": .string("value"),
                            "value": .string("SPC-1"),
                            "ownership": .object(["kind": .string("record")]),
                        ]),
                        "controls": .object([
                            "kind": .string("editable"),
                            "canSetNone": .bool(false),
                            "canConfirm": .bool(false),
                            "reset": .object([
                                "kind": .string("available"),
                                "preview": .object([
                                    "kind": .string("ready"),
                                    "result": .object([
                                        "kind": .string("live"),
                                        "decision": .object([
                                            "outcome": .object([
                                                "kind": .string("value"),
                                                "value": .string("SPC-2"),
                                            ]),
                                            "provenance": .object([
                                                "kind": .string("inherited"),
                                                "source": .object([
                                                    "entityKind": .string(entityKind),
                                                    "entityId": .string(entityID),
                                                    "name": name.map(JSONValue.string) ?? .null,
                                                ]),
                                            ]),
                                        ]),
                                    ]),
                                ]),
                            ]),
                        ]),
                    ]),
                    "result": .object([
                        "kind": .string("live"),
                        "decision": .object([
                            "outcome": .object(["kind": .string("value"), "value": .string("SPC-1")]),
                            "provenance": .object([
                                "kind": .string("own"),
                                "ownership": .object(["kind": .string("record")]),
                            ]),
                        ]),
                    ]),
                ])))
        return try #require(envelope.resetPreviewSource)
    }

    @Test func ledgerEntriesResolveDistinctSourceLinksStatusesAndNextOnReset() throws {
        let evidence = try Self.categoryLedgerEvidence()
        let nextSource = try Self.resetPreviewSource(
            entityKind: "purchase", entityID: "PUR-4K7M", name: "Synthetic spring order")
        let entries = FieldLedgerEntry.entries(
            block: evidence.chain, steps: evidence.steps, nextSource: nextSource)

        #expect(entries.count == 6)
        #expect(entries.map(\.rank) == [1, 2, 3, 4, 5, 6])

        // Row 1: deciding override
        #expect(entries[0].status == .deciding)
        #expect(entries[0].statusLabel == "Used")
        #expect(!entries[0].isNextOnReset)

        // Row 2: distinct priority title + linked vendor name from observation
        #expect(entries[1].status == .fallback)
        #expect(entries[1].statusLabel == "Continue")
        #expect(entries[1].showsTitleBesideReference)
        #expect(entries[1].reference?.title == "Synthetic supply house")
        #expect(entries[1].reference?.id == "VEN-4K7M")

        // Row 3: category title matches record name, so no duplicate title beside link
        #expect(!entries[2].showsTitleBesideReference)
        #expect(entries[2].reference?.title == "Synthetic mulch category")
        #expect(entries[2].statusLabel == "Not set")

        // Row 4: overridden purchase keeps server status label and marks next-on-reset
        #expect(entries[3].status == .overridden)
        #expect(entries[3].statusLabel == "Evaluated · overridden")
        #expect(entries[3].isNextOnReset)
        #expect(entries[3].showsTitleBesideReference)
        #expect(entries[3].reference?.title == "Synthetic spring order")

        // Row 5: blocked status stays distinct from fallback
        #expect(entries[4].status == .blocked)
        #expect(entries[4].statusLabel == "Blocks fallback")
        #expect(entries[4].reference?.title == "Synthetic mixed store")

        // Row 6: specific unavailable label preserved
        #expect(entries[5].status == .fallback)
        #expect(entries[5].statusLabel == "No eligible match")
    }

    @Test func allocatedSummaryAndKitRowsOmitBogusContextAndSeparateMultiRowContributors() throws {
        let allocated = try Self.allocatedProjectEvidence()
        let allocatedContributors = try #require(allocated.contributors)
        #expect(!FieldLedgerEntry.flattensContributors(allocatedContributors))

        let firstShareEntries = FieldLedgerEntry.entries(
            block: allocatedContributors[0].chain, steps: allocatedContributors[0].steps)
        #expect(firstShareEntries.count == 2)
        // Row 0 is the step-less contributor summary row: never stamped with "Context".
        #expect(firstShareEntries[0].status == .context)
        #expect(firstShareEntries[0].statusLabel == nil)
        #expect(firstShareEntries[1].status == .deciding)
        #expect(firstShareEntries[1].statusLabel == "Used")

        // Mixed 1-row + 2-row kit unit-price contributors stay separate (never reset rank mid-table).
        let unitPrice = try Self.unitPriceWithKitEvidence()
        let priceContributors = try #require(unitPrice.contributors)
        #expect(!FieldLedgerEntry.flattensContributors(priceContributors))
        let kitEntries = FieldLedgerEntry.entries(
            block: priceContributors[1].chain, steps: priceContributors[1].steps)
        #expect(kitEntries.map(\.rank) == [1, 2])
        #expect(kitEntries[0].statusLabel == "Price sample")
        #expect(kitEntries[1].statusLabel == nil)
        // Step-less Price sample contributor keeps row 0 as a normal row rather than merging it.
        let kitParts = FieldLedgerEntry.contributorParts(priceContributors[1])
        #expect(kitParts.summaryRow == nil)
        #expect(kitParts.entries.map(\.rank) == [1, 2])
    }

    @Test func contributorSummaryRowMergesIntoHeaderAndRenumbersRemainingStepsFromOne() throws {
        let allocated = try Self.allocatedProjectEvidence()
        let contributors = try #require(allocated.contributors)
        let parts = FieldLedgerEntry.contributorParts(contributors[0])

        let summary = try #require(parts.summaryRow)
        #expect(summary.entity == .expense)
        #expect(summary.recordID == "EXP-1K7M")
        #expect(summary.trailing == "Synthetic project 1")
        #expect(summary.lines.map(\.text) == ["$10.00; positive allocation basis"])
        #expect(parts.headerTitle == nil)
        #expect(parts.entries.count == 1)
        #expect(parts.entries[0].rank == 1)
        #expect(parts.entries[0].title == "Principal item override")
        #expect(parts.entries[0].status == .deciding)
        #expect(parts.entries[0].statusLabel == "Used")

        // Server contributors whose prepended summary carries a state (e.g., inventory owners)
        // still merge row 0 when decision steps start at rowIndex 1.
        let statefulContributor = try JSONValue.object([
            "chain": [
                "kind": "records", "presentation": "timeline",
                "title": "Synthetic shelf", "empty": "No owner",
                "rows": [
                    [
                        "entity": "purchase", "id": "PUR-9Z1A",
                        "title": "Synthetic shelf", "trailing": "Synthetic member",
                        "state": ["kind": "done", "label": "Direct"],
                    ],
                    [
                        "entity": .null, "id": .null,
                        "title": "Purchase owner", "trailing": "Synthetic member",
                        "state": ["kind": "done", "label": "Used"],
                    ],
                ],
            ],
            "steps": [
                [
                    "source": "purchase", "reason": "assigned", "effect": "used", "rowIndex": 1,
                    "observed": [["label": "Purchase owner", "entity": .null, "value": "MEM-1"]],
                ]
            ],
        ]).decoded(FieldExplanationOutputResolutionEvidenceContributorsItem.self)
        let statefulParts = FieldLedgerEntry.contributorParts(statefulContributor)
        #expect(statefulParts.summaryRow?.recordID == "PUR-9Z1A")
        #expect(statefulParts.entries.map(\.rank) == [1])
        #expect(statefulParts.entries[0].status == .deciding)
    }

    @Test func modeBindingObservationsExtractInlineTagAndSuppressSubBlockRegardlessOfReason() throws {
        let evidence = try Self.categoryLedgerEvidence()
        let entries = FieldLedgerEntry.entries(block: evidence.chain, steps: evidence.steps)
        #expect(entries[2].modeTag == "inherit")
        let obs = try #require(entries[2].primaryStep?.observed.first)
        #expect(
            FieldResolutionLedgerView.isTrivialDuplicateObservation(
                obs, step: try #require(entries[2].primaryStep), entry: entries[2]))

        // Non-generic step reason and distinct observation label still extract modeTag and suppress.
        let mappedEvidence = try Self.decodeEvidence([
            "chain": [
                "kind": "records", "presentation": "timeline", "empty": "Nothing",
                "rows": [
                    [
                        "entity": "productCategory", "id": "PCT-9A1B",
                        "title": "Synthetic food category", "trailing": "Synthetic groceries",
                        "state": ["kind": "done", "label": "Used"], "lines": [],
                    ],
                    [
                        "entity": "productCategory", "id": "PCT-2C3D",
                        "title": "Synthetic candy category", "trailing": .null,
                        "state": ["kind": "skipped", "label": "Not set"], "lines": [],
                    ],
                    [
                        "entity": "productCategory", "id": "PCT-4E5F",
                        "title": "Synthetic nested field category", "trailing": .null,
                        "state": ["kind": "skipped", "label": "Continue"], "lines": [],
                    ],
                ],
            ],
            "steps": [
                [
                    "source": "productCategory", "reason": "explicit", "effect": "used", "rowIndex": 0,
                    "observed": [
                        [
                            "label": "Category binding",
                            "entity": ["entityKind": "productCategory", "entityId": "PCT-9A1B"],
                            "value": ["mode": "mapped", "category": "SPC-1A2B"],
                        ]
                    ],
                ],
                [
                    "source": "productCategory", "reason": "vendor_disabled", "effect": "fallback",
                    "rowIndex": 1,
                    "observed": [
                        [
                            "label": "Parent binding",
                            "entity": ["entityKind": "productCategory", "entityId": "PCT-2C3D"],
                            "value": ["mode": "inherit"],
                        ]
                    ],
                ],
                [
                    "source": "productCategory", "reason": "assigned", "effect": "fallback",
                    "rowIndex": 2,
                    "observed": [
                        [
                            "label": "Linked binding",
                            "entity": ["entityKind": "productCategory", "entityId": "PCT-4E5F"],
                            "fields": ["spendingCategoryId"],
                            "value": ["mode": "none", "category": .null],
                        ]
                    ],
                ],
            ],
            "fallbackSource": .null,
            "outcome": "resolved",
        ])
        let mappedEntries = FieldLedgerEntry.entries(
            block: mappedEvidence.chain, steps: mappedEvidence.steps)
        #expect(mappedEntries[0].modeTag == "mapped")
        #expect(mappedEntries[1].modeTag == "inherit")
        #expect(mappedEntries[2].modeTag == nil)

        #expect(
            FieldResolutionLedgerView.isTrivialDuplicateObservation(
                try #require(mappedEntries[0].primaryStep?.observed.first),
                step: try #require(mappedEntries[0].primaryStep),
                entry: mappedEntries[0]))
        #expect(
            FieldResolutionLedgerView.isTrivialDuplicateObservation(
                try #require(mappedEntries[1].primaryStep?.observed.first),
                step: try #require(mappedEntries[1].primaryStep),
                entry: mappedEntries[1]))
        #expect(
            !FieldResolutionLedgerView.isTrivialDuplicateObservation(
                try #require(mappedEntries[2].primaryStep?.observed.first),
                step: try #require(mappedEntries[2].primaryStep),
                entry: mappedEntries[2]))
    }

    @Test func allocationShareSourcesParseSummarizeAndExcludeFromBottomSources() throws {
        let sources: [FieldExplanationSource] = try [
            JSONValue.object([
                "label": "Category share",
                "entity": ["entityKind": "spendingCategory", "entityId": "SPC-1K7M"],
                "value": ["amount": 0, "basis": "positive", "incomplete": false],
            ]).decoded(FieldExplanationSource.self),
            JSONValue.object([
                "label": "Unclassified share",
                "entity": .null,
                "value": ["amount": 12.5, "basis": "positive", "incomplete": true],
            ]).decoded(FieldExplanationSource.self),
            JSONValue.object([
                "label": "Purchase",
                "entity": ["entityKind": "purchase", "entityId": "PUR-1K7M"],
                "value": .null,
            ]).decoded(FieldExplanationSource.self),
        ]

        let shares = WhyThisValueView.allocationShares(in: sources)
        #expect(shares.count == 2)
        #expect(shares[0].entity == .spendingCategory)
        #expect(shares[0].formattedAmount == "$0")
        #expect(shares[0].displayBasis == "Positive")
        #expect(!shares[0].incomplete)
        #expect(shares[0].compactSummaryText == "$0 · Positive")
        #expect(shares[1].entity == nil)
        #expect(shares[1].label == "Unclassified")
        #expect(shares[1].formattedAmount == "$12.50")
        #expect(shares[1].incomplete)
        #expect(shares.map(\.flag) == [nil, "Partly unclassified"])
        let suggested = try JSONValue.object([
            "label": "Category share",
            "entity": ["entityKind": "spendingCategory", "entityId": "SPC-1K7M"],
            "value": ["amount": 6, "basis": "positive", "incomplete": true, "suggested": true],
        ]).decoded(FieldExplanationSource.self)
        #expect(WhyThisValueView.allocationShares(in: [suggested]).map(\.flag) == ["Suggested"])

        let evidence = try Self.allocatedProjectEvidence()
        #expect(WhyThisValueView.showsAllocationSummary(evidence: evidence, shares: shares))
        let remaining = WhyThisValueView.remainingSources(from: sources, displayedShares: shares)
        #expect(remaining.count == 1)
        #expect(remaining[0].label == "Purchase")

        // Inline share summary renders cleanly without crashing across complete/incomplete states.
        for share in shares {
            let view = AllocationShareInlineSummary(share: share)
                .padding(CubbyTokens.Space.xs)
                .background(CubbyTokens.surface)
                .environment(AppModel.preview(signedIn: true))
            let image = try #require(ImageRenderer(content: view).cgImage)
            #expect(image.width > 0 && image.height > 0)
        }
    }

    @Test func singleRowUnitPriceContributorsFlattenIntoContinuousNumbering() throws {
        let singleRowPrice = try Self.decodeEvidence([
            "chain": [
                "kind": "records", "presentation": "timeline", "rows": [],
                "empty": "Nothing to inherit from",
            ],
            "contributors": [
                [
                    "chain": [
                        "kind": "records", "presentation": "timeline",
                        "title": "Sample 1", "empty": "No price sample",
                        "rows": [
                            [
                                "entity": "expense", "id": "EXP-1K7M", "title": "Sample 1",
                                "trailing": "$12", "state": ["kind": "done", "label": "Price sample"],
                            ]
                        ],
                    ]
                ],
                [
                    "chain": [
                        "kind": "records", "presentation": "timeline",
                        "title": "Sample 2", "empty": "No price sample",
                        "rows": [
                            [
                                "entity": "expense", "id": "EXP-2K7M", "title": "Sample 2",
                                "trailing": "$14", "state": ["kind": "done", "label": "Price sample"],
                            ]
                        ],
                    ]
                ],
            ],
            "fallbackSource": .null,
            "outcome": "resolved",
        ])
        let contributors = try #require(singleRowPrice.contributors)
        #expect(FieldLedgerEntry.flattensContributors(contributors))
    }

    // MARK: - Headless Visual Geometry

    /// Concrete Sunroom Hybrid `Canvas` colors matching `apps/apple/App/Assets.xcassets/Canvas.colorset`.
    /// SwiftPM test runs do not bundle the app asset catalog, so painting this behind `CubbyTokens.canvas`
    /// keeps headless PNG previews opaque and legible on their intended light/dark background.
    private static func previewCanvasColor(for scheme: ColorScheme) -> Color {
        switch scheme {
        case .dark:
            Color(.sRGB, red: 0.06274509803921569, green: 0.06666666666666667, blue: 0.06274509803921569)
        default:
            Color(.sRGB, red: 0.9568627450980393, green: 0.9529411764705882, blue: 0.9372549019607843)
        }
    }

    private static func previewSurfaceColor(for scheme: ColorScheme) -> Color {
        switch scheme {
        case .dark:
            Color(.sRGB, red: 0.10980392156862745, green: 0.11372549019607843, blue: 0.10588235294117647)
        default:
            Color(.sRGB, red: 1, green: 1, blue: 1)
        }
    }

    private static func cornerPixel(of image: CGImage) -> (alpha: UInt8, luminance: Double)? {
        var pixel = [UInt8](repeating: 0, count: 4)
        guard
            let context = CGContext(
                data: &pixel,
                width: 1,
                height: 1,
                bitsPerComponent: 8,
                bytesPerRow: 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            )
        else { return nil }
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        let r = Double(pixel[0]) / 255
        let g = Double(pixel[1]) / 255
        let b = Double(pixel[2]) / 255
        return (pixel[3], 0.2126 * r + 0.7152 * g + 0.0722 * b)
    }

    @Test(arguments: [CGFloat(248), CGFloat(308), CGFloat(343), CGFloat(448)])
    func compactUnsetCategoryLedgerFitsTightlyAcrossDockedPhoneAndPopoverWidths(width: CGFloat) throws {
        let evidence = try Self.unsetCategoryEvidence()
        let view = FieldResolutionLedgerView(evidence: evidence, subjectKey: "expense")
            .frame(width: width)
            .background(CubbyTokens.surface)
            .background(Self.previewSurfaceColor(for: .light))
            .environment(AppModel.preview(signedIn: true))

        let renderer = ImageRenderer(content: view)
        renderer.isOpaque = true
        let image = try #require(renderer.cgImage)
        #expect(image.width == Int(width))
        // 5 compact rows without wasted dash column stay tight (even at 248pt docked min).
        #expect(image.height > 100)
        #expect(image.height < (width < 280 ? 290 : 220))
    }

    @Test func fullCategoryAllocatedProjectAndUnitPriceLedgersRenderAcrossWidthsThemesAndDynamicType()
        throws
    {
        let category = try Self.categoryLedgerEvidence()
        let allocated = try Self.allocatedProjectEvidence()
        let unitPrice = try Self.unitPriceWithKitEvidence()
        let nextSource = try Self.resetPreviewSource(
            entityKind: "purchase", entityID: "PUR-4K7M", name: "Synthetic spring order")

        let cases:
            [(
                String, FieldExplanationOutputResolutionEvidence, String, FieldEnvelope.Source?, CGFloat,
                ColorScheme, DynamicTypeSize
            )] = [
                ("category-docked-248-light", category, "expense", nextSource, 248, .light, .large),
                ("category-phone-343-dark", category, "expense", nextSource, 343, .dark, .large),
                ("category-popover-448-light", category, "expense", nextSource, 448, .light, .large),
                ("category-a11y-343", category, "expense", nextSource, 343, .light, .accessibility3),
                ("allocated-project-308", allocated, "expense", nil, 308, .light, .large),
                ("unit-price-kit-343", unitPrice, "product", nil, 343, .light, .large),
            ]

        var heights: [String: Int] = [:]
        for (name, evidence, subjectKey, source, width, scheme, typeSize) in cases {
            let view = VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                if name.hasPrefix("category-") {
                    ReviewPredictionCard(
                        prediction: .init(
                            heading: "Review prediction",
                            displayValue: .reference(
                                entity: .spendingCategory, id: "SPC-8P2N", label: "Synthetic gardening"),
                            metadata: ["Dec 18", "Synthetic independent classifier", "93% sure"],
                            run: "RUN-4K7M"))
                }
                FieldResolutionLedgerView(
                    evidence: evidence, subjectKey: subjectKey, nextSource: source)
            }
            .padding(CubbyTokens.Space.md)
            .frame(width: width)
            .background(CubbyTokens.canvas)
            .background(Self.previewCanvasColor(for: scheme))
            .environment(AppModel.preview(signedIn: true))
            .environment(\.colorScheme, scheme)
            .environment(\.dynamicTypeSize, typeSize)

            let renderer = ImageRenderer(content: view)
            renderer.scale = 2
            renderer.isOpaque = true
            let image = try #require(renderer.cgImage)
            #expect(image.width == Int(width * renderer.scale))
            #expect(image.height > 0)
            let corner = try #require(Self.cornerPixel(of: image))
            #expect(corner.alpha == 255)
            if scheme == .dark {
                #expect(corner.luminance < 0.15)
            } else {
                #expect(corner.luminance > 0.85)
            }
            heights[name] = image.height
            Attachment.record(image, named: "\(name).png", as: .png)
        }

        // Narrower and accessibility widths wrap vertically rather than clipping horizontally.
        #expect(
            try #require(heights["category-docked-248-light"]) > #require(
                heights["category-popover-448-light"]))
        #expect(try #require(heights["category-a11y-343"]) > #require(heights["category-phone-343-dark"]))
    }

    @Test func ledgerRowBaselineAlignmentAccountsForTrailingVerticalShift() throws {
        // When source renders as a chip (deeper firstTextBaseline than a multi-line trailing stack),
        // the row height must include the trailing column's downward baseline shift so it never
        // overflows into facts or dividers below.
        let evidence = try Self.categoryLedgerEvidence()
        let nextSource = try Self.resetPreviewSource(
            entityKind: "purchase", entityID: "PUR-4K7M", name: "Synthetic spring order")
        let entries = FieldLedgerEntry.entries(
            block: evidence.chain, steps: evidence.steps, nextSource: nextSource)
        let purchaseRef = try #require(entries[3].reference)

        let singleLineTrailing = FieldLedgerRow(
            rank: 1,
            title: "Purchase default",
            reference: purchaseRef,
            showsTitleBesideReference: true,
            status: .overridden,
            statusLabel: "Evaluated",
            value: "Gardening"
        )
        .frame(width: 448)
        .background(Self.previewCanvasColor(for: .light))
        .environment(AppModel.preview(signedIn: true))

        let multiLineTrailing = FieldLedgerRow(
            rank: 1,
            title: "Purchase default",
            reference: purchaseRef,
            showsTitleBesideReference: true,
            status: .overridden,
            statusLabel: "Evaluated · overridden",
            value: "Synthetic gardening",
            isNextOnReset: true
        )
        .frame(width: 448)
        .background(Self.previewCanvasColor(for: .light))
        .environment(AppModel.preview(signedIn: true))

        let singleRenderer = ImageRenderer(content: singleLineTrailing)
        singleRenderer.isOpaque = true
        let multiRenderer = ImageRenderer(content: multiLineTrailing)
        multiRenderer.isOpaque = true
        let singleHeight = try #require(singleRenderer.cgImage).height
        let multiHeight = try #require(multiRenderer.cgImage).height
        #expect(multiHeight > singleHeight)
    }

    @Test(arguments: [
        (CGFloat(248), DynamicTypeSize.large),
        (CGFloat(343), DynamicTypeSize.large),
        (CGFloat(343), DynamicTypeSize.accessibility3),
    ])
    func allocatedSharesWellAndMergedContributorsRenderCleanly(
        width: CGFloat, typeSize: DynamicTypeSize
    ) throws {
        let evidence = try Self.allocatedProjectEvidence()
        let shares = try WhyThisValueView.allocationShares(
            in: [
                JSONValue.object([
                    "label": "Category share",
                    "entity": ["entityKind": "spendingCategory", "entityId": "SPC-1K7M"],
                    "value": ["amount": 0, "basis": "positive", "incomplete": false],
                ]).decoded(FieldExplanationSource.self),
                JSONValue.object([
                    "label": "Unclassified share",
                    "entity": .null,
                    "value": ["amount": 12.5, "basis": "positive", "incomplete": true],
                ]).decoded(FieldExplanationSource.self),
            ])
        let view = FieldResolutionLedgerView(
            evidence: evidence,
            subjectKey: "expense",
            allocationShares: shares
        )
        .padding(CubbyTokens.Space.md)
        .frame(width: width)
        .background(Self.previewCanvasColor(for: .light))
        .environment(AppModel.preview(signedIn: true))
        .environment(\.dynamicTypeSize, typeSize)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 2
        let image = try #require(renderer.cgImage)
        #expect(image.width == Int(width * renderer.scale))
        #expect(image.height > 0)
    }
}
