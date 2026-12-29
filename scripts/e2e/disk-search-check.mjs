// End-to-end check of the disk search (src-tauri/src/disk_search.rs) in the
// real app: hits while it is still searching, cancelling, copies and files the
// stream already has, the second search from the index, "Neu einlesen". Same
// build and setup as csp-check.mjs, then:
//   xvfb-run -a -s "-screen 0 1700x1100x24" node scripts/e2e/disk-search-check.mjs [--stream <folder>]
//     [--port 4444] [--binary <path>] [--keep]
// The stream given is only read; everything happens on a copy (without one, a
// new stream with a single picture does), and only a
// small folder made here is searched.
import { execFileSync } from "node:child_process";
import { closeSync, cpSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { photo as makePhoto } from "./harness.mjs";
import { unreadableFolder, windows } from "./system.mjs";
import { Session, defaultBinary, sleep, startDriver } from "./webdriver.mjs";

const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const keep = args.includes("--keep");

const work = mkdtempSync(join(tmpdir(), "cronostream-e2e-disksearch-"));
const env = { HOME: join(work, "home") };
for (const [name, dir] of [["XDG_CONFIG_HOME", ".config"], ["XDG_DATA_HOME", ".local/share"], ["XDG_CACHE_HOME", ".cache"]]) {
  env[name] = join(env.HOME, dir);
  mkdirSync(env[name], { recursive: true });
}
const stream = join(work, "Kopie");
const given = opt("--stream", null);
if (given) cpSync(given, stream, { recursive: true });

// 600 pictures in 6 folders, each its own size; three copies of one of them
// under other names; a picture the stream has; a mail without extension; a
// folder that cannot be opened. Last in the alphabet, large files that differ
// only in the middle: comparing them thoroughly takes a while.
const root = join(env.HOME, "Suche");
const inStream = given
  ? join(stream, "originals", readdirSync(join(stream, "originals"), { recursive: true }).find((n) => /\.jpe?g$/i.test(n)))
  : makePhoto(join(work, "im Stream.jpg"), "olive", new Date(2015, 1, 1));
const photo = readFileSync(inStream);
const write = (path, content) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), content); };
for (let i = 0; i < 600; i++) write(`Ordner ${i % 6}/bild ${String(i).padStart(3, "0")}.jpg`, i < 60 ? Buffer.concat([photo, Buffer.alloc(i + 1)]) : Buffer.alloc(100 + i, "x"));
for (const n of [1, 2, 3]) write(`Sicherung/kopie ${n}.jpg`, Buffer.alloc(100 + 599, "x"));
write("Sicherung/aus dem stream.jpg", photo);
write("Post/nachricht", "From: a@example.org\r\nTo: b@example.org\r\nSubject: Hallo\r\n\r\nText");
write("Zu/geheim.jpg", "x");
const unlock = unreadableFolder(join(root, "Zu"));
// Sparse: 1.5 GB each to read, next to nothing on the disk.
for (let i = 0; i < 6; i++) {
  write(`Zz/video ${i}.mp4`, "");
  if (windows) execFileSync("fsutil.exe", ["sparse", "setflag", join(root, `Zz/video ${i}.mp4`)], { stdio: "ignore" });
  const file = openSync(join(root, `Zz/video ${i}.mp4`), "r+");
  ftruncateSync(file, 1.5 * 1024 ** 3);
  writeSync(file, Buffer.from([i + 1]), 0, 1, 700 * 1024 ** 2);
  closeSync(file);
}

