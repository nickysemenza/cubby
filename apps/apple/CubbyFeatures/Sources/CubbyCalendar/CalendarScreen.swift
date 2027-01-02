import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Where a calendar is shown, which decides how its day detail presents.
package enum CalendarHost: Hashable {
    /// Its own section (the Mac sidebar, an iPad sidebar tab). No stack encloses it, so in a
    /// regular width the day card floats over the grid with a navigation stack of its own.
    case section
    /// Pushed on a stack (iPhone, a narrowed iPad window): the day is a non-modal sheet.
    case pushed
    /// An entity list's calendar slot (`meal.calendar`, …): kinds locked to the entity, narrowed
    /// to the records the list's filters match.
    case slot(EntityFilterState)
}

/// The household calendar: one screen across iPhone, iPad and Mac. Day buckets and totals come
/// from the server's range read; this screen only places them.
package struct CalendarScreen: View {
    let request: CalendarRequest
    let host: CalendarHost

    @Environment(AppModel.self) private var appModel
    #if os(iOS)
        @Environment(\.horizontalSizeClass) private var sizeClass
    #endif
    @State private var model: CalendarModel?

    package init(request: CalendarRequest = CalendarRequest(), host: CalendarHost) {
        self.request = request
        self.host = host
    }

    private struct ModelKey: Hashable {
        let host: String
        let calendar: CalendarHost
    }

    package var body: some View {
        Group {
            if let model {
                CalendarContent(model: model, host: host, isRegular: isRegular)
            } else {
                LoadingIndicator.screen(label: "Loading calendar")
            }
        }
        .task(id: ModelKey(host: appModel.host, calendar: host)) {
            model = makeModel()
        }
    }

    private var isRegular: Bool {
        #if os(macOS)
            true
        #else
            sizeClass == .regular
        #endif
    }

    private func makeModel() -> CalendarModel {
        let client = appModel.client
        let locked = request.lockedKind
        let period =
            request.period ?? (locked != nil ? .month : isRegular ? .fourWeeks : .week)
        var narrow: CalendarModel.Narrow?
        if case .slot(let filters) = host, let locked, let entity = locked.entity, !filters.isEmpty {
            narrow = { window in
                let ids = try await client.listAllIDs(EntityCatalog[entity], filters: filters)
                return window.keeping(recordIDs: ids, of: locked)
            }
        }
        let model = CalendarModel(
            client: client, period: period, anchor: request.date.flatMap(CalendarDays.epochDay),
            lockedKinds: locked.map { [$0] }, narrow: narrow)
        if let day = request.date.flatMap(CalendarDays.epochDay) { model.selectedDay = day }
        return model
    }
}

/// The loaded calendar: header, the period's body, and the day card or sheet.
private struct CalendarContent: View {
    @Bindable var model: CalendarModel
    let host: CalendarHost
    let isRegular: Bool

    @Environment(AppModel.self) private var appModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    @State private var detail: CalendarDetailSubject?
    @State private var detailPath: [CalendarDetailDestination] = []
    @State private var detent: PresentationDetent = .medium
    @State private var shade: CalendarShade = .events
    @State private var rangeSelection: DayRange?
    @FocusState private var gridFocused: Bool

    private static let peekDetent = PresentationDetent.height(168)
    private static let cardWidth: CGFloat = 360
    /// The card's inset from the grid: tight on Mac, a thumb's margin on iPad.
    private static var cardInset: CGFloat {
        #if os(macOS)
            return CubbyTokens.Space.sm
        #else
            return CubbyTokens.Space.md
        #endif
    }

    /// A floating card needs a regular width and no enclosing stack; everywhere else it is a sheet.
    private var usesCard: Bool {
        if case .section = host { return isRegular }
        return false
    }

    /// iPad's floating tab bar reserves room only for a navigation bar, and the section calendar has
    /// no enclosing stack (the card owns one), so its header steps below the bar itself.
    @ScaledMetric(relativeTo: .body) private var tabBarHeight: CGFloat = 56
    private var floatingTabBarClearance: CGFloat {
        #if os(iOS)
            if case .section = host, isRegular { return tabBarHeight }
        #endif
        return 0
    }

    private var periods: [CalendarViewPeriod] {
        isRegular ? [.week, .fortnight, .fourWeeks, .month, .quarter, .year] : [.week, .month, .year]
    }

