import { describe, expect, it } from "vitest";
import { formatEta } from "./eta";

const plain = (seconds: number | null) => formatEta(seconds)?.replace(/\u00a0/g, " ") ?? null;

describe("formatEta", () => {
  it("moves in calm steps, never to a round 60 s", () => {
    expect(plain(null)).toBeNull();
    expect(plain(0.2)).toBe("5 s");
    expect(plain(41)).toBe("45 s");
    expect(plain(55)).toBe("55 s");
    expect(plain(56)).toBe("1 min");
    expect(plain(61)).toBe("1 min 10 s");
    expect(plain(594)).toBe("10 min");
    expect(plain(596)).toBe("10 min");
    expect(plain(3601)).toBe("61 min");
  });
});
