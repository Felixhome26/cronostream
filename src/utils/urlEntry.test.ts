import { describe, expect, it } from "vitest";
import { isWebAddress, parseUrlEntry, titleFromUrl, urlEntryText, urlFromDroppedPath } from "./urlEntry";

describe("urlEntry", () => {
  it("takes outside web addresses only", () => {
    expect(isWebAddress("https://www.example.com/a?b=1")).toBe(true);
    expect(isWebAddress(" HTTP://Example.org ")).toBe(true);
    expect(isWebAddress("http://127.0.0.1:41234/thumb/1.jpg")).toBe(false);
    expect(isWebAddress("http://localhost:1420/")).toBe(false);
    expect(isWebAddress("http://tauri.localhost/index.html")).toBe(false);
    expect(isWebAddress("http://[::1]/")).toBe(false);
    expect(isWebAddress("file:///home/a.txt")).toBe(false);
    expect(isWebAddress("https://a.org/x y")).toBe(false);
  });
  it("recognises dropped addresses that arrive as paths", () => {
    expect(urlFromDroppedPath("https://www.example.com/a b?x=1")).toBe("https://www.example.com/a%20b?x=1");
    expect(urlFromDroppedPath("https:/example.com/x")).toBe("https://example.com/x");
    expect(urlFromDroppedPath("/home/me/file.jpg")).toBeNull();
  });
  it("builds and parses entry text", () => {
    const text = urlEntryText("https://www.example.com/mein-artikel.html");
    expect(text).toBe("example.com – mein artikel\nhttps://www.example.com/mein-artikel.html");
    expect(parseUrlEntry(text)).toEqual({ title: "example.com – mein artikel", url: "https://www.example.com/mein-artikel.html", note: "" });
    expect(parseUrlEntry(`${text}\n\nWichtig für Montag`)?.note).toBe("Wichtig für Montag");
    expect(parseUrlEntry("Hallo\nWelt")).toBeNull();
    expect(parseUrlEntry("Nur Text")).toBeNull();
  });
  it("falls back to the domain", () => {
    expect(titleFromUrl("https://custcomm.dhl.de/x/1234567")).toBe("custcomm.dhl.de");
  });
});