    /// A phone's pushed calendar puts its title and period in the navigation bar and keeps one
    /// line for the totals and ‹ Today ›; every other host draws the full header.
    private var usesBarHeader: Bool {
        if case .pushed = host { return !isRegular }
        return false
    }

    var body: some View {
        VStack(spacing: 0) {
            if usesBarHeader {
                CalendarCompactBar(model: model)
            } else {
                CalendarHeader(
                    model: model, periods: periods, isRegular: isRegular,
                    isPlanSection: host == .section,
                    showsCardToggle: usesCard, isCardShown: detail != nil,
                    onPeriod: { show(period: $0) }, onToggleCard: toggleCard
                )
                .padding(.top, floatingTabBarClearance)
            }
            Rectangle().fill(CubbyTokens.hairline).frame(height: 1)
            ZStack(alignment: cardAlignment) {
                // Keyboard focus only where a hardware keyboard drives the grid (iPad, Mac).
                content
                    .focusable(isRegular)
                    .focusEffectDisabled()
                    .focused($gridFocused)
                    .onKeyPress(keys: [.leftArrow, .rightArrow, .upArrow, .downArrow, .return, .escape]) {
                        handleKey($0.key) ? .handled : .ignored
                    }
                if usesCard, let detail, let window = model.window {
                    card(detail, window: window)
                        .transition(
                            reduceMotion
                                ? .opacity
                                : .move(edge: cardAlignment == .leading ? .leading : .trailing)
                                    .combined(with: .opacity))
                }
            }
            .animation(reduceMotion ? nil : .snappy(duration: 0.25), value: detail)
            .animation(reduceMotion ? nil : .snappy(duration: 0.25), value: cardAlignment)
        }
        .background(CubbyTokens.canvas)
        .navigationTitle(
            usesBarHeader
                ? CalendarStyle.title(model.range, period: model.period)
                : host == .section ? SidebarManifest.Root.plan.label : "Calendar"
        )
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if usesBarHeader {
                    ToolbarItem(placement: .principal) {
                        CalendarPeriodMenu(model: model, periods: periods, onPeriod: { show(period: $0) })
                    }
                    if model.lockedKinds == nil {
                        ToolbarItem(placement: .topBarTrailing) { CalendarFilterMenu(model: model) }
                    }
                    if model.supportsGoogleCalendars {
                        ToolbarItem(placement: .topBarTrailing) {
                            GoogleCalendarsMenu(model: model, showsYearLayout: false)
                        }
                    }
                }
            }
        #endif
        .sheet(isPresented: sheetPresented) { sheet }
        .task(id: model.windowKey) { await model.load() }
        .onChange(of: model.range.active) {
            let active = model.range.active
            switch detail {
            case .day(let day) where !active.contains(day) && model.selectedDay != day:
                closeDetail()
            case .range(let days) where !active.contains(days.start) || !active.contains(days.end - 1):
                closeDetail()
            default:
                break
            }
        }
        .refreshesCalendarDay(model)
        .task { await model.refreshStaleGoogleCalendars() }
        .reloadsForEntityChanges(of: model.refreshKeys) {
            await model.refresh()
        }
        .onChange(of: appModel.navigator.pendingCalendar, initial: true) { _, _ in
            guard case .section = host, let request = appModel.navigator.takeCalendarRequest() else { return }
            apply(request)
        }
        .onChange(of: isRegular) { _, regular in
            // Periods a phone does not offer fall back to the nearest it does, preserving the
            // selected day and any open record across iPad resizing.
            if !regular, !periods.contains(model.period) {
                model.show(period: model.period.months == nil && model.period != .year ? .week : .month)
            }
            if !regular, !detailPath.isEmpty {
                detent = .large
            }
        }
        .onAppear { gridFocused = true }
        .onChange(of: appModel.navigator.section) { _, _ in
            // A tab keeps this view, its own or pushed, when another tab shows; the next visit
            // starts on Mine.
            model.orders = .mine
        }
        .onChange(of: model.orders) { _, orders in
            // The day stays open on what Mine shows, but not on a record only Everyone showed.
            if orders == .mine { detailPath = [] }
        }
    }

    // MARK: Period bodies

    @ViewBuilder
    private var content: some View {
        if let window = model.window {
            periodBody(window)
                .overlay(alignment: .top) {
                    if case .loading = model.phase {
                        LoadingIndicator.spinner(label: "Loading calendar").padding(
                            .top, CubbyTokens.Space.sm)
                    }
                }
        } else if case .failed(let message) = model.phase {
            LoadFailureView(title: "calendar", message: message) { await model.refresh() }
        } else {
            LoadingIndicator.screen(label: "Loading calendar")
        }
    }

    @ViewBuilder
    private func periodBody(_ window: CalendarWindow) -> some View {
        if model.period == .year {
            VStack(spacing: 0) {
                CalendarShadeBar(shade: $shade)
                    .padding(.horizontal, CubbyTokens.Space.md)
                    .padding(.vertical, CubbyTokens.Space.sm)
                if isRegular {
                    CalendarYearGrid(
                        model: model, window: window, shade: shade, selection: $rangeSelection,
                        onSelectDay: { select($0) },
                        onSelectRange: { range in
                            detailPath = []
                            detail = .range(range)
                        })
                } else {
                    // The year looks back: open on the selected (or current) month, not January.
                    ScrollViewReader { proxy in
                        ScrollView {
                            CalendarMiniYear(model: model, window: window, shade: shade)
                                .padding(CubbyTokens.Space.md)
                        }
                        .onAppear {
                            let day = model.selectedDay ?? model.today
                            proxy.scrollTo(CalendarDays.startOfMonth(day), anchor: .center)
                        }
                    }
                }
            }
        } else if !isRegular && model.period == .week {
            CalendarAgenda(model: model, window: window, onSelectDay: { select($0) }, onOpen: open)
        } else if !isRegular {
            CalendarMonthDots(model: model, window: window, onOpen: open)
        } else {
            CalendarWeekGrid(model: model, window: window, onSelect: { select($0) })
        }
    }

    // MARK: Day card (regular) and sheet (compact, pushed, slot)

    /// The card sits on the side away from the selected day, so it never covers what it describes.
    private var cardAlignment: Alignment {
        guard let detail else { return .trailing }
        let day: EpochDay
        switch detail {
        case .day(let selected): day = selected
        case .range(let range): day = range.start
        }
        let placement =
            model.period == .year
            ? model.yearLayout.placement(in: model.range.active)
            : CalendarLayout.placeWeeks(model.range.visible, weeksPerRow: 1)
        let col = placement.position[day]?.col ?? CalendarDays.weekday(day)
        return Double(col) / Double(placement.cols) >= 0.5 ? .leading : .trailing
    }

    private func card(_ subject: CalendarDetailSubject, window: CalendarWindow) -> some View {
        let shape = RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
        return detailStack(subject, window: window)
            .frame(width: Self.cardWidth)
            .frame(maxHeight: .infinity)
            .background(CubbyTokens.surface)
            .clipShape(shape)
            .overlay {
                shape.strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                    .allowsHitTesting(false)
            }
            .shadow(color: .black.opacity(colorScheme == .dark ? 0.32 : 0.10), radius: 14, y: 5)
            .padding(Self.cardInset)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Day details")
    }

    private var sheetPresented: Binding<Bool> {
        Binding(
            get: { !usesCard && detail != nil },
            set: { presented in
                // Only clear selection when the user dismisses the sheet in compact width; when
                // an iPad widens to regular, `usesCard` takes over with the same day and record.
                if !presented, !usesCard {
                    detail = nil
                    detailPath = []
                }
            })
    }

    @ViewBuilder
    private var sheet: some View {
        if let detail, let window = model.window {
            detailStack(detail, window: window)
                .presentationDetents([Self.peekDetent, .medium, .large], selection: $detent)
                .presentationBackgroundInteraction(.enabled(upThrough: .medium))
                .presentationDragIndicator(.visible)
                // A record drilled inside the sheet needs the room: rise to large on push.
                .onChange(of: detailPath.count) { old, new in
                    if new > old { detent = .large }
                }
                #if os(macOS)
                    .frame(minWidth: 420, minHeight: 520)
                #endif
                .environment(appModel)
        }
    }

    private func detailStack(_ subject: CalendarDetailSubject, window: CalendarWindow) -> some View {
        CalendarDetailStack(
            subject: subject, window: window, model: model, path: $detailPath,
            onOpenFull: openFull, onOpenWeeks: openWeeks, onClose: closeDetail)
    }

    // MARK: Actions

    /// Tapping a day selects it and shows it: the card retargets in place, the sheet follows.
    private func select(_ day: EpochDay) {
        model.jump(to: day)
        rangeSelection = nil
        detailPath = []
        detail = .day(day)
        if !usesCard && detent == .large { detent = .medium }
    }

    /// An item tapped in an agenda or list opens its record inside the day's own stack.
    private func open(_ entry: CalendarEntry, on day: EpochDay) {
        let selected = entry.kind == .event ? min(max(day, entry.start), entry.end - 1) : day
        model.jump(to: selected)
        detail = .day(selected)
        detailPath = CalendarDetailDestination(entry).map { [$0] } ?? []
        if !usesCard { detent = .large }
    }

    private func closeDetail() {
        detail = nil
        detailPath = []
        rangeSelection = nil
        gridFocused = true
    }

    private func toggleCard() {
        if detail != nil {
            closeDetail()
        } else {
            select(model.selectedDay ?? model.today)
        }
    }

    /// ↗: the record leaves the calendar for its full route.
    private func openFull(_ record: RecordSelection) {
        closeDetail()
        if case .section = host {
            appModel.navigator.open(.entity(record.key, id: record.id))
        } else {
            appModel.navigator.openRecord(record)
        }
    }

    /// A dragged range on Year opens as the weeks it spans.
    private func openWeeks(_ range: DayRange) {
        closeDetail()
        let period: CalendarViewPeriod =
            switch range.count {
            case ...7: .week
            case ...14: .fortnight
            case ...28: .fourWeeks
            default: .quarter
            }
        model.show(period: period, at: period == .quarter ? range.end - 1 : range.start)
    }

    private func show(period: CalendarViewPeriod) {
        rangeSelection = nil
        if case .range = detail { closeDetail() }
        model.show(period: period)
    }

    private func apply(_ request: CalendarRequest) {
        let day = request.date.flatMap(CalendarDays.epochDay)
        let period = request.period.flatMap { periods.contains($0) ? $0 : nil } ?? model.period
        if let day {
            model.show(period: period, at: day)
            select(day)
        } else if request.period != nil {
            model.show(period: period)
        }
    }

    /// ←→ move a day, ↑↓ a row (a week, or four in Year), Return opens the card then the day's first
    /// record, Esc closes the record and then the card.
    private func handleKey(_ key: KeyEquivalent) -> Bool {
        switch key {
        case .leftArrow, .rightArrow, .upArrow, .downArrow:
            if model.period == .year, model.yearLayout == .months, key == .upArrow || key == .downArrow {
                let day = model.selectedDay ?? model.today
                model.moveSelection(by: CalendarDays.addMonths(day, key == .upArrow ? -1 : 1) - day)
            } else {
                let row = model.period == .year ? model.yearLayout.columns : 7
                let step = key == .leftArrow ? -1 : key == .rightArrow ? 1 : key == .upArrow ? -row : row
                model.moveSelection(by: step)
            }
            if let day = model.selectedDay, detail != nil { select(day) }
            return true
        case .return:
            guard let window = model.window else { return false }
            let day = model.selectedDay ?? model.today
            if detail == nil {
                select(day)
            } else if detailPath.isEmpty, let first = window.entries(on: day, where: model.isVisible).first,
                let destination = CalendarDetailDestination(first)
            {
                detailPath = [destination]
            } else {
                return false
            }
            return true
        case .escape:
            if !detailPath.isEmpty {
                detailPath.removeLast()
            } else if detail != nil {
                closeDetail()
            } else {
                return false
            }
            return true
        default:
            return false
        }
    }
}

