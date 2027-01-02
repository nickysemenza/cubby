import CoreGraphics
import Testing

@testable import CubbyDesignSystem

@Suite("Media cover and allocation bar geometry")
struct MediaCoverTests {
    @Test func glyphSizeTracksShortestCustomDimension() {
        // Default 56×56 square
        #expect(MediaCover.resolvedGlyphSize(width: 56, height: 56, glyphScale: 1) == 56 * 0.34)

        // Custom smaller width (e.g., 36×48 card slot) uses 36, not default 56
        #expect(MediaCover.resolvedGlyphSize(width: 36, height: 48, glyphScale: 1) == 36 * 0.34)
        #expect(MediaCover.resolvedGlyphSize(width: 36, height: 48, glyphScale: 3) == 36 * 0.6)

        // Custom smaller height (e.g., 56×43 catalog tile) uses 43, not 56
        #expect(MediaCover.resolvedGlyphSize(width: 56, height: 43, glyphScale: 1) == 43 * 0.34)
        #expect(MediaCover.resolvedGlyphSize(width: 56, height: 43, glyphScale: 3) == 43 * 0.6)
    }

    @Test func allocationBarMarkerOffsetIsNilWhenTrackNarrowerThanMarkerAndNeverNegative() {
        #expect(AllocationBar.markerOffset(marker: 50, scale: 100, width: 0) == nil)
        #expect(AllocationBar.markerOffset(marker: 50, scale: 100, width: 1.5) == nil)
        #expect(AllocationBar.markerOffset(marker: 0, scale: 100, width: 2) == 0)
        #expect(AllocationBar.markerOffset(marker: 100, scale: 100, width: 2) == 0)
        #expect(AllocationBar.markerOffset(marker: 100, scale: 100, width: 100) == 98)
        #expect(AllocationBar.markerOffset(marker: 50, scale: 100, width: 100) == 49)
    }
}
