import SwiftUI

extension DeviceWorkPresentation {
    @MainActor @ViewBuilder var lockScreen: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Label(title, systemImage: self.systemName)
                    .font(.headline)
                    .lineLimit(2)
                Spacer()
                if let start = timerStart {
                    Text(start, style: .timer).font(.headline).monospacedDigit()
                        .multilineTextAlignment(.trailing)
                }
            }
            HStack {
                Text(detail)
                Spacer()
                if let progress {
                    Text(progress, format: .percent.precision(.fractionLength(0)))
                        .monospacedDigit()
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
            if let progress {
                ProgressView(value: progress)
                    .accessibilityLabel(title)
            }
        }
    }

    @MainActor @ViewBuilder var heading: some View {
        Label(title, systemImage: self.systemName)
            .font(.headline)
            .lineLimit(1)
    }

    @MainActor @ViewBuilder var trailing: some View {
        if let start = timerStart {
            Text(start, style: .timer).monospacedDigit()
        } else if let progress {
            Text(progress, format: .percent.precision(.fractionLength(0)))
                .monospacedDigit()
        }
    }

    @MainActor @ViewBuilder var details: some View {
        VStack(alignment: .leading) {
            Text(detail).font(.caption)
            if let progress {
                ProgressView(value: progress)
                    .accessibilityLabel(title)
            }
        }
    }

    @MainActor @ViewBuilder var mark: some View {
        Image(systemName: self.systemName)
            .accessibilityLabel(title)
    }

    @MainActor @ViewBuilder var compact: some View {
        if let start = timerStart {
            Text(start, style: .timer).monospacedDigit().frame(maxWidth: 52)
        } else if let progress {
            Text(progress, format: .percent.precision(.fractionLength(0)))
                .monospacedDigit()
        } else if isRunning {
            ProgressView("In progress").labelsHidden()
        }
    }

}
