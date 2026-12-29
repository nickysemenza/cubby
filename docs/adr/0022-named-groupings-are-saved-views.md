# ADR 0022: Named groupings are saved views

Status: Accepted.

## Decision

Named groupings of records are code-declared saved views using category,
family, location, brand, or tag filters. Locations provide physical grouping.

Product and Location tags remain plain tags.

Product groups are the exception. Which Products are one maker's same item in
another size, count, color or flavor cannot be written as a filter, so Cubby
works it out and stores it as a rebuildable projection (`ProductCatalogEntry`).
Products stay the only record: a group has no name, notes or photo of its own,
and corrections to it are `Decision`s.

[Authored inventory sets](0043-authored-wardrobe-records.md) are stored records.
Their authors choose the exact member Products, and stock changes do not change
that selection.
