//! Calendar days as the intake carries them: `YYYY-MM-DD`.

/// Whether `text` is a real Gregorian day written as `YYYY-MM-DD`. Two such
/// days order chronologically as plain strings.
pub fn is_calendar_day(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    let number = |range: std::ops::Range<usize>| {
        bytes[range].iter().try_fold(0u32, |value, byte| {
            byte.is_ascii_digit()
                .then(|| value * 10 + u32::from(byte - b'0'))
        })
    };
    let (Some(year), Some(month), Some(day)) = (number(0..4), number(5..7), number(8..10)) else {
        return false;
    };
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1..=days).contains(&day)
}

#[cfg(test)]
mod tests {
    use super::is_calendar_day;

    #[test]
    fn accepts_real_days_only() {
        for day in ["2026-01-15", "2024-02-29", "2000-02-29", "0000-02-29"] {
            assert!(is_calendar_day(day), "{day}");
        }
        for day in [
            "2026-02-30",
            "2025-02-29",
            "1900-02-29",
            "2026-13-01",
            "2026-00-10",
            "2026-01-00",
            "2026-1-15",
            "2026-01-15T00:00:00Z",
            "2026/01/15",
            "٢٠٢٦-01-15",
            "",
        ] {
            assert!(!is_calendar_day(day), "{day}");
        }
    }
}
