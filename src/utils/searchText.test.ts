import { describe, expect, it } from "vitest";
import { foldForSearch, hasUnreadableName } from "./searchText";

describe("foldForSearch", () => {
  it("treats both spellings of an umlaut as the same", () => {
    expect(foldForSearch("U\u0308ber den A\u0308rmelkanal.JPG")).toBe("über den ärmelkanal.jpg");
    expect(foldForSearch("Über")).toBe("über");
  });
});

describe("hasUnreadableName", () => {
  it("recognises names the backend could not read", () => {
    expect(hasUnreadableName("gr\uFFFDn.jpg")).toBe(true);
    expect(hasUnreadableName("grün.jpg")).toBe(false);
  });
});
