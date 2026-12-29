// End-to-end check of adding files that are not nice: broken, empty, locked,
// vanished, oddly named, listed in a text file, waiting in the drop box, and
// a stream with thousands of them. Same build and setup as csp-check.mjs:
//   xvfb-run -a node scripts/e2e/import-check.mjs [--binary <path>] [--port <n>] [--keep]
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { photo, runCheck, sleep, textFile } from "./harness.mjs";
import { appFolders, filesBelow, python, unreadableFile, windows } from "./system.mjs";

await runCheck("import", async (app) => {
  const { s, check, work } = app;
  const src = join(work, "quellen");
  const day = (y) => new Date(Date.UTC(y, 2, 1, 10));
  const good = photo(join(src, "gut.jpg"), "red", day(2012));
  const { path } = await app.stream("Import", [good]);
  const live = () => app.rows(path, "SELECT * FROM items WHERE removed_at IS NULL");
  const add = async (file) => {
    const r = await s.invoke("add_items", { paths: [file] }).catch((e) => ({ added: [], skipped: [{ reason: `Abbruch: ${e}` }] }));
    return r.added.length ? { ok: true, item: r.added[0] } : { ok: false, reason: r.skipped[0]?.reason ?? "ohne Grund" };
  };

  // ---- names ------------------------------------------------------------------------
  // Windows allows no " in a name; there the longest makes a path well over
  // the 260 characters many programs stop at.
  const names = ["Leer zeichen & Ümläut ß.jpg", windows ? "zitat'`$(x);#%20+.jpg" : "zitat'\"`$(x);#%20+.jpg", "日本語 😀.jpg", `${"lang".repeat(62)}.jpg`, "ohne_endung.JPG", "zerlegt u\u0308ber.jpg"];
  for (const [i, name] of names.entries()) photo(join(src, name), "green", day(2013 + i), `${200 + i * 10}x200`);
  const named = [];
  for (const name of names) named.push([name, await add(join(src, name))]);
  const refused = named.filter(([, r]) => !r.ok);
  check("Sonderzeichen, 248 Zeichen lange Namen, Emoji", refused.length === 0, refused.map(([n, r]) => `${n.slice(0, 30)}: ${r.reason}`).join(" | "));
  check("… jede Kopie und jedes Vorschaubild liegt da", live().every((r) => existsSync(r.stored_path) && existsSync(r.thumbnail_path)));
  const found = await s.invoke("search_items", { query: "über", from: null, to: null });
  check("Suche „über“ findet den zerlegt gespeicherten Namen (macOS)", JSON.stringify(found).includes(named[5][1].item?.id ?? "?"), "");

  await app.open(path);
  await s.waitFor(`return document.querySelectorAll(".timeline-tile img").length >= 7 && [...document.images].every((i) => i.complete);`, 15000);
  const [bad, waiting] = await s.exec(`const w = [...document.querySelectorAll(".timeline-tile img")].filter((i) => !i.naturalWidth); return [w.length, w.filter((i) => !i.complete).length];`);
  check("Zeitleiste zeigt alle davon mit Bild", (await app.count(".timeline-tile img")) >= 7 && bad === 0, `${await app.count(".timeline-tile img")} Bilder, ${bad} leer, davon ${waiting} nach 15 s noch ohne Antwort`);

  // A name in the old Latin-1 encoding, as from old CDs and archives. Windows
  // has none, it hands out every name as Unicode.
  if (!windows) {
  mkdirSync(join(src, "alt"));
  execFileSync(python, ["-I", "-c", "import os,sys,shutil; shutil.copy(sys.argv[1], os.path.join(os.fsencode(sys.argv[2]), b'gr\\xfcn.jpg'))", good, join(src, "alt")]);
  const listing = await s.invoke("list_directory", { path: join(src, "alt") });
  check("Datei mit altem Latin-1-Namen ist als nicht hinzufügbar gekennzeichnet", listing.entries.length === 1 && listing.entries[0].can_add === false, `angezeigt als „${listing.entries[0]?.name}“`);
  }

  // ---- content ------------------------------------------------------------------------
  const whole = readFileSync(photo(join(src, "gross.jpg"), "blue", day(2001), "1600x1200"));
  const cases = {
    "abgeschnittenes JPG": ["halb.jpg", whole.subarray(0, whole.length / 2)],
    "leeres JPG": ["leer.jpg", ""],
    "Text als JPG": ["luege.jpg", "kein Bild"],
    "leere Textdatei": ["leer.txt", ""],
    "kaputtes PDF": ["kaputt.pdf", "%PDF-1.4\nMüll"],
    "kaputtes Word": ["kaputt.docx", "PK\u0003\u0004Müll"],
    "kaputtes Video": ["kaputt.mp4", "ftypMüll"],
    "kaputte Tondatei": ["kaputt.mp3", "ID3Müll"],
    "leere E-Mail": ["leer.eml", ""],
    "unbekannte Art": ["daten.xyz", "irgendwas"],
  };
  const outcome = [];
  for (const [label, [name, content]] of Object.entries(cases)) {
    writeFileSync(join(src, name), content);
    const r = await add(join(src, name));
    outcome.push(`${label}: ${r.ok ? "aufgenommen" : r.reason}`);
  }
  console.log(outcome.map((o) => `        ${o}`).join("\n"));
  check("Beschädigte Dateien: kein Absturz, Stream weiter benutzbar", (await app.items()).length === live().length, `${live().length} im Stream`);
  check("Beschädigtes Foto lässt sich trotzdem ablegen", outcome[0].endsWith("aufgenommen"), outcome[0]);
  check("Beschädigtes PDF lässt sich trotzdem ablegen, wie Word und Ton", outcome[4].endsWith("aufgenommen"), outcome[4].replace(/\s+/g, " "));

  const pdf = live().find((r) => r.original_filename.endsWith(".pdf") && !r.thumbnail_path);
  const pdfSays = await s.invoke("get_pdf_page_sizes", { id: pdf?.id }).then(() => "geöffnet", (e) => String(e?.message ?? e));
  check("… und die Ansicht sagt verständlich, was los ist", /beschädigt oder keine gültige PDF-Datei/.test(pdfSays), pdfSays.slice(0, 160));

  // A mail attachment is unpacked where other users of the computer cannot look.
  const mail = join(src, "mit-anhang.eml");
  writeFileSync(mail, ["From: a@example.com", "To: b@example.com", "Subject: Anhang", "Date: Tue, 01 Mar 2016 10:00:00 +0000", "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="x"', "", "--x", "Content-Type: text/plain", "", "Text", "--x", 'Content-Type: text/plain; name="liste.txt"', 'Content-Disposition: attachment; filename="liste.txt"', "", "Inhalt des Anhangs", "--x--", ""].join("\r\n"));
  await add(mail);
  const unpacked = await s.invoke("extract_item_email_attachment", { id: live().find((r) => r.original_filename === "mit-anhang.eml")?.id, index: 0 });
  const folder = dirname(dirname(unpacked));
  check("E-Mail-Anhang liegt im Zwischenspeicher der App, nur für den Benutzer lesbar", readFileSync(unpacked, "utf8").includes("Inhalt des Anhangs") && unpacked.startsWith(appFolders(app.env).cache) && !unpacked.includes("cronostream-attachments") && (windows || (statSync(folder).mode & 0o077) === 0), unpacked.replace(work, "…"));

  const film = live().find((r) => r.original_filename === "kaputt.mp4");
  check("Video ohne lesbares Bild wird aufgenommen, ohne Vorschaubild", outcome[6].endsWith("aufgenommen") && film && !film.thumbnail_path, outcome[6]);

  // Photos copied from a CD or DVD may be read but not written.
  const readOnly = photo(join(src, "von-cd.jpg"), "navy", day(2003), "260x150");
  chmodSync(readOnly, 0o444);
  const disc = await add(readOnly);
  check("Nur lesbare Datei (wie von CD) lässt sich hinzufügen", disc.ok, disc.reason ?? "");

  const locked = join(src, "gesperrt.jpg");
  copyFileSync(good, locked);
  const release = unreadableFile(locked);
  const no = await add(locked);
  check("Unlesbare Datei: übersprungen mit Grund", !no.ok && no.reason.length > 5, no.reason);
  release();
  const gone = await add(join(src, "gibtsnicht.jpg"));
  check("Fehlende Datei: übersprungen mit Grund", !gone.ok, gone.reason);
  symlinkSync(join(src, "nirgends"), join(src, "verweis.jpg"));
  check("Toter Verweis: übersprungen", !(await add(join(src, "verweis.jpg"))).ok);
  const parts = filesBelow(path).filter((f) => f.includes(".part")).join(", ");
  check("Keine halben Dateien im Stream-Ordner", parts === "", parts);

  // ---- list of paths --------------------------------------------------------------------
  const listed = ["a", "b"].map((n, i) => photo(join(src, `liste-${n}.jpg`), i ? "teal" : "pink", day(2005 + i), "210x140"));
  await app.manage("Liste importieren", "Dateien hinzufügen");
  const viaList = async (content) => {
    writeFileSync(join(work, "liste.txt"), content);
    await app.dialog(join(work, "liste.txt"));
    await app.click(".manifest-import .btn--primary", "Datei öffnen");
    await app.see(".manifest-import__summary");
    await sleep(600);
    return (await app.text(".manifest-import__panel")).replace(/\n/g, " ");
  };
  const plain = await viaList(`${listed[0]}\r\n\r\n${join(src, "fehlt.jpg")}\r\n`);
  check("Dateiliste mit Windows-Zeilenenden", /1 ausgewählt/.test(plain) && /1 \/ /.test(plain), plain.slice(-70));
  const bom = await viaList(`\uFEFF${listed[1]}\n`);
  check("Dateiliste aus dem Windows-Editor (mit BOM)", /2 ausgewählt/.test(bom), bom.slice(-70));
  const utf16 = await viaList(Buffer.from(`\uFEFF${listed[1]}\n`, "utf16le"));
  check("Dateiliste als „Unicode“ (UTF-16)", /2 ausgewählt/.test(utf16), utf16.slice(-70));
  await app.leaveManager();

  // ---- drop box -----------------------------------------------------------------------------
  const fresh = photo(join(src, "neu.jpg"), "orange", day(2007), "230x150");
  const twin = join(src, "zwilling", "gut.jpg");
  mkdirSync(join(src, "zwilling"));
  copyFileSync(good, twin);
  utimesSync(twin, day(2012), day(2012));
  await s.invoke("add_pending_drops", { paths: [fresh, twin] });
  await app.click(".fab--pending");
  await app.says("Mögliches Duplikat");
  const before = live().length;
  const button = await s.waitFor(`return document.querySelector(".pending-modal__footer .btn--primary")?.innerText;`);
  await app.shot("ablage");
  const covered = await s.exec(`const r = document.querySelector(".pending-modal__footer .btn--primary").getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest(".toast")?.innerText ?? null;`);
  check("Knopf „Hinzufügen“ ist frei", !covered, covered ? `verdeckt vom Hinweis „${covered.slice(0, 50)}…“` : "");
  if (covered) {
    await app.click(".toast button", "Nicht mehr anzeigen");
    check("„Nicht mehr anzeigen“ schließt den Hinweis", !(await app.count(".toast")), "");
    if (await app.count(".toast__close")) await app.click(".toast__close");
  }
  await app.click(".pending-modal__footer .btn--primary", "Hinzufügen");
  await app.until(() => live().length > before);
  await sleep(1200);
  check("Ablage: der Knopf fügt genau so viele hinzu, wie er sagt", live().length - before === 1 && button.includes("(1)"), `${button} → ${live().length - before} hinzugefügt`);
  await app.click(".pending-tile__keep input");
  await app.shot("trotzdem-hinzufuegen");
  await app.click(".pending-modal__footer .btn--primary", "Hinzufügen (1)");
  await app.until(() => live().length === before + 2, 6000);
  check("„Trotzdem hinzufügen“ nimmt das Duplikat mit", live().length === before + 2, `${live().length - before} insgesamt`);
  if (await app.count(".pending-modal")) await app.click(".pending-modal .icon-btn", "Schließen");

  // ---- watched folder ---------------------------------------------------------------------------
  const watched = join(work, "eingang");
  mkdirSync(watched);
  await s.invoke("set_watch_folder", { path: watched, recursive: true });
  photo(join(watched, "tief", "eingang.jpg"), "gold", day(2009), "250x150");
  const seen = await app.until(async () => (await s.invoke("list_pending_drops", { includeProject: true })).some((d) => d.file_name === "eingang.jpg"), 25000);
  check("Überwachter Ordner legt neue Dateien in die Ablage", seen);
  rmSync(join(watched, "tief"), { recursive: true });
  const missing = await s.invoke("list_pending_drops", { includeProject: true });
  check("Danach gelöscht: als fehlend gezeigt, nicht importierbar", missing.every((d) => d.file_name !== "eingang.jpg" || !d.exists));
  await s.invoke("set_watch_folder", { path: null, recursive: true });

  // ---- many -----------------------------------------------------------------------------------------
  const many = join(work, "viele");
  mkdirSync(many);
  const paths = Array.from({ length: 1200 }, (_, i) => textFile(join(many, `notiz-${String(i).padStart(4, "0")}.txt`), `Notiz ${i}`, new Date(Date.UTC(1990, 0, 1 + i * 9))));
  // 26 to 58 s with the debug build, depending on what else the machine does.
  await s.setTimeouts(180000);
  const t0 = Date.now();
  // Tidying the folders or deleting the stream has to wait for the import.
  await s.exec(`window.__meanwhile = {}; window.__imported = null;
    const invoke = window.__TAURI_INTERNALS__.invoke;
    invoke("add_items", { paths: arguments[0] }).then(() => (window.__imported = "ok"), (e) => (window.__imported = String(e)));
    setTimeout(() => {
      invoke("tidy_folders", { scheme: arguments[1], dateInName: true, operationId: "e2e" }).then(() => (window.__meanwhile.tidy = "lief"), (e) => (window.__meanwhile.tidy = String(e)));
    }, 1500);`, paths, "year_month");
  await s.waitFor(`return window.__imported !== null;`, 170000);
  const meanwhile = await s.exec(`return window.__meanwhile;`);
  check("Ordner aufräumen während des Imports: Meldung statt Durcheinander", /anderer Vorgang/.test(meanwhile.tidy), meanwhile.tidy);
  const imported = Date.now() - t0;
  const t1 = Date.now();
  await app.reload();
  await s.waitFor(`return document.querySelectorAll(".timeline-tile").length > 0;`, 30000);
  const opened = Date.now() - t1;
  check("1200 Dateien auf einmal: Import und Öffnen", live().length >= 1200 && opened < 15000, `Import ${(imported / 1000).toFixed(1)} s, Neuladen ${(opened / 1000).toFixed(1)} s (Debug-Bau)`);
  await app.manage("Datei-Operationen");
  await app.mark();
  check("Alle auf einmal markiert", (await app.text(".file-browser__selection-summary")).trim().startsWith(String(live().length)), await app.text(".file-browser__selection-summary"));
  await app.action("Aus dem Stream entfernen");
  await app.until(() => live().length === 0, 30000);
  check("… und entfernt", live().length === 0, `${live().length} übrig`);
});
