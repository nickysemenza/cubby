#!/usr/bin/env perl
use strict;
use warnings;

# Keep regex families separate so each retained operation can be scoped to its own source path.
my %rules = (
    date => qr{
        (?<![\w)\]?!])\.dateTime\b
        | \bFormatStyle\s*\.\s*dateTime\b
        | \.formatted\s*\(\s*(?:date\s*:|time\s*:|\.\s*(?:relative|iso8601)\b)
        | \bformat\s*:\s*\.\s*(?:relative|iso8601)\b
        | \bDate\s*\.\s*(?:FormatStyle|VerbatimFormatStyle|RelativeFormatStyle)\s*(?:\.\s*init\s*)?\(
        | \bstyle\s*:\s*\.\s*(?:date|time|relative|offset|timer)\b
    }x,
    formatter => qr{
        \b(?:DateFormatter|NumberFormatter|RelativeDateTimeFormatter)\s*(?:\.\s*init\s*)?\(
        | \b(?:DateFormatter|NumberFormatter)\s*\.\s*localizedString\s*\(
    }x,
    currency => qr{\.\s*currency\s*\(\s*code\s*:|\bnumberStyle\s*=\s*\.\s*currency\b},
    count => qr{
        \.formatted\s*\(\s*(?:\)|\.\s*number\b)
        | \bformat\s*:\s*\.\s*number\b
    }x,
);

my %count_paths = map { ("apps/apple/$_", 1) } qw(
    App/Shared/Activity/StandingRulesView.swift
    App/Shared/AppShell/DevView.swift
    App/Shared/Settings/SettingsView.swift
    App/Shared/Today/NeedsYouClusterTriageSheet.swift
    App/Shared/Today/TodayNeedsYouSection.swift
    CubbyFeatures/Sources/CubbyCooking/Recipe/RecipeSummaryView.swift
    CubbyFeatures/Sources/CubbyDesignSystem/Surfaces/Summary/FullRecordBridgeFooterView.swift
    CubbyFeatures/Sources/CubbyDesignSystemKitchenSink/KitchenSinkSummarySection.swift
    CubbyFeatures/Sources/CubbyPhoto/Library/PhotoLibraryHeader.swift
    CubbyFeatures/Sources/CubbyPhotoServices/Library/PhotoLibraryStages.swift
    CubbyFeatures/Sources/CubbyRecords/Entity/Detail/EntitySummaryFacts.swift
    CubbyKit/Sources/CubbyKit/Report/ReportChoiceAnswers.swift
);

# Each exception has a source path, a rule family and the specific retained operation.
my %exceptions = (
    date => {
        'App/LiveActivity/HouseholdPulseWidget.swift' => qr{snapshot\.updatedAt,\s*format:\s*\.dateTime\.hour\(\)\.minute\(\)},
        'App/LiveActivity/DeviceWorkWidget.swift' => qr{Text\(start,\s*style:\s*\.timer\)},
        'CubbyFeatures/Sources/CubbyDesignSystem/Domain/ErrorReportSheet.swift' => qr{diagnostic\.timestamp\.formatted\(date:\s*\.abbreviated,\s*time:\s*\.standard\)},
        'CubbyFeatures/Sources/CubbyPhoto/Library/PhotosRootView.swift' => qr{month\.id\.formatted\(\.dateTime\.month\(\.wide\)\.year\(\)\)},
        'CubbyFeatures/Sources/CubbyPhoto/Review/PhotoEntityChooser.swift' => qr{model\.captureDate\?\.formatted\(date:\s*\.abbreviated,\s*time:\s*\.omitted\)},
        'CubbyFeatures/Sources/CubbyPhoto/Review/PhotoReviewDeckScreen.swift' => qr{item\.capturedAt\?\.formatted\(date:\s*\.abbreviated,\s*time:\s*\.shortened\)},
        'CubbyFeatures/Sources/CubbyRecordWorkflows/Editors/EntityEditorSheet.swift' => qr{suggestion\.formatted\(date:\s*\.abbreviated,\s*time:\s*\.omitted\)},
        'CubbyFeatures/Sources/CubbyRecordWorkflows/PhotoBatch.swift' => qr{date\.formatted\(\.dateTime\.month\(\.abbreviated\)\.day\(\)\)},
        'CubbyKit/Sources/CubbyKitWorkflows/Today/HouseholdPulseSnapshot.swift' => qr{Date\.FormatStyle\(date:\s*\.omitted,\s*time:\s*\.shortened\)},
        'CubbyKit/Sources/cubby/CompanionCommand.swift' => qr{Date\.now\.formatted\(\.iso8601\.time\(includingFractionalSeconds:\s*false\)\)},
    },
    formatter => {
        'App/Shared/Audit/AdjustmentQuantityDraft.swift' => qr{\blet formatter = NumberFormatter\(\)},
        'CubbyFeatures/Sources/CubbyPhotoServices/Import/PhotoCaptureProvenance.swift' => qr{\blet formatter = DateFormatter\(\)},
        'CubbyFeatures/Sources/CubbyRecordWorkflows/PhotoBatch.swift' => qr{\blet formatter = DateFormatter\(\)},
        'CubbyKit/Sources/CubbyKit/List/EntityListSections.swift' => qr{\blet formatter = DateFormatter\(\)},
        'CubbyKit/Sources/CubbyKitPhoto/Photo/PhotoFile.swift' => qr{\blet formatter = DateFormatter\(\)},
    },
    count => {
        'App/Shared/AppShell/DevView.swift' => qr{entry\.timestamp\.formatted\(\)},
    },
);

sub blank {
    my ($value) = @_;
    $value =~ s/[^\n]/ /g;
    return $value;
}

# Blanks comments, line or trailing, but not a `//` inside a string literal ("https://...").
# Block comments are blanked first; a string is tracked per line, which is enough for the
# single-line literals a formatting call sits in.
sub strip_comments {
    my ($src) = @_;
    $src =~ s{/\*.*?\*/}{blank($&)}gse;
    my @lines = split /\n/, $src, -1;
    for my $line (@lines) {
        my $in_string = 0;
        for (my $i = 0; $i < length($line) - 1; $i++) {
            my $char = substr($line, $i, 1);
            if ($in_string && $char eq '\\') { $i++; next; }
            if ($char eq '"') { $in_string = !$in_string; next; }
            if (!$in_string && substr($line, $i, 2) eq '//') {
                substr($line, $i) = blank(substr($line, $i));
                last;
            }
        }
    }
    return join "\n", @lines;
}

# Parse strategies read dates rather than display them.
my $parse_strategy = qr{
    \bstrategy\s*:\s*\.\s*(?:dateTime|iso8601)\b
    | \bDate\s*\.\s*(?:FormatStyle|ISO8601FormatStyle)\s*(?:\.\s*init\s*)?\([^()]*\)\s*\.\s*(?:parseStrategy|parse)\b
}x;

sub violations {
    my ($file, $src) = @_;
    return () if $file =~ m{/(?:Tests|Generated)/};
    return () if $file eq 'apps/apple/CubbyKit/Sources/CubbyKit/Format/DatePresentation.swift';
    $src = strip_comments($src);
    $src =~ s/$parse_strategy/blank($&)/ge;
    my @violations;
    for my $family (sort keys %rules) {
        next if $family eq 'count' && !$count_paths{$file};
        my $body = $src;
        my $relative = $file =~ s{^apps/apple/}{}r;
        if (my $exception = $exceptions{$family}{$relative}) {
            $body =~ s/$exception/blank($&)/ge;
        }
        while ($body =~ /$rules{$family}/g) {
            my $line = 1 + (() = substr($body, 0, $-[0]) =~ /\n/g);
            push @violations, "$file:$line: inline $family formatting";
        }
    }
    return @violations;
}

if (@ARGV == 1 && $ARGV[0] eq '--self-test') {
    my $label = 'apps/apple/App/Shared/Activity/StandingRulesView.swift';
    my @cases = (
        [date => qq{Text("Updated \\(updatedAt,\n    format: .dateTime.hour())")}, 'DatePresentation.format(updatedAt, as: .clock)'],
        [formatter => "let formatter = Foundation.DateFormatter\n    ()", 'let parser = ISO8601DateFormatter()'],
        [currency => qq{Text("\\(value,\n    format: .currency(code: "USD"))")}, 'Text(ValueFormat.columnCurrency(value))'],
        [count => "Text(count.formatted(\n    .number))", 'Text(nutrition.formatted(calories: true))'],
    );
    for my $case (@cases) {
        my ($family, $rejected, $allowed) = @$case;
        my @found = violations($label, $rejected);
        die "expected exactly one $family violation, got @found\n"
            unless @found == 1 && $found[0] =~ /inline $family formatting$/;
        die "unexpected $family violation for $allowed\n" if violations($label, $allowed);
    }
    my $widget = 'apps/apple/App/LiveActivity/HouseholdPulseWidget.swift';
    die "the widget's update clock must be allowed\n"
        if violations($widget, 'Text("Updated \(snapshot.updatedAt, format: .dateTime.hour().minute())")');
    die "adjacent widget dates must still be checked\n"
        unless violations($widget, 'Text(other, format: .dateTime.hour().minute())');
    my @rejected = (
        [date => 'let style = Date.FormatStyle.init(date: .numeric)'],
        [date => 'Text(day, format: Date.FormatStyle.dateTime.year())'],
        [date => 'let url = "https://example.com"; Text(day, format: .dateTime.year())'],
        [formatter => 'DateFormatter.localizedString(from: day, dateStyle: .short, timeStyle: .none)'],
    );
    for my $case (@rejected) {
        my ($family, $snippet) = @$case;
        my @found = violations($label, $snippet);
        die "expected one $family violation for $snippet, got @found\n"
            unless @found == 1 && $found[0] =~ /inline $family formatting$/;
    }
    for my $snippet (
        'let kind = field.dateTime',
        'let label = DatePresentation.format(day, as: .clock) // was .dateTime.hour()',
        "/* Text(day, format: .dateTime) */\nlet label = name",
        'let day = try Date(raw, strategy: .dateTime.year().month().day())',
        'let day = try Date.FormatStyle(date: .numeric).parse(raw)',
    ) {
        my @found = violations($label, $snippet);
        die "unexpected violation for $snippet: @found\n" if @found;
    }
    print "Display-format guard: 19 snippet checks passed\n";
    exit 0;
}

my $failed = 0;
for my $file (@ARGV) {
    open my $fh, '<', $file or die "$file: $!\n";
    local $/;
    my $src = <$fh> // '';
    close $fh or die "$file: $!\n";
    for my $violation (violations($file, $src)) {
        print STDERR "$violation\n";
        $failed = 1;
    }
}
exit $failed;
