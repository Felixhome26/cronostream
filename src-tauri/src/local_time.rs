//! Local time by the rules of the day in question.
//!
//! Windows only knows the summer time rules of roughly the last twenty years
//! and applies the oldest of them to everything before: a photo from the
//! summer of 1975 ended up an hour off. There the rules come from the time
//! zone database shipped with the app; everywhere else the system has it.

use chrono::{DateTime, FixedOffset, NaiveDateTime, TimeZone};

/// A clock reading taken as this computer's local time. Of a repeated hour
/// the earlier one; `None` for a reading in a skipped hour.
pub(crate) fn from_local(naive: NaiveDateTime) -> Option<DateTime<FixedOffset>> {
    #[cfg(windows)]
    if let Ok(zone) = jiff::tz::TimeZone::try_system() {
        return by_rules::from_local(&zone, naive);
    }
    chrono::Local.from_local_datetime(&naive).earliest().map(|dt| dt.fixed_offset())
}

pub(crate) fn to_local<T: TimeZone>(at: &DateTime<T>) -> DateTime<FixedOffset> {
    #[cfg(windows)]
    if let Ok(zone) = jiff::tz::TimeZone::try_system() {
        if let Some(offset) = by_rules::offset_at(&zone, at.timestamp()) {
            return at.with_timezone(&offset);
        }
    }
    at.with_timezone(&chrono::Local).fixed_offset()
}

#[cfg(any(windows, test))]
mod by_rules {
    use chrono::{DateTime, Datelike, FixedOffset, NaiveDateTime, TimeZone, Timelike};
    use jiff::tz::TimeZone as Zone;

    pub(super) fn offset_at(zone: &Zone, seconds: i64) -> Option<FixedOffset> {
        let at = jiff::Timestamp::from_second(seconds).ok()?;
        FixedOffset::east_opt(zone.to_offset(at).seconds())
    }

    pub(super) fn from_local(zone: &Zone, naive: NaiveDateTime) -> Option<DateTime<FixedOffset>> {
        let clock = jiff::civil::DateTime::new(
            i16::try_from(naive.year()).ok()?,
            naive.month() as i8,
            naive.day() as i8,
            naive.hour() as i8,
            naive.minute() as i8,
            naive.second() as i8,
            0,
        )
        .ok()?;
        let reading = zone.to_ambiguous_timestamp(clock);
        if matches!(reading.offset(), jiff::tz::AmbiguousOffset::Gap { .. }) {
            return None;
        }
        let at = reading.earlier().ok()?;
        offset_at(zone, at.as_second())?.from_local_datetime(&naive).single()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn berlin(text: &str) -> Option<String> {
        let zone = jiff::tz::TimeZone::get("Europe/Berlin").unwrap();
        let naive = NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M").unwrap();
        by_rules::from_local(&zone, naive).map(|dt| dt.to_rfc3339())
    }

    #[test]
    fn old_summers_follow_the_rules_of_their_time() {
        // West Germany had no summer time between 1950 and 1979.
        assert_eq!(berlin("1975-07-01 12:00").unwrap(), "1975-07-01T12:00:00+01:00");
        assert_eq!(berlin("1985-07-01 12:00").unwrap(), "1985-07-01T12:00:00+02:00");
        assert_eq!(berlin("2020-01-01 12:00").unwrap(), "2020-01-01T12:00:00+01:00");
        // The repeated and the skipped hour.
        assert_eq!(berlin("2020-10-25 02:30").unwrap(), "2020-10-25T02:30:00+02:00");
        assert_eq!(berlin("2020-03-29 02:30"), None);
    }

    #[test]
    fn there_and_back_is_the_same_clock_reading() {
        let naive = NaiveDateTime::parse_from_str("1975-07-01 12:00", "%Y-%m-%d %H:%M").unwrap();
        let at = from_local(naive).unwrap();
        assert_eq!(to_local(&at.with_timezone(&chrono::Utc)).naive_local(), naive);
    }
}
