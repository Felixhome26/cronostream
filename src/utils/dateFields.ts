// The arithmetic behind `SegmentedDateTimeInput`: what its segments hold,
// what a typed or stepped digit makes of them, and whether that is a date
// that exists. Kept apart from the component so it can be tested.

export interface Fields {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // 0-23, always 24h internally regardless of display locale
  minute: number;
}

export type NumericKind = "day" | "month" | "year" | "hour24" | "hour12" | "minute";

export function parseValue(value: string): Fields {
  // "" is an empty field (dateOnly callers with nothing entered yet): it
  // shows as 00.00.0000 and reports "" until day, month and year are set.
  if (!value) return { year: 0, month: 0, day: 0, hour: 0, minute: 0 };
  const [datePart, timePart] = value.split("T");
  const [year, month, day] = datePart.split("-").map(Number);
  const [hour, minute] = (timePart ?? "00:00").split(":").map(Number);
  return { year, month, day, hour, minute };
}

export function formatValue(f: Fields): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  // The year pads to four digits like every other field pads to two: a
  // half-typed "2" would otherwise produce "2-10-09T14:30", which `new
  // Date()` rejects outright.
  return `${String(f.year).padStart(4, "0")}-${pad(f.month)}-${pad(f.day)}T${pad(f.hour)}:${pad(f.minute)}`;
}

// JS's own day-0-of-next-month trick: with `month` already 1-based, passing
// it straight as the (0-based) month argument lands one month ahead, so day
// 0 of that is the last day of the month actually meant.
export function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

export function isIncomplete(f: Fields): boolean {
  return f.year === 0 || f.month === 0 || f.day === 0;
}

/// Filled in, but no such moment exists: 31 February, month 13, 25 o'clock.
export function isImpossible(f: Fields): boolean {
  if (isIncomplete(f)) return false;
  return f.month > 12 || f.day > daysInMonth(f.year, f.month) || f.hour > 23 || f.minute > 59;
}

/// The same for a value in the field's own format ("YYYY-MM-DD", with or
/// without "THH:mm").
export function isRealDate(value: string): boolean {
  const f = parseValue(value);
  return !isIncomplete(f) && !isImpossible(f);
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export function hour12FromHour24(h: number): number {
  const h12 = h % 12;
  return h12 === 0 ? 12 : h12;
}

export function hour24FromHour12(h12: number, isPM: boolean): number {
  const base = h12 % 12;
  return isPM ? base + 12 : base;
}

/// The highest value a segment can hold in any date: what decides whether
/// another digit may follow. Deliberately not the length of the month on
/// display: the date is typed day first, so that month is still the old one.
export const TYPED_MAX: Record<NumericKind, number> = {
  day: 31,
  month: 12,
  year: 9999,
  hour24: 23,
  hour12: 12,
  minute: 59,
};

/// A typed number goes into its segment as it is. Whether the whole makes a
/// date is only known at the end (`isImpossible`); fitting each part to the
/// others on the way turned "31.03." typed over a February date into
/// another day altogether.
export function typeInto(f: Fields, kind: NumericKind, n: number, isPM: boolean): Fields {
  switch (kind) {
    case "day":
      return { ...f, day: Math.max(1, n) };
    case "month":
      return { ...f, month: Math.max(1, n) };
    case "year":
      return { ...f, year: n };
    case "hour24":
      return { ...f, hour: n };
    case "hour12":
      // "15" on the 12-hour clock can only mean 3 PM.
      return { ...f, hour: n > 12 ? n : hour24FromHour12(Math.max(1, n), isPM) };
    case "minute":
      return { ...f, minute: n };
  }
}

/// An arrow key moves one segment and always lands on a date that exists.
export function stepBy(f: Fields, kind: NumericKind, delta: 1 | -1, isPM: boolean): Fields {
  const next = { ...f };
  if (kind === "year") next.year = clamp(f.year + delta, 0, 9999);
  else if (kind === "month") next.month = clamp(f.month + delta, 1, 12);
  else if (kind === "day") next.day = Math.max(1, f.day + delta);
  else if (kind === "hour24") next.hour = clamp(f.hour + delta, 0, 23);
  else if (kind === "hour12") next.hour = hour24FromHour12(clamp(hour12FromHour24(f.hour) + delta, 1, 12), isPM);
  else next.minute = clamp(f.minute + delta, 0, 59);
  if (next.day !== 0) next.day = Math.min(next.day, next.month >= 1 && next.month <= 12 ? daysInMonth(next.year, next.month) : 31);
  return next;
}