const results = [];
function check(name, ok, detail = "") {
  results.push(Boolean(ok));
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const { stop, base } = await startDriver({ port: Number(opt("--port", 4444)), env, log: join(work, "driver.log") });
let s;
try {
  s = await Session.create(base, opt("--binary", defaultBinary()));
  await s.setTimeouts(30000);
  const js = (script, ...a) => s.exec(script, ...a);
  const shot = async (name) => writeFileSync(join(work, `${name}.png`), await s.screenshot());
  await s.waitFor(`return document.body.innerText.includes("Stream")`, 60000);
  if (!given) {
    await s.invoke("create_project", { name: "Kopie", parentPath: work });
    await s.invoke("add_items", { paths: [inStream] });
    await s.invoke("close_current_project");
  }
  await s.invoke("open_project", { path: stream, force: true });
  const moved = await s.invoke("check_project_relocation");
  if (moved) await s.invoke("relocate_project_paths", { oldRoot: moved.oldRoot });
  await s.invoke("set_default_project", { path: stream, enabled: true });
  await s.invoke("close_current_project");
  await js(`for (const k of ["welcome.hidden", "desktopSetup.offered", "onboarding.zoomHintShown"]) localStorage.setItem("cronostream." + k, "1");
            localStorage.setItem("cronostream.language", "de"); setTimeout(() => location.reload(), 100);`);
  await sleep(1000);
  await s.waitFor(`return document.querySelector(".timeline-tile")`, 60000);

  // The way there by hand: Hinzufügen → folder → Festplatte durchsuchen.
  const button = (text, within = "body") => js(`const b = [...document.querySelectorAll(arguments[1] + " button")].find((e) => e.getClientRects().length && e.innerText.includes(arguments[0])); if (!b) return false; b.click(); return true;`, text, within);
  const setInput = (css, value) => js(`const e = document.querySelector(arguments[0]); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(e, arguments[1]); e.dispatchEvent(new Event("input", { bubbles: true }));`, css, value);
  const toggle = (label) => js(`const l = [...document.querySelectorAll(".disk-search label, .disk-search button")].find((e) => e.innerText.trim() === arguments[0]); (l.querySelector("input") ?? l).click();`, label);
  const goTo = async (path) => { await setInput(".path-input__field", path); await sleep(150); await button("Los"); await sleep(1200); };
  const bar = () => js(`return document.querySelector(".disk-search__collapsed-bar")?.innerText ?? "";`);
  const line = (text) => text.replace(/\n/g, " | ");
  const running = `return document.querySelector(".disk-search__collapsed-bar .btn--danger")`;
  const ended = async (ms = 40000) => {
    await sleep(100);
    await s.waitFor(`return document.querySelector(".disk-search__collapsed-bar .progress-status") && !document.querySelector(".disk-search__collapsed-bar .btn--danger")`, ms);
    await sleep(300);
    return bar();
  };
  const options = () => button("Suchoptionen einblenden");
  const search = () => js(`document.querySelector(".disk-search .btn--primary").click();`);
  const tiles = () => js(`return [...document.querySelectorAll(".file-tile")].filter((e) => e.getClientRects().length).length;`);

  await js(`document.querySelector(".project-shell__topbar-trailing .icon-btn").click();`);
  await s.waitFor(`return document.querySelector(".path-input__field")`);
  await sleep(800);
  await goTo(root);
  await button("Festplatte durchsuchen");
  await s.waitFor(`return document.querySelector(".disk-search")`);
  check("Neuer Ordner: kein „Neu einlesen“, kein Datum", !(await js(`return document.querySelector(".disk-search").innerText.includes("inlesen");`)));

  // Thorough comparing makes the end slow enough to watch.
  await toggle("Duplikate ausblenden");
  await sleep(100);
  await toggle("Schnell");
  await shot("01-optionen");
  await search();
  const during = await s.waitFor(`const n = [...document.querySelectorAll(".file-tile")].filter((e) => e.getClientRects().length).length; return document.querySelector(".disk-search__collapsed-bar .btn--danger") && n > 0 ? { n, bar: document.querySelector(".disk-search__collapsed-bar").innerText } : null;`, 20000);
  await sleep(500);
  await shot("02-waehrend");
  check("Treffer stehen da, während die Suche läuft", during?.n > 0, line(during?.bar ?? "nichts"));
  check("Anzeige nennt gelesene Dateien und Treffer", /Dateien gelesen · \d+ Treffer/.test(await bar()), line(await bar()));
  const firstTile = await js(`return [...document.querySelectorAll(".file-tile")].find((e) => e.getClientRects().length)?.innerText.trim();`);

  const from = Date.now();
  await button("Abbrechen", ".disk-search__collapsed-bar");
  await s.waitFor(`return !document.querySelector(".disk-search__collapsed-bar .btn--danger")`);
  const cancelMs = Date.now() - from;
  check("Abbrechen wirkt sofort, auch mitten in einer großen Datei", cancelMs < 1500, `${cancelMs} ms`);
  await sleep(300);
  check("Bisherige Treffer bleiben nach dem Abbrechen", (await tiles()) > 0, line(await bar()));
  check("Abgebrochene Suche gilt nicht als eingelesen", (await s.invoke("disk_search_indexed_at", { rootPath: root })) === null);

  await options(); await sleep(200);
  const fullFrom = Date.now();
  await search();
  const full = await ended(90000);
  const fullMs = Date.now() - fullFrom;
  await shot("03-ergebnis");
  // 600 + mail + stream picture + 6 videos; the 3 copies are left out.
  check("Vollständige Suche: Treffer, Dubletten, gesperrter Ordner", full.includes("608 Treffer") && full.includes("3 Dubletten") && full.includes("1 Ordner nicht lesbar"), `${fullMs} ms, ${line(full)}`);
  check("Reihenfolge gleich geblieben", (await js(`return [...document.querySelectorAll(".file-tile")].find((e) => e.getClientRects().length)?.innerText.trim();`)) === firstTile, firstTile);

  // From the index, with other options.
  await options(); await sleep(300);
  const known = await js(`return document.querySelector(".disk-search__actions").innerText;`);
  await shot("04-optionen-eingelesen");
  check("Optionen zeigen „Zuletzt eingelesen: heute“ und „Neu einlesen“", known.includes("Zuletzt eingelesen: heute") && known.includes("Neu einlesen"), line(known));
  write("Ordner 0/neu dazu.jpg", "neu");
  rmSync(join(root, "Ordner 1", "bild 001.jpg"));
  await toggle("Duplikate ausblenden");
  const t0 = Date.now();
  await search();
  const again = await ended();
  // 600 - 1 deleted + mail + stream picture + 6 videos + 3 copies
  check("Zweite Suche aus dem Index, gelöschte Datei fehlt", again.includes("610 Treffer") && again.includes("Zuletzt eingelesen: heute"), `${Date.now() - t0} ms, ${line(again)}`);
  await shot("05-aus-dem-index");

  await button("Neu einlesen", ".disk-search__collapsed-bar");
  const fresh = await ended();
  check("„Neu einlesen“ findet die neue Datei", fresh.includes("611 Treffer") && !fresh.includes("Zuletzt"), line(fresh));

  await options(); await sleep(200);
  await toggle("Bereits im Stream enthaltene Dateien ausblenden");
  await search();
  const without = await ended();
  check("Datei aus dem Stream ausgeblendet", without.includes("610 Treffer") && without.includes("1 bereits im Stream"), line(without));

  // A folder below: answered by the same listing; no hits has its own hint.
  await options(); await sleep(200);
  await goTo(join(root, "Ordner 0"));
  await setInput(".disk-search__search-term-input", "gibt es nicht");
  await sleep(200);
  await search();
  const below = await ended();
  const empty = await js(`return document.querySelector(".file-browser__empty")?.innerText ?? "";`);
  await shot("06-unterordner-leer");
  check("Unterordner nutzt denselben Index, Hinweis bei null Treffern", below.includes("0 Treffer") && below.includes("Zuletzt eingelesen") && empty.includes("Neu einlesen"), `${line(below)} | ${empty}`);

  // Leaving the tab ends a running search.
  await options(); await sleep(200);
  await goTo(root);
  await setInput(".disk-search__search-term-input", "");
  await toggle("Duplikate ausblenden");
  await sleep(200);
  await button("Neu einlesen", ".disk-search");
  await s.waitFor(running, 5000);
  await button("Übersicht");
  await sleep(1500);
  const before = await s.invoke("disk_search_indexed_at", { rootPath: root });
  await sleep(fullMs + 1000); // it would be through by then
  check("Reiter verlassen beendet die Suche", (await s.invoke("disk_search_indexed_at", { rootPath: root })) === before);
} catch (e) {
  check("Durchlauf", false, e.message);
  if (s) writeFileSync(join(work, "fehler.png"), await s.screenshot().catch(() => Buffer.alloc(0)));
} finally {
  await s?.close().catch(() => {});
  stop();
  unlock();
  rmSync(root, { recursive: true, force: true });
  rmSync(stream, { recursive: true, force: true });
}
const good = results.filter(Boolean).length;
console.log(`${good}/${results.length} bestanden.${keep || good < results.length ? ` Bilder: ${work}` : ""}`);
if (!keep && good === results.length) rmSync(work, { recursive: true, force: true });
process.exit(good === results.length ? 0 : 1);
