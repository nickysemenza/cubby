import Foundation

package struct PhotoAnalysisLogEntry: Identifiable, Equatable {
    package enum Kind: Equatable {
        case progress
        case decision
        case abstention
        case fallback
        case error
    }

    package let id: Int
    package let timestamp: Date
    package let photoID: String?
    package let title: String
    package let detail: String?
    package let kind: Kind
}
