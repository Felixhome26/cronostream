// End-to-end check of the diary, the private mode, settings that must survive
// a restart, and the language switch. Same build and setup as csp-check.mjs:
//   xvfb-run -a node scripts/e2e/privacy-diary-check.mjs [--binary <path>] [--port <n>] [--keep]
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { KEY, photo, runCheck, sleep, textFile } from "./harness.mjs";

await runCheck("privacy-diary", async (app) => {
  const { s, check, work } = app;
  const src = join(work, "quellen");
  const day = (y) => new Date(Date.UTC(y, 2, 1, 10));
  const files = [
    photo(join(src, "offen.jpg"), "red", day(2012)),
    photo(join(src, "geheim.jpg"), "blue", day(2015)),
    textFile(join(src, "geheimbrief.txt"), "Wort Zitronenfalter im Text", day(2018)),
  ];
  const { path } = await app.stream("Tagebuch", files);
  const entries = () => app.rows(path, "SELECT * FROM items WHERE file_type = 'diary'");
  const setValue = (css, value) =>
    s.exec(`const e = document.querySelector(arguments[0]); e.focus(); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), "value").set.call(e, arguments[1]); e.dispatchEvent(new Event("input", { bubbles: true }));`, css, value);

  // ---- diary ----------------------------------------------------------------------
  await app.click(".project-shell button", "Tagebuchnotiz");
  await app.see(".diary-modal__text");
  await app.click(".diary-modal .btn--primary", "Speichern");
  check("Leerer Eintrag: Hinweis statt Speichern", await app.says("Bitte Text eingeben", 3000));
  const long = `Überschrift mit / und "Zeichen" 😀\n${"Zeile mit Ümläuten. ".repeat(600)}`;
  await setValue(".diary-modal__text", long);
  await app.dialog([files[0], files[2]]);
  await app.click(".diary-modal button", "Dateien hinzufügen");
  await sleep(500);
  await app.click(".diary-modal .btn--primary", "Speichern");
  await app.gone(".diary-modal");
  const [first] = entries();
  check("Eintrag mit zwei Anhängen gespeichert, Text vollständig", first?.extracted_text === long.trim() && app.rows(path, "SELECT count(*) AS n FROM diary_attachments")[0].n === 2, `${first?.extracted_text?.length} Zeichen`);
  check("Text liegt lesbar im Stream-Ordner", first && readFileSync(first.stored_path, "utf8").includes("Zeile mit Ümläuten"), first?.stored_path.replace(path, "…"));

  await app.click(".project-shell button", "Tagebuchnotiz");
  await app.see(".diary-modal__text");
  await setValue(".diary-modal__text", "Nur ein Entwurf");
  await app.keys(KEY.escape);
  const asked = await app.says("Änderungen verwerfen?", 3000);
  check("Esc mit Text: Rückfrage", asked);
  await app.click(".diary-modal button", "Weiter bearbeiten");
  // The window's own close button, as the window manager sends it, to the
  // windows of the tested build only.
  const pressClose = () =>
    execFileSync("python3", ["-I", "-c", `
import os, sys
from Xlib import X, display
from Xlib.protocol import event
d = display.Display()
pid, wm, delete = (d.intern_atom(n) for n in ("_NET_WM_PID", "WM_PROTOCOLS", "WM_DELETE_WINDOW"))
def walk(w):
    yield w
    for c in w.query_tree().children: yield from walk(c)
for w in walk(d.screen().root):
    p, name = w.get_full_property(pid, X.AnyPropertyType), w.get_wm_name()
    if not p or not w.get_full_property(wm, X.AnyPropertyType) or w.get_attributes().map_state != X.IsViewable: continue
    if os.path.realpath(f"/proc/{p.value[0]}/exe") != sys.argv[1]: continue
    print(name)
    w.send_event(event.ClientMessage(window=w, client_type=wm, data=(32, [delete, X.CurrentTime, 0, 0, 0])))
d.sync()
`, realpathSync(app.binary)], { encoding: "utf8" }).trim();
  const closed = pressClose();
  check("Fenster schließen mit ungespeichertem Text: Rückfrage", await app.see(".confirm-dialog", 4000), closed || "kein Fenster gefunden");
  await app.shot("fenster-schliessen");
  await app.click(".confirm-dialog button", "Abbrechen");
  await app.gone(".confirm-dialog");
  check("… Weiter bearbeiten behält den Text", (await s.exec(`return document.querySelector(".diary-modal__text").value;`)) === "Nur ein Entwurf");
  await app.chord(KEY.control, KEY.enter);
  await app.gone(".diary-modal");
  await sleep(500);
  check("Strg+Enter speichert genau einmal", entries().length === 2, `${entries().length - 1} neu`);

  // A link: dropped on the window, note typed, Ctrl+Enter.
  await s.exec(`const dt = new DataTransfer(); dt.setData("text/uri-list", "https://example.com/seite"); dt.setData("text/plain", "https://example.com/seite");
    document.body.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));`);
  if (await app.see(".diary-modal__text", 5000)) {
    await setValue(".diary-modal__text", "Merken");
    await app.chord(KEY.control, KEY.enter);
    await app.gone(".diary-modal");
    await sleep(800);
    const links = entries().filter((e) => e.extracted_text?.includes("example.com"));
    check("Link: Strg+Enter im Notizfeld legt einen Eintrag an", links.length === 1, `${links.length} angelegt`);
  } else check("Link-Dialog nach dem Ablegen einer Adresse", false, "erschien nicht");

  // Its file gone from the bin, the text is still in the database.
  await app.manage("Datei-Operationen");
  await app.mark("Nur ein Entwurf");
  await app.action("Aus dem Stream entfernen");
  const draft = () => entries().find((e) => e.extracted_text === "Nur ein Entwurf");
  await app.until(() => draft()?.removed_at);
  await app.manage("Papierkorb");
  await app.mark("Nur ein Entwurf");
  await app.action("Nur Datei löschen");
  await app.confirm("Nur Datei löschen");
  await app.until(() => !existsSync(draft().stored_path));
  await sleep(700);
  await app.mark("Nur ein Entwurf");
  await app.action("Wiederherstellen");
  await sleep(1500);
  check("Tagebucheintrag ohne Datei aus dem Papierkorb zurück (Text steht in der Datenbank)", !draft().removed_at, "");

  // Edited, then taken back in the Protokoll: in the database and in the file.
  await app.leaveManager();
  await app.reload();
  const draftId = draft().id;
  const now = () => entries().find((e) => e.id === draftId);
  // The entries of one day lie on a pile, which opens first.
  await app.click(".timeline-tile", "Überschrift");
  await app.click(".pile-overlay .pile-tile", "Nur ein Entwurf");
  await app.see(".diary-modal");
  await app.click(".diary-modal button", "Bearbeiten");
  await app.see(".diary-modal__text");
  await setValue(".diary-modal__text", "Ganz anders\nzweite Zeile");
  await app.click(".diary-modal .btn--primary", "Speichern");
  await app.gone(".diary-modal");
  if (await app.count(".pile-overlay")) await app.keys(KEY.escape);
  await app.gone(".pile-overlay");
  check("Tagebuchtext geändert, in Datenbank und Datei", now().extracted_text === "Ganz anders\nzweite Zeile" && readFileSync(now().stored_path, "utf8") === now().extracted_text, now().extracted_text);
  await app.manage("Protokoll");
  const top = (await app.text(".protocol__action:first-child")).replace(/\s+/g, " ");
  check("Protokoll nennt die Änderung mit beiden Texten, ohne Datumseintrag", /Tagebuchtext geändert/.test(top) && /„Nur ein Entwurf“ → „Ganz anders zweite Zeile“/.test(top), top);
  await app.shot("protokoll-tagebuch");
  await app.click(".protocol__action:first-child .btn--text", "ückgängig");
  await app.until(() => now().extracted_text === "Nur ein Entwurf");
  check("… und nimmt sie zurück", now().extracted_text === "Nur ein Entwurf" && now().original_filename === "Nur ein Entwurf" && readFileSync(now().stored_path, "utf8") === "Nur ein Entwurf");
  await app.leaveManager();

  // ---- private mode -----------------------------------------------------------------
  const secret = app.rows(path, "SELECT id, original_filename FROM items WHERE original_filename LIKE 'geheim%'");
  await s.invoke("add_note_to_items", { itemIds: secret.map((r) => r.id), term: "privat" });
  await s.exec(`document.querySelector(".project-shell__topbar button[aria-label*='Einstellungen']")?.setAttribute("data-e2e", "settings");`);
  await app.click(".project-shell__topbar button", "Einstellungen");
  await app.click(".settings-tab [role=tab]", "Privatsphäre");
  const field = "#settings-panel-privacy input[type=password]";
  await setValue(`${field}`, "abc");
  await app.click("#settings-panel-privacy .btn--primary", "Privatmodus einrichten");
  check("Zu kurzes Passwort abgelehnt", await app.says("mindestens 4 Zeichen lang", 3000));
  await setValue(field, "löwe 12");
  await s.exec(`document.querySelectorAll(arguments[0])[1].setAttribute("data-e2e", "repeat");`, field);
  await setValue("[data-e2e=repeat]", "löwe 12");
  await app.click("#settings-panel-privacy .btn", "Kombination aufnehmen");
  await app.chord(KEY.control, "j");
  await app.click("#settings-panel-privacy .btn--primary", "Übernehmen");
  await setValue("#privacy-marker", "PRIVAT");
  await app.click("#settings-panel-privacy .settings-choice", "Überall");
  await app.click("#settings-panel-privacy .btn--primary", "Privatmodus einrichten");
  await app.see(".privacy-code__value");
  const code = await app.text(".privacy-code__value");
  await app.click(".privacy-code .btn--primary", "Code notiert");
  check("Privatmodus eingerichtet, Code gezeigt", code.length >= 16);
  await app.click(".file-browser .btn--primary", "Fertig");
  await app.gone(".file-browser");
  await sleep(800);

  const visible = async () => (await app.items()).map((i) => i.original_filename).filter((n) => /geheim|offen/.test(n)).sort().join(",");
  if ((await app.text(".privacy-indicator")) !== null && (await s.exec(`return !document.querySelector(".privacy-indicator--hidden");`))) await app.chord(KEY.control, "j");
  await sleep(800);
  check("Ausgeblendet: Zeitleiste zeigt nur offene Dateien", (await visible()) === "offen.jpg", await visible());

  // Every way a hidden file could still show.
  const ids = secret.map((r) => r.id);
  const leaks = [];
  const probe = async (name, command, a, bad) => {
    const answer = await s.invoke(command, a).catch(() => null);
    if (bad(JSON.stringify(answer ?? ""))) leaks.push(name);
  };
  const names = (text) => /geheim/.test(text);
  await probe("Suche nach Name", "search_items", { query: "geheim", from: null, to: null }, (t) => ids.some((id) => t.includes(id)));
  await probe("Suche nach Text", "search_items", { query: "zitronenfalter", from: null, to: null }, (t) => ids.some((id) => t.includes(id)));
  await probe("Datei-Operationen", "list_project_files", { trashed: false }, names);
  await probe("Protokoll", "list_action_log", { query: null, limit: 100, offset: 0 }, names);
  await probe("Protokollsuche", "list_action_log", { query: "geheim", limit: 100, offset: 0 }, names);
  await probe("KI-Export", "build_ai_metadata_export_text", { ids, extraInstructions: null, followup: false, operationId: "x" }, names);
  await probe("Duplikatprüfung", "scan_project_for_duplicates", { thorough: false, operationId: "y" }, names);
  check("Überall ausgeblendet: keine Liste verrät private Dateien", leaks.length === 0, leaks.join(", "));

  const text = JSON.stringify(await s.invoke("get_item_text", { id: ids[1] }).catch(() => ""));
  check("Auch mit bekannter ID gibt das Backend den Text nicht heraus", !text.includes("Zitronenfalter"));

  const diaryId = entries()[0].id;
  check("… offene Einträge gibt es weiter heraus", JSON.stringify(await s.invoke("get_item_text", { id: diaryId })).includes("Ümläuten"));

  // Two guesses at once: the second waits for the first.
  const before = Date.now();
  await s.exec(`window.__guesses = 0; for (const password of ["a1b2", "c3d4"]) window.__TAURI_INTERNALS__.invoke("privacy_reveal", { password }).catch(() => window.__guesses++);`);
  await s.waitFor(`return window.__guesses === 2;`, 12000);
  const waited = Date.now() - before;
  check("Zwei falsche Passwörter gleichzeitig werden nacheinander geprüft", waited >= 2900, `${(waited / 1000).toFixed(1)} s`);
  await s.invoke("privacy_reveal", { password: "löwe 12" });
  await s.invoke("privacy_hide");

  await app.manage("Protokoll");
  check("Protokollansicht nennt sie nicht", !names(await app.text(".protocol")));
  await app.leaveManager();

  await app.chord(KEY.control, "j");
  await app.see(".privacy-modal input");
  await setValue(".privacy-modal input", "falsch");
  await app.click(".privacy-modal .btn--primary", "Einblenden");
  await sleep(1200);
  check("Falsches Passwort: bleibt ausgeblendet", (await visible()) === "offen.jpg" && (await app.count(".privacy-modal")) === 1);
  await sleep(1500);
  await setValue(".privacy-modal input", "löwe 12");
  await app.click(".privacy-modal .btn--primary", "Einblenden");
  await app.gone(".privacy-modal", 5000);
  check("Richtiges Passwort blendet ein", (await visible()).split(",").length === 3, await visible());

  // ---- settings, restart, language -----------------------------------------------------
  await app.click(".project-shell__topbar button", "Einstellungen");
  await app.click(".settings-tab [role=tab]", "Dateien & Duplikate");
  await setValue("#setting-earliest-year", "99999");
  check("Unmögliches Jahr wird bemängelt", (await app.count("#settings-panel-files .prefs-row__error")) === 1);
  await setValue("#setting-earliest-year", "1850");
  await app.keys(KEY.enter);
  await sleep(400);
  await app.click("#settings-panel-files .toggle-switch, #settings-panel-files [role=switch]");
  await sleep(600);
  await app.click(".settings-tab [role=tab]", "System & Sprache");
  await app.click(".settings-tab button", "Español");
  await sleep(1500);
  const spanish = await app.text(".file-browser");
  check("Sprachwechsel: Einstellungen bleiben offen, alles spanisch", /Idioma/.test(spanish) && !/Sprache|Einstellungen/.test(spanish), spanish.slice(0, 80).replace(/\n/g, " "));
  await app.click(".settings-tab button", "Deutsch");
  await sleep(1200);
  await app.restart();
  await app.see(".project-shell", 30000);
  await sleep(1000);
  const settings = await app.s.invoke("get_project_settings");
  check("Nach dem Neustart: Einstellungen gemerkt", settings.earliestDateYear === 1850 && settings.deleteFilesOnRemove === true, `${settings.earliestDateYear}, ${settings.deleteFilesOnRemove}`);
  check("Nach dem Neustart: private Dateien wieder ausgeblendet", (await visible()) === "offen.jpg", await visible());
});
