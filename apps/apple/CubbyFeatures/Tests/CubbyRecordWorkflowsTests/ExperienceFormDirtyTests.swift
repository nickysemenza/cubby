import CubbyKit
import Testing

@testable import CubbyRecordWorkflows

@MainActor
@Suite("Experience form dirty state")
struct ExperienceFormDirtyTests {
    private func isDirty(
        initialProductID: String? = nil,
        productID: String? = nil,
        initialCategoryID: String? = "CAT-0001",
        categoryID: String? = "CAT-0001",
        initialDate: PlainDate? = PlainDate(rawValue: "2026-04-10"),
        date: PlainDate? = PlainDate(rawValue: "2026-04-10"),
        placeID: String? = nil,
        hasPhoto: Bool = false,
        initialPeople: Set<String> = ["PTY-0001"],
        people: Set<String> = ["PTY-0001"],
        score: Double? = nil,
        note: String = "",
        facts: ProductFactsDraft = ProductFactsDraft()
    ) -> Bool {
        ExperienceForm.isLogDirty(
            initialProductID: initialProductID,
            productID: productID,
            initialCategoryID: initialCategoryID,
            categoryID: categoryID,
            initialDate: initialDate,
            date: date,
            placeID: placeID,
            hasPhoto: hasPhoto,
            initialPeople: initialPeople,
            people: people,
            score: score,
            note: note,
            facts: facts)
    }

    @Test func unmodifiedLogFormIsClean() {
        #expect(!isDirty())
        #expect(!isDirty(initialProductID: "PRD-0001", productID: "PRD-0001"))
    }

    @Test func editingPlacePeopleDateCategoryOrProductMarksLogFormDirty() {
        #expect(isDirty(placeID: "PLC-0001"))
        #expect(isDirty(people: ["PTY-0001", "PTY-0002"]))
        #expect(isDirty(people: []))
        #expect(isDirty(date: PlainDate(rawValue: "2026-04-11")))
        #expect(isDirty(date: nil))
        #expect(isDirty(categoryID: "CAT-0002"))
        #expect(isDirty(productID: "PRD-0001"))
        #expect(isDirty(initialProductID: "PRD-0001", productID: nil))
        #expect(isDirty(initialProductID: "PRD-0001", productID: "PRD-0002"))
    }

    @Test func editingPhotoScoreNoteOrFactsStillMarksLogFormDirty() {
        #expect(isDirty(hasPhoto: true))
        #expect(isDirty(score: 4))
        #expect(isDirty(note: "Synthetic note"))
        var facts = ProductFactsDraft()
        facts.name = "Synthetic Item"
        #expect(isDirty(facts: facts))
    }
}
