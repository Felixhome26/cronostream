import { describe, expect, it } from "vitest";
import { formatValue, isImpossible, isRealDate, parseValue, stepBy, typeInto, TYPED_MAX, type Fields, type NumericKind } from "./dateFields";
import { fromDatetimeLocalValue } from "./datetime";

/// Types digits the way the field takes them: a segment is left once it is
/// full or no further digit could fit.
function type(start: string, digits: string, order: NumericKind[] = ["day", "month", "year", "hour24", "minute"]): Fields {
  let fields = parseValue(start);
  let at = 0;
  let buffer = "";
  for (const digit of digits) {
    const kind = order[at];
    buffer += digit;
    const full = buffer.length >= (kind === "year" ? 4 : 2) || (kind !== "year" && Number(buffer) * 10 > TYPED_MAX[kind]);
    if (kind !== "year" || full) fields = typeInto(fields, kind, Number(buffer), fields.hour >= 12);
    if (full) {
      at++;
      buffer = "";
    }
  }
  return fields;
}

describe("typing a date", () => {
  it("takes the 31st over a date in February", () => {
    expect(formatValue(type("2015-02-10T09:30", "310320121530"))).toBe("2012-03-31T15:30");
  });

  it("takes a leap day over a date in a common year", () => {
    expect(formatValue(type("2019-05-05T12:00", "290220201200"))).toBe("2020-02-29T12:00");
  });

  it("moves on by itself after a digit nothing can follow", () => {
    expect(formatValue(type("2019-05-05T12:00", "4720190830"))).toBe("2019-07-04T08:30");
  });

  it("fills an empty field", () => {
    expect(formatValue(type("", "31082014", ["day", "month", "year"]))).toBe("2014-08-31T00:00");
  });

  it("keeps an impossible date as typed and calls it one", () => {
    const f = type("2019-05-05T12:00", "310220151200");
    expect(formatValue(f)).toBe("2015-02-31T12:00");
    expect(isImpossible(f)).toBe(true);
    expect(isImpossible(type("2019-05-05T12:00", "290220191200"))).toBe(true);
    expect(isImpossible(type("2019-05-05T12:00", "101320151200"))).toBe(true);
    expect(isImpossible(type("2019-05-05T12:00", "101220152500"))).toBe(true);
  });

  it("reads an afternoon hour typed on the 12-hour clock", () => {
    expect(formatValue(type("2019-05-05T09:00", "033120121530", ["month", "day", "year", "hour12", "minute"]))).toBe("2012-03-31T15:30");
  });
});

describe("stepping with the arrow keys", () => {
  it("never leaves the calendar", () => {
    const at = (value: string, kind: NumericKind, delta: 1 | -1) => formatValue(stepBy(parseValue(value), kind, delta, false));
    expect(at("2015-01-31T10:00", "month", 1)).toBe("2015-02-28T10:00");
    expect(at("2020-02-29T10:00", "year", 1)).toBe("2021-02-28T10:00");
    expect(at("2015-02-28T10:00", "day", 1)).toBe("2015-02-28T10:00");
    expect(at("2015-02-01T10:00", "day", -1)).toBe("2015-02-01T10:00");
  });
});

describe("an impossible date further on", () => {
  it("is refused instead of rolling over into the next month", () => {
    expect(isRealDate("2015-02-31")).toBe(false);
    expect(isRealDate("2020-02-29")).toBe(true);
    expect(isRealDate("")).toBe(false);
    expect(fromDatetimeLocalValue("2015-02-31T12:00")).toBeNull();
    expect(fromDatetimeLocalValue("2020-02-29T12:00")).not.toBeNull();
  });
});
