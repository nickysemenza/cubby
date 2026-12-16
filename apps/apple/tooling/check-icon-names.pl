#!/usr/bin/env perl
# Every SF Symbol an Apple view draws comes from the generated `CubbyIcon`
# (packages/schemas/src/values/icons.ts). A `systemName:` or `systemImage:` argument must
# therefore end in `.systemName`; prefer `Image(_ icon:)` and `Label(_:icon:)`.
# `AppShortcut(systemImageName:)` takes a `_const String`, so it keeps literals and
# this check does not match its label. Usage: check-icon-names.pl FILE...
use strict;
use warnings;

my $failed = 0;
for my $file (@ARGV) {
    open my $fh, '<', $file or die "$file: $!";
    my $src = do { local $/; <$fh> };
    close $fh;
    $src =~ s{^[ \t]*//[^\n]*}{}mg;    # comments may name the labels
    while ($src =~ /\b(systemName|systemImage)\s*:\s*/g) {
        my ($label, $start) = ($1, pos $src);
        my ($i, $depth, $quoted) = ($start, 0, 0);
        while ($i < length $src) {
            my $c = substr $src, $i, 1;
            if ($c eq '\\') { $i += 2; next }
            if ($c eq '"') { $quoted = !$quoted }
            elsif (!$quoted) {
                if ($c =~ /[(\[{]/) { $depth++ }
                elsif ($c =~ /[)\]}]/) { last if $depth == 0; $depth-- }
                elsif ($c eq ',' && $depth == 0) { last }
            }
            $i++;
        }
        my $arg = substr $src, $start, $i - $start;
        $arg =~ s/\s+\z//;
        next if $arg =~ /\.systemName\z/;
        next if $arg =~ /^String\b/;    # a declaration, not an argument
        my $line = 1 + (() = substr($src, 0, $start) =~ /\n/g);
        my ($shown) = $arg =~ /^([^\n]*)/;
        print "$file:$line: $label: $shown\n";
        $failed = 1;
        pos($src) = $start;
    }
}
exit $failed;
