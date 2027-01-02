import SwiftUI

/// A small one-of-N switcher for rows inside a `List` or `Form`. On iOS it is the system
/// segmented picker. On Mac it is a row of plain buttons: an `NSSegmentedControl` hosted in a
/// List or Form row re-measures itself on every row layout, which locked AttributeGraph in a
/// permanent update loop on the Recipe detail. Free-standing toolbars keep the system picker.
package struct ChoiceStrip<Value: Hashable>: View {
    package let title: String
    @Binding package var selection: Value
    package let options: [(value: Value, label: String)]
    /// Shows the title beside the strip on Mac, as a Form row's label; iOS segmented pickers
    /// never draw one.
    package var showsTitle = false

    package init(
        _ title: String, selection: Binding<Value>, options: [(value: Value, label: String)],
        showsTitle: Bool = false
    ) {
        self.title = title
        _selection = selection
        self.options = options
        self.showsTitle = showsTitle
    }

    package var body: some View {
        #if os(macOS)
            if showsTitle {
                LabeledContent(title) { fittingStrip }
            } else {
                fittingStrip
            }
        #else
            ViewThatFits(in: .horizontal) {
                segmentedPicker
                ScrollView(.horizontal) {
                    compactStrip
                }
                .scrollIndicators(.hidden)
            }
        #endif
    }

    private func optionStrip<Label: View>(
        @ViewBuilder label: @escaping (String, Bool) -> Label
    ) -> some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            ForEach(options, id: \.value) { option in
                let isOn = option.value == selection
                Button {
                    selection = option.value
                } label: {
                    label(option.label, isOn)
                        .lineLimit(1)
                        .foregroundStyle(
                            isOn ? CubbyTokens.foreground : CubbyTokens.graphiteSecondary
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isOn ? .isSelected : [])
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(title)
    }

    #if os(macOS)
        private var fittingStrip: some View {
            ViewThatFits(in: .horizontal) {
                strip
                ScrollView(.horizontal) {
                    strip
                }
                .scrollIndicators(.hidden)
            }
        }

        private var strip: some View {
            optionStrip { text, isOn in
                Text(text)
                    .padding(.horizontal, CubbyTokens.Space.sm)
                    .frame(minHeight: CubbyTokens.controlHeight - 4)
                    .background(
                        RoundedRectangle(
                            cornerRadius: CubbyTokens.Radius.control, style: .continuous
                        )
                        .fill(isOn ? CubbyTokens.surface : Color.clear)
                    )
            }
            .padding(CubbyTokens.Space.xs)
            .background(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
                    .fill(CubbyTokens.well)
            )
            .fixedSize()
        }
    #else
        private var segmentedPicker: some View {
            Picker(title, selection: $selection) {
                ForEach(options, id: \.value) { option in
                    Text(option.label).tag(option.value)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
        }

        private var compactStrip: some View {
            optionStrip { text, isOn in
                Text(text)
                    .font(.subheadline.weight(isOn ? .semibold : .regular))
                    .padding(.horizontal, CubbyTokens.Space.md)
                    .frame(minHeight: 32)
                    .background(
                        Capsule().fill(isOn ? CubbyTokens.surface : Color.clear)
                    )
                    .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
            }
            .padding(.horizontal, CubbyTokens.Space.xs)
            .background(Capsule().fill(CubbyTokens.well))
        }
    #endif
}
