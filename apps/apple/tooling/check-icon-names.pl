#!/usr/bin/env perl
# Every SF Symbol an Apple view draws comes from the generated `CubbyIcon`
# (packages/schemas/src/values/icons.ts). A `systemName:` or `systemImage:` argument must
# therefore end in `.systemName`; prefer `Image(_ icon:)` and `Label(_:icon:)`.
# `AppShortcut(systemImageName:)` takes a `_const String`, so it keeps literals and
# this check does not match its label. Usage: check-icon-names.pl FILE...
use strict;
use warnings;

sub strip_comments {
    my ($s) = @_;
    my $out = '';
    my $len = length $s;
    my $i = 0;
    my $block_depth = 0;
    while ($i < $len) {
        my $c = substr($s, $i, 1);
        my $two = $i + 1 < $len ? substr($s, $i, 2) : '';
        if ($block_depth > 0) {
            if ($two eq '/*') { $block_depth++; $i += 2; next }
            if ($two eq '*/') { $block_depth--; $i += 2; next }
            $out .= "\n" if $c eq "\n";
            $i++;
            next;
        }
        if ($two eq '//') {
            my $nl = index($s, "\n", $i);
            last if $nl < 0;
            $out .= "\n";
            $i = $nl + 1;
            next;
        }
        if ($two eq '/*') {
            $block_depth = 1;
            $i += 2;
            next;
        }
        if ($i + 2 < $len && substr($s, $i, 3) eq '"""') {
            $out .= '"""';
            $i += 3;
            while ($i < $len) {
                if (substr($s, $i, 1) eq '\\' && $i + 1 < $len) {
                    $out .= substr($s, $i, 2);
                    $i += 2;
                    next;
                }
                if ($i + 2 < $len && substr($s, $i, 3) eq '"""') {
                    $out .= '"""';
                    $i += 3;
                    last;
                }
                $out .= substr($s, $i, 1);
                $i++;
            }
            next;
        }
        if ($c eq '"') {
            $out .= $c;
            $i++;
            while ($i < $len) {
                my $sc = substr($s, $i, 1);
                if ($sc eq '\\' && $i + 1 < $len) {
                    $out .= substr($s, $i, 2);
                    $i += 2;
                    next;
                }
                $out .= $sc;
                $i++;
                last if $sc eq '"';
            }
            next;
        }
        $out .= $c;
        $i++;
    }
    return $out;
}

my $failed = 0;
for my $file (@ARGV) {
    open my $fh, '<', $file or die "$file: $!";
    my $src = do { local $/; <$fh> };
    close $fh;
    $src = strip_comments($src);    # comments may name the labels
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
