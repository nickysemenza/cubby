import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The one location chooser for Camera: it sets the place Count and Photo apply to.
struct LocationPickerSheet: View {
    @Bindable var capture: CaptureModel
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""

    private var filtered: [CaptureModel.LocationOption] {
        guard !query.isEmpty else { return capture.locations }
        return capture.locations.filter {
            $0.name.localizedCaseInsensitiveContains(query)
                || ($0.path?.localizedCaseInsensitiveContains(query) ?? false)
                || $0.id.rawValue.localizedCaseInsensitiveContains(query)
        }
    }

    var body: some View {
        NavigationStack {
            List(filtered) { option in
                Button {
                    capture.select(option)
                    dismiss()
                } label: {
                    RecordListRow(
                        title: option.name, imageURL: option.imageURL,
                        symbol: EntityCatalog[.location].sfSymbol
                    ) {
                        if let path = option.path, !path.isEmpty {
                            Text(path)
                        }
                    } rail: {
                        if option.id == capture.session.location {
                            Image(systemName: "checkmark")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(FieldGuideTokens.interaction)
                        }
                    }
                }
                .buttonStyle(.plain)
                .recordListRowInsets()
                .accessibilityAddTraits(option.id == capture.session.location ? .isSelected : [])
                .accessibilityIdentifier("capture.location.\(option.id.rawValue)")
            }
            .recordListStyle()
            .fieldGuideScreen()
            .overlay {
                if capture.locations.isEmpty, capture.loadingLocations {
                    LoadingIndicator(label: "Loading locations")
                } else if capture.locations.isEmpty, let error = capture.locationError {
                    LoadFailureView(title: "Couldn't load locations", message: error) {
                        await capture.loadLocations()
                    }
                } else if filtered.isEmpty, !query.isEmpty {
                    ContentUnavailableView.search(text: query)
                } else if filtered.isEmpty {
                    ContentUnavailableView(
                        "No locations", systemImage: "mappin.slash",
                        description: Text("Locations added in Cubby appear here."))
                }
            }
            .searchable(text: $query, prompt: "Filter locations")
            .navigationTitle("Location")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
            .task { if capture.locations.isEmpty { await capture.loadLocations() } }
            .refreshControl { await capture.loadLocations() }
        }
        .nativeSheet(.picker)
    }
}