/// Title, totals, ‹ Today ›, the period control, Plan destinations and the kinds filter.
private struct CalendarHeader: View {
    @Bindable var model: CalendarModel
    let periods: [CalendarViewPeriod]
    let isRegular: Bool
    let isPlanSection: Bool
    let showsCardToggle: Bool
    let isCardShown: Bool
    let onPeriod: (CalendarViewPeriod) -> Void
    let onToggleCard: () -> Void
    @Environment(AppModel.self) private var appModel

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            #if os(iOS)
                if isPlanSection, !isRegular {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        Text(SidebarManifest.Root.plan.label)
                            .font(.cubbyHeadline)
                            .foregroundStyle(CubbyTokens.foreground)
                            .accessibilityAddTraits(.isHeader)
                        Spacer(minLength: CubbyTokens.Space.xs)
                        globalControls
                    }
                }
            #endif
            ViewThatFits(in: .horizontal) {
                HStack(spacing: CubbyTokens.Space.md) {
                    titleBlock
                    Spacer(minLength: CubbyTokens.Space.sm)
                    CalendarStepper(model: model)
                    periodPicker.fixedSize()
                    tools
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        titleBlock
                        Spacer(minLength: CubbyTokens.Space.sm)
                        tools
                    }
                    HStack(spacing: CubbyTokens.Space.sm) {
                        periodPicker
                        CalendarStepper(model: model)
                    }
                }
            }
        }
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.sm)
    }

    #if os(iOS)
        @ViewBuilder
        private var globalControls: some View {
            HStack(spacing: CubbyTokens.Space.xs) {
                Button {
                    appModel.navigator.openSearch()
                } label: {
                    Label("Search", icon: .search)
                }
                .labelStyle(.iconOnly)
                .accessibilityIdentifier("global.search")
                .frame(minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
                GlobalCreateMenu()
                    .labelStyle(.iconOnly)
                    .frame(minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
                Button {
                    appModel.navigator.openCamera(mode: nil)
                } label: {
                    Label("Capture", icon: .camera)
                }
                .labelStyle(.iconOnly)
                .accessibilityHint("Opens the camera to scan, count, or photograph")
                .accessibilityIdentifier("capture.toolbar")
                .frame(minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
            }
        }
    #endif

    private var titleBlock: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(CalendarStyle.title(model.range, period: model.period))
                .font(.cubbyHeadline)
                .foregroundStyle(CubbyTokens.foreground)
                .accessibilityAddTraits(.isHeader)
            if let window = model.window {
                Text(CalendarTotals.line(window, model: model))
                    .font(.footnote.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .lineLimit(2)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var periodPicker: some View {
        Picker(
            "Period",
            selection: Binding(get: { model.period }, set: { onPeriod($0) })
        ) {
            ForEach(periods, id: \.self) { period in
                Text(isRegular ? period.shortLabel : period.title).tag(period)
                    .accessibilityLabel(period.title)
            }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
    }

    @ViewBuilder
    private var tools: some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            #if os(iOS)
                if isPlanSection, isRegular {
                    globalControls
                }
                if isPlanSection {
                    PlanDestinationsMenu()
                }
            #endif
            if model.lockedKinds == nil { CalendarFilterMenu(model: model) }
            if model.supportsGoogleCalendars {
                GoogleCalendarsMenu(model: model, showsYearLayout: isRegular && model.period == .year)
            }
            if showsCardToggle {
                Button(
                    isCardShown ? "Hide Day Details" : "Show Day Details",
                    systemImage: CubbyIcon.inspector.systemName, action: onToggleCard
                )
                .labelStyle(.iconOnly)
                .keyboardShortcut("i", modifiers: .command)
                .help("Show or hide day details (⌘I)")
                .frame(minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
            }
        }
    }
}

#if os(iOS)
    /// Keeps Garden year and the rest of Plan's shared manifest destinations (Meals, Outings,
    /// Projects, Tasks, What can I make?) directly reachable from Plan's
    /// calendar. On Mac the sidebar nests them under Plan.
    private struct PlanDestinationsMenu: View {
        @Environment(AppModel.self) private var appModel

        private var destinations: [SidebarManifest.Destination] {
            SidebarManifest.destinations(in: .plan).filter { $0.id != .calendar }
        }

        var body: some View {
            Menu {
                ForEach(destinations) { destination in
                    if let entity = destination.entity, destination.nativeDestination != nil {
                        Button(destination.label, systemImage: EntityCatalog[entity].icon.systemName) {
                            appModel.navigator.openEntityList(entity)
                        }
                    } else {
                        OpenOnWebButton(
                            target: destination.webTarget,
                            label: "Open \(destination.label) on web"
                        )
                    }
                }
            } label: {
                Label("Plan", icon: .garden)
            }
            .labelStyle(.iconOnly)
            .help("Garden year and Plan views")
            .accessibilityLabel("Garden year and Plan views")
            .accessibilityIdentifier("plan.destinations")
            .frame(minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
        }
    }
#endif

/// ‹ Today ›: steps by the period.
private struct CalendarStepper: View {
    let model: CalendarModel

    var body: some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            Button {
                model.step(-1)
            } label: {
                Label("Previous", icon: .chevronLeft)
                    .labelStyle(.iconOnly)
                    .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
            }
            .help("Previous \(model.period.title.lowercased())")
            Button {
                model.goToToday()
            } label: {
                Text("Today")
                    .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
            }
            .help("Go to today")
            Button {
                model.step(1)
            } label: {
                Label("Next", icon: .chevronRight)
                    .labelStyle(.iconOnly)
                    .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
            }
            .help("Next \(model.period.title.lowercased())")
        }
        .buttonStyle(.bordered)
    }
}

/// Whose orders and which kinds show: Mine or Everyone, one toggle per kind, and Show All once
/// any is hidden.
private struct CalendarFilterMenu: View {
    @Bindable var model: CalendarModel

    var body: some View {
        Menu {
            if model.supportsOrderScope {
                OrderScopePicker(selection: $model.orders, style: .menu)
            }
            ForEach(CalendarEntryKind.allCases, id: \.self) { kind in
                Toggle(
                    isOn: Binding(
                        get: { !model.hiddenKinds.contains(kind) },
                        set: { shown in
                            if shown {
                                model.hiddenKinds.remove(kind)
                            } else {
                                model.hiddenKinds.insert(kind)
                            }
                        })
                ) {
                    Label(CalendarStyle.label(kind), icon: CalendarStyle.symbol(kind))
                }
            }
            if !model.hiddenKinds.isEmpty {
                Divider()
                Button("Show All") { model.hiddenKinds = [] }
            }
        } label: {
            Label(
                "Filter",
                icon: .filter
            ).symbolVariant(model.hiddenKinds.isEmpty ? .none : .fill)
        }
        .labelStyle(.iconOnly)
        .help("Choose whose orders and which kinds show")
        .accessibilityValue(model.supportsOrderScope ? model.orders.label : "")
        .frame(minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
    }
}

private struct GoogleCalendarsMenu: View {
    @Bindable var model: CalendarModel
    let showsYearLayout: Bool

    var body: some View {
        Menu {
            ForEach(model.googleCalendars.filter { $0.enabled && !$0.isCubbySubscription }, id: \.id) {
                calendar in
                Toggle(
                    calendar.name,
                    isOn: Binding(
                        get: { !model.hiddenCalendarIDs.contains(calendar.id) },
                        set: { visible in
                            if visible {
                                model.hiddenCalendarIDs.remove(calendar.id)
                            } else {
                                model.hiddenCalendarIDs.insert(calendar.id)
                            }
                        }))
            }
            if !model.googleCalendars.isEmpty { Divider() }
            Toggle("Show timed events", isOn: $model.showTimed)
            Toggle("Hide recurring", isOn: $model.hideRecurring)
            if showsYearLayout {
                Picker("Year layout", selection: $model.yearLayout) {
                    ForEach(CalendarModel.YearLayout.allCases, id: \.self) { layout in
                        Text(layout.rawValue).tag(layout)
                    }
                }
            }
            Divider()
            Button(
                model.isSyncingGoogle ? "Refreshing Google Calendar…" : "Refresh Google Calendar",
                systemImage: CubbyIcon.refresh.systemName
            ) {
                Task { await model.refreshGoogleCalendars() }
            }
            .disabled(model.isSyncingGoogle)
            if let message = model.googleSyncError { Text(message) }
        } label: {
            Label("Calendars", systemImage: CubbyIcon.calendar.systemName)
        }
        .labelStyle(.iconOnly)
        .help("Choose calendars and event filters")
        .frame(minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
    }
}

/// The navigation bar's title on a phone: the period's dates, opening Week · Month · Year.
private struct CalendarPeriodMenu: View {
    let model: CalendarModel
    let periods: [CalendarViewPeriod]
    let onPeriod: (CalendarViewPeriod) -> Void

    var body: some View {
        let title = CalendarStyle.title(model.range, period: model.period)
        Menu {
            Picker("Period", selection: Binding(get: { model.period }, set: { onPeriod($0) })) {
                ForEach(periods, id: \.self) { Text($0.title).tag($0) }
            }
        } label: {
            HStack(spacing: CubbyTokens.Space.xs) {
                Text(title).font(.headline).monospacedDigit()
                Image(.chevronDown).font(.caption.weight(.semibold))
            }
            .foregroundStyle(CubbyTokens.foreground)
            .frame(minHeight: CubbyTokens.touchTarget)
            .contentShape(Rectangle())
        }
        .accessibilityLabel("\(title), \(model.period.title)")
        .accessibilityHint("Chooses Week, Month or Year")
    }
}

/// A phone's one line under the bar: the period's totals, then ‹ Today ›.
private struct CalendarCompactBar: View {
    let model: CalendarModel

    var body: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            if let window = model.window {
                CalendarTotals.text(window, model: model)
                    .font(.footnote.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
            Spacer(minLength: 0)
            CalendarStepper(model: model)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.bottom, CubbyTokens.Space.xs)
    }
}

/// The period's totals: "$412 spent · $180 planned · Dinners 5/7 · 2 unslotted · 3 late".
private enum CalendarTotals {
    /// Dinners are household-wide, so a calendar with meals hidden or locked to one kind leaves
    /// them out. Week → Month plan ahead (Dinners x/n); the long periods look back and count
    /// meals instead. Late items say how many; otherwise the open tasks.
    static func parts(
        _ window: CalendarWindow, model: CalendarModel, compact: Bool = false
    ) -> (plain: [String], late: Int) {
        let range = model.range.active
        let totals = window.totals(range)
        var parts = ["\(CalendarStyle.money(totals.actualSpend)) spent"]
        if totals.plannedSpend != 0 { parts.append("\(CalendarStyle.money(totals.plannedSpend)) planned") }
        let looksBack = [.quarter, .halfYear, .year].contains(model.period)
        if model.showsDinners && !looksBack {
            parts.append("Dinners \(totals.dinnerDays)/\(range.count)")
            if !compact, totals.unslottedMealCount > 0 {
                parts.append("\(totals.unslottedMealCount) unslotted")
            }
        } else if model.showsDinners && totals.mealCount > 0 {
            parts.append(totals.mealCount == 1 ? "1 meal" : "\(totals.mealCount) meals")
        }
        let late =
            range.contains(model.today)
            ? window.entries(on: model.today, where: model.isVisible)
                .filter { $0.lateDays(today: model.today) != nil }.count
            : 0
        if late == 0, totals.openTaskCount > 0 {
            parts.append(totals.openTaskCount == 1 ? "1 open task" : "\(totals.openTaskCount) open tasks")
        }
        return (parts, late)
    }

    static func line(_ window: CalendarWindow, model: CalendarModel) -> String {
        let (plain, late) = parts(window, model: model)
        return (plain + (late > 0 ? ["\(late) late"] : [])).joined(separator: " · ")
    }

    /// The phone bar's line, without unslotted meals, the late count in urgency.
    static func text(_ window: CalendarWindow, model: CalendarModel) -> Text {
        let (plain, late) = parts(window, model: model, compact: true)
        let base = Text(plain.joined(separator: " · "))
        guard late > 0 else { return base }
        return Text("\(base) · \(Text("\(late) late").foregroundStyle(CubbyTokens.urgency))")
    }
}

extension View {
    /// Re-reads `model` at household midnight and whenever the scene resumes on another day.
    func refreshesCalendarDay(_ model: CalendarModel?, prefetchingNeighbours: Bool = true) -> some View {
        modifier(CalendarDayRefresh(model: model, prefetchingNeighbours: prefetchingNeighbours))
    }
}

private struct CalendarDayRefresh: ViewModifier {
    let model: CalendarModel?
    let prefetchingNeighbours: Bool

    @Environment(\.scenePhase) private var scenePhase

    private struct Key: Hashable {
        let model: ObjectIdentifier?
        let phase: ScenePhase
    }

    func body(content: Content) -> some View {
        // An inactive Mac window still shows the calendar at midnight.
        content.task(id: Key(model: model.map(ObjectIdentifier.init), phase: scenePhase)) {
            guard let model, scenePhase != .background else { return }
            while !Task.isCancelled {
                await model.refreshForHouseholdDay(prefetchingNeighbours: prefetchingNeighbours)
                let midnight = CalendarDays.date(CalendarDays.householdToday() + 1)
                // A second past it, so the server is on the new day too.
                try? await Task.sleep(for: .seconds(midnight.timeIntervalSinceNow + 1))
            }
        }
    }
}
