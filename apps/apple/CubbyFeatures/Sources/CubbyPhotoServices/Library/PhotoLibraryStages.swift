import CubbyKit
import Foundation

/// One row per load stage, computed from plain inputs the same way `PhotoLibraryStatus.derive`
/// is — pure and unit-testable (`PhotoLibraryStatusTests`), previewable with no live store. Every
/// number it shows already exists on `PhotoLibraryStore`/`PhotoMatchStore`/
/// `PhotoClassificationSweep`; this only orders and captions them.
package enum PhotoLibraryStages {
    package enum State: Equatable {
        case done
        /// `value`/`total` are both `nil` for an indeterminate bar (a count isn't known yet).
        case running(value: Double?, total: Double?)
        /// An earlier stage in the sequence hasn't finished yet.
        case waiting
        case off(String)
        case failed(String)
    }

    package struct Stage: Identifiable, Equatable {
        package let id: String
        package let label: String
        package let state: State
        /// Progress so far and its denominator; `count` is `nil` when there's nothing countable
        /// to show yet (an `.off` or a not-yet-started `.waiting` stage).
        package let count: Int?
        package let total: Int?

        package var isFailed: Bool {
            if case .failed = state { return true }
            return false
        }

        /// "13,222 / 89,906 · ~3m · 15%" — the ETA only when one is known, the percent last.
        package func caption(eta: String? = nil) -> String? {
            guard let count else { return nil }
            guard let total, total > 0 else { return ValueFormat.count(count) }
            let percent = count >= total ? 100 : min(99, count * 100 / total)
            return
                ([ValueFormat.count(count) + " / " + ValueFormat.count(total)] + [eta].compactMap { $0 } + [
                    "\(percent)%"
                ])
                .joined(separator: " · ")
        }
    }

    package struct CategoriesInput: Equatable {
        package let isRunning: Bool
        package let analysedCount: Int
        package let totalCount: Int

        package init(isRunning: Bool, analysedCount: Int, totalCount: Int) {
            self.isRunning = isRunning
            self.analysedCount = analysedCount
            self.totalCount = totalCount
        }
    }

    package struct Inputs {
        // Local photos (PhotoKit enumeration).
        package let loadedAssetCount: Int
        package let totalAssetCount: Int?
        package let isLoadingLibrary: Bool
        // Cubby index (the remote hash index refresh).
        package let indexIsLoading: Bool
        package let indexHasIndex: Bool
        package let indexTotalCount: Int
        package let indexRemainingCount: Int
        package let indexError: String?
        // Match check (the on-device fingerprint scan against the Cubby index).
        package let isParticipating: Bool
        package let isScanning: Bool
        package let scannedCount: Int
        package let checkedCount: Int
        package let libraryCount: Int
        // Categories (the on-device classification sweep). `nil` when the sweep itself doesn't
        // exist yet (`AppModel.photoClassificationSweep` before `preparePhotoSubsystem()` opens
        // the analysis store) — the row still shows, marked off, rather than shifting the others.
        package let categories: CategoriesInput?

        package init(
            loadedAssetCount: Int,
            totalAssetCount: Int?,
            isLoadingLibrary: Bool,
            indexIsLoading: Bool,
            indexHasIndex: Bool,
            indexTotalCount: Int,
            indexRemainingCount: Int,
            indexError: String?,
            isParticipating: Bool,
            isScanning: Bool,
            scannedCount: Int,
            checkedCount: Int,
            libraryCount: Int,
            categories: CategoriesInput?
        ) {
            self.loadedAssetCount = loadedAssetCount
            self.totalAssetCount = totalAssetCount
            self.isLoadingLibrary = isLoadingLibrary
            self.indexIsLoading = indexIsLoading
            self.indexHasIndex = indexHasIndex
            self.indexTotalCount = indexTotalCount
            self.indexRemainingCount = indexRemainingCount
            self.indexError = indexError
            self.isParticipating = isParticipating
            self.isScanning = isScanning
            self.scannedCount = scannedCount
            self.checkedCount = checkedCount
            self.libraryCount = libraryCount
            self.categories = categories
        }
    }

    package static func derive(_ inputs: Inputs) -> [Stage] {
        let local = localStage(inputs)
        let localDone = isDone(local.state)
        return [
            local, indexStage(inputs, localDone: localDone), matchStage(inputs, localDone: localDone),
            categoriesStage(inputs, localDone: localDone),
        ]
    }

    private static func isDone(_ state: State) -> Bool {
        if case .done = state { return true }
        return false
    }

    private static func localStage(_ inputs: Inputs) -> Stage {
        let state: State =
            inputs.isLoadingLibrary
            ? .running(
                value: Double(inputs.loadedAssetCount), total: inputs.totalAssetCount.map(Double.init))
            : .done
        return Stage(
            id: "local", label: "Photos", state: state, count: inputs.loadedAssetCount,
            total: inputs.totalAssetCount ?? (inputs.isLoadingLibrary ? nil : inputs.loadedAssetCount))
    }

    private static func indexStage(_ inputs: Inputs, localDone: Bool) -> Stage {
        let checkedSoFar = max(0, inputs.indexTotalCount - inputs.indexRemainingCount)
        let state: State
        if let indexError = inputs.indexError {
            state = .failed(indexError)
        } else if !localDone {
            state = .waiting
        } else if inputs.indexIsLoading {
            state =
                inputs.indexHasIndex
                ? .running(value: Double(checkedSoFar), total: Double(inputs.indexTotalCount))
                : .running(value: nil, total: nil)
        } else if inputs.indexHasIndex {
            state = .done
        } else if !inputs.isParticipating {
            // `refresh()` skips the remote index entirely when matching is off, so it would
            // otherwise sit in `.waiting` forever and the panel would never collapse.
            state = .off("Off")
        } else {
            state = .waiting
        }
        return Stage(
            id: "index", label: "Cubby index", state: state,
            count: inputs.indexHasIndex ? checkedSoFar : nil, total: inputs.indexTotalCount)
    }

    private static func matchStage(_ inputs: Inputs, localDone: Bool) -> Stage {
        guard inputs.isParticipating else {
            return Stage(id: "match", label: "Matching", state: .off("Off"), count: nil, total: nil)
        }
        guard localDone else {
            return Stage(id: "match", label: "Matching", state: .waiting, count: nil, total: nil)
        }
        let checkedNow = inputs.isScanning ? inputs.scannedCount : inputs.checkedCount
        let state: State
        if inputs.isScanning {
            state = .running(value: Double(inputs.scannedCount), total: Double(inputs.libraryCount))
        } else if inputs.indexIsLoading || !inputs.indexHasIndex {
            state = .waiting
        } else {
            // A finished scan can leave photos unchecked for good (cloud-only originals it may
            // not download), so "done" means the scan ended, not `checkedCount == libraryCount`;
            // the caption keeps the true "x of y".
            state = .done
        }
        return Stage(
            id: "match", label: "Matching", state: state, count: checkedNow, total: inputs.libraryCount)
    }

    private static func categoriesStage(_ inputs: Inputs, localDone: Bool) -> Stage {
        guard inputs.isParticipating else {
            return Stage(id: "categories", label: "Categories", state: .off("Off"), count: nil, total: nil)
        }
        guard let categories = inputs.categories else {
            return Stage(
                id: "categories", label: "Categories", state: .off("Unavailable"), count: nil, total: nil)
        }
        let state: State
        if !localDone {
            state = .waiting
        } else if categories.isRunning {
            state = .running(
                value: Double(categories.analysedCount), total: Double(categories.totalCount))
        } else if categories.totalCount == 0 {
            // `totalCount` is set when a pass starts, so 0/0 means no pass has run yet.
            state = .off("Not started")
        } else if categories.analysedCount >= categories.totalCount {
            state = .done
        } else {
            // The sweep pauses (setting, thermal state, Low Power Mode, tab closed) and may not
            // resume this session; settled, so it never pins the panel open.
            state = .off("Paused")
        }
        let started = categories.totalCount > 0
        return Stage(
            id: "categories", label: "Categories", state: state,
            count: started ? categories.analysedCount : nil, total: categories.totalCount)
    }
}
