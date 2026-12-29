// End-to-end check of the start screen and everything done to a stream as a
// whole: create, rename, open, back up (also cancelled), restore, delete with
// and without its log, bring back. Same build and setup as csp-check.mjs:
//   xvfb-run -a node scripts/e2e/streams-check.mjs [--binary <path>] [--port <n>] [--keep]
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { photo, runCheck, sleep, textFile } from "./harness.mjs";
import { readOnlyFolder, undeletable, windows } from "./system.mjs";

await runCheck("streams", async (app) => {
  const { s, check, work } = app;
  const places = join(work, "orte");
  mkdirSync(places);
  const tiles = () => s.exec(`return [...document.querySelectorAll(".project-tile__name")].map((e) => e.innerText);`);
  const menu = async (name, entry) => {
    // The "⋯" of the tile with this name.
    const spot = await s.exec(`const t = [...document.querySelectorAll(".project-tile")].find((e) => e.querySelector(".project-tile__name").innerText === arguments[0]);
      const r = t.querySelector(".project-tile__menu-btn").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };`, name);
    await app.clickAt(spot);
    await app.click(".tile-menu button", entry);
  };

  await app.ready();
  check("Leerer Start zeigt die Begrüßung", await app.says("Willkommen bei CronoStream!"));

  // ---- create ----------------------------------------------------------------
  // Linux counts 255 bytes for a name, Windows 255 characters.
  const long = "Ä".repeat(windows ? 260 : 140);
  for (const [typed, expected] of [["Familie & Söhne: Teil 1/2 „alt“ ?", "Familie & Söhne: Teil 1/2 „alt“ ?"], [long, long]]) {
    await app.click("button", (await tiles()).length ? "Stream erstellen" : "Ersten Stream erstellen");
    await app.see(".modal-card .text-input");
    await s.exec(`const i = document.querySelector(".modal-card .text-input"); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(i, arguments[0]); i.dispatchEvent(new Event("input", { bubbles: true }));`, typed);
    await app.dialog(places);
    await app.click(".modal-card .btn--primary", "Speicherort wählen");
    const open = await app.see(".project-shell", 10000);
    const error = open ? null : await app.text(".modal-card__error");
    if (typed.length > 40) {
      check("Zu langer Name: verständliche Meldung statt „os error 36“", !open && /Name ist zu lang/.test(error) && !/os error/.test(error), error ?? "wurde angelegt");
      await app.shot("name-zu-lang");
      await app.click(".modal-card button", "Abbrechen");
      await app.see(".start-screen");
      continue;
    }
    check("Stream mit Sonderzeichen im Namen anlegen", open && (await app.text(".project-shell__title")) === expected, error ?? readdirSync(places).join(" | ").slice(0, 120));
    if (open) await app.click(".project-shell__topbar button", "Zurück zum Start");
    else await app.click(".modal-card button", "Abbrechen");
    await app.see(".start-screen");
    await sleep(400);
  }

  // The same name in the same place again.
  await app.click("button", "Stream erstellen");
  await app.see(".modal-card .text-input");
  await app.fill(".modal-card .text-input", "Doppelt");
  await app.dialog(places);
  await app.click(".modal-card .btn--primary", "Speicherort wählen");
  await app.see(".project-shell");
  await app.click(".project-shell__topbar button", "Zurück zum Start");
  await app.see(".start-screen");
  await app.click("button", "Stream erstellen");
  await app.fill(".modal-card .text-input", "Doppelt");
  await app.dialog(places);
  await app.click(".modal-card .btn--primary", "Speicherort wählen");
  await sleep(1500);
  const second = await app.text(".modal-card__error");
  check("Gleicher Name am selben Ort: Meldung statt Überschreiben", Boolean(second) || readdirSync(places).filter((n) => n.startsWith("Doppelt")).length === 2, second ?? readdirSync(places).filter((n) => n.startsWith("Doppelt")).join(", "));
  if (second) await app.click(".modal-card button", "Abbrechen");
  else {
    await app.click(".project-shell__topbar button", "Zurück zum Start");
    await app.see(".start-screen");
  }

  // Nowhere to write.
  const locked = join(work, "gesperrt");
  mkdirSync(locked);
  const unlock = readOnlyFolder(locked);
  await app.click("button", "Stream erstellen");
  await app.fill(".modal-card .text-input", "Nirgends");
  await app.dialog(locked);
  await app.click(".modal-card .btn--primary", "Speicherort wählen");
  const refused = await s.waitFor(`return document.querySelector(".modal-card__error")?.innerText;`, 5000);
  check("Schreibgeschützter Ort: verständliche Meldung, Dialog bleibt", refused, refused ?? "keine Meldung");
  await app.click(".modal-card button", "Abbrechen");

  // ---- a stream with content ---------------------------------------------------
  const src = join(work, "quellen");
  const files = [
    photo(join(src, "rot.jpg"), "red", new Date("2016-03-01T10:00:00Z")),
    photo(join(src, "blau.jpg"), "blue", new Date("2018-03-01T10:00:00Z")),
    textFile(join(src, "brief.txt"), "Ein Brief über Kraniche", new Date("2019-03-01T10:00:00Z")),
  ];
  const { path } = await app.stream("Inhalt", files);
  await s.invoke("save_diary_entry", { id: null, text: "Ein Tag am See\nmit Boot", timestamp: "2020-06-01T10:00:00+02:00", removeAttachmentIds: [], addAttachments: [{ path: files[0], name: "rot.jpg", data_base64: null }] });

  // ---- rename ------------------------------------------------------------------
  await s.invoke("set_default_project", { path, enabled: false });
  await app.click(".project-shell__topbar button", "Zurück zum Start");
  await app.see(".start-screen");
  await sleep(600);
  await menu("Inhalt", "Umbenennen");
  await app.fill(".modal-card .text-input", "Neuer Name");
  await app.click(".modal-card .btn--primary", "Umbenennen");
  await app.gone(".modal-card");
  await sleep(500);
  check("Umbenennen ändert die Kachel", (await tiles()).includes("Neuer Name"), (await tiles()).map((n) => n.slice(0, 20)).join(", "));

  await app.click(".project-tile", "Neuer Name");
  await app.see(".project-shell");
  const all = await s.waitFor(`return document.querySelectorAll(".timeline-tile").length >= 4;`, 15000);
  check("Nach dem Umbenennen öffnet der Stream mit allen Dateien", all && (await app.text(".project-shell__title")) === "Neuer Name", `${await app.count(".timeline-tile")} Kacheln`);

  // ---- backup --------------------------------------------------------------------
  const backups = join(work, "sicherungen");
  mkdirSync(backups);
  await app.manage("Sicherung");
  await app.dialog(null);
  await app.click(".backup-tab .btn--primary", "Sicherung erstellen");
  await sleep(500);
  check("Ordnerwahl abgebrochen: nichts passiert", readdirSync(backups).length === 0 && (await app.count(".backup-tab")) === 1);
  // Something the user put into the folder: a link to a file, one to a folder.
  symlinkSync(files[0], join(path, "verknuepftes-foto.jpg"));
  symlinkSync(src, join(path, "verknuepfter-ordner"));
  await app.dialog(backups);
  await app.click(".backup-tab .btn--primary", "Sicherung erstellen");
  const said = await app.says("Sicherung erstellt", 20000);
  const linksTold = await app.says("1 Verknüpfung im Stream-Ordner wurde nicht mitkopiert", 2000);
  await app.shot("sicherung-verknuepfungen");
  const [backup] = readdirSync(backups);
  check("Sicherung über den Knopf, mit Meldung", said && existsSync(join(backups, backup ?? "-", "cronostream.db")), readdirSync(backups).join(", "));
  const linked = join(backups, backup, "verknuepftes-foto.jpg");
  check("Verknüpfte Datei als Datei gesichert, verknüpfter Ordner gemeldet", linksTold && existsSync(linked) && !lstatSync(linked).isSymbolicLink() && !existsSync(join(backups, backup, "verknuepfter-ordner")));
  const original = app.rows(path, "SELECT stored_path FROM items WHERE original_filename = 'rot.jpg'")[0].stored_path;
  const age = (file) => Math.round(statSync(file).mtimeMs / 1000);
  check("Sicherung behält das Änderungsdatum der Dateien", age(original) === age(original.replace(path, join(backups, backup))), new Date(age(original) * 1000).toISOString());
  const saved = app.rows(join(backups, backup), "SELECT count(*) AS n FROM items")[0].n;
  const diaryKept = existsSync(join(backups, backup, "diary")) && readdirSync(join(backups, backup, "diary")).length === 1;
  check("Sicherung enthält alle Einträge und den Tagebuchordner", saved === 4 && diaryKept, `${saved} Einträge, Tagebuch ${diaryKept}`);

  // A place that cannot take it.
  await app.manage("Sicherung");
  await app.until(() => s.exec(`return !document.querySelector("[class*=toast]")?.innerText.includes("Sicherung erstellt");`), 20000);
  await app.dialog(locked);
  await app.click(".backup-tab .btn--primary", "Sicherung erstellen");
  const closed = await app.gone(".modal-card", 6000);
  await sleep(400);
  const failed = await s.exec(`return [...document.querySelectorAll("[class*=toast]")].map((e) => e.innerText).join(" ").trim();`);
  check("Sicherung an schreibgeschützten Ort: Meldung, kein Hänger", closed && failed && !failed.includes("Sicherung erstellt"), closed ? failed : "Dialog bleibt bei „Wird vorbereitet…“");
  if (!closed) {
    await app.click(".modal-card button", "Abbrechen");
    check("… und „Abbrechen“ schließt den stehengebliebenen Dialog", await app.gone(".modal-card", 4000));
    await app.shot("sicherung-haengt");
    await app.reload();
    await app.see(".project-shell, .start-screen");
    if (await app.count(".start-screen")) {
      await app.click(".project-tile", "Neuer Name");
      await app.see(".project-shell");
    }
  }

  // ---- restore from the backup ------------------------------------------------------
  await app.click(".project-shell__topbar button", "Zurück zum Start");
  await app.see(".start-screen");
  await app.click(".start-screen__restore-link");
  await app.dialog(join(backups, backup), places);
  await app.click(".restore-menu button", "Aus Sicherung wiederherstellen");
  await app.see(".modal-card .text-input");
  check("Name aus dem Sicherungsordner vorgeschlagen", (await s.exec(`return document.querySelector(".modal-card .text-input").value;`)) === "Neuer Name", await s.exec(`return document.querySelector(".modal-card .text-input").value;`));
  await app.fill(".modal-card .text-input", "Zurueck");
  await app.click(".modal-card .btn--primary", "Speicherort wählen");
  await app.see(".project-shell", 20000);
  await s.waitFor(`return document.querySelectorAll(".timeline-tile").length >= 4;`, 15000);
  const restoredTiles = await app.count(".timeline-tile");
  const inside = app.rows(join(places, "Zurueck"), "SELECT stored_path FROM items").every((r) => r.stored_path.startsWith(join(places, "Zurueck")) && existsSync(r.stored_path));
  check("Aus der Sicherung wiederhergestellt, öffnet sich von selbst", (await app.text(".project-shell__title")) === "Zurueck" && restoredTiles === 4 && inside, `${await app.text(".project-shell__title")}, ${restoredTiles} Kacheln, Pfade im neuen Ordner: ${inside}`);
  const attachment = app.rows(join(places, "Zurueck"), "SELECT stored_path FROM diary_attachments")[0]?.stored_path ?? "";
  check("Auch der Tagebuchanhang zeigt in den neuen Ordner", attachment.startsWith(join(places, "Zurueck")) && existsSync(attachment), attachment.replace(work, "…"));

  // ---- delete, keep the log, bring back ------------------------------------------------
  await app.click(".project-shell__topbar button", "Zurück zum Start");
  await app.see(".start-screen");
  await sleep(500);
  textFile(join(path, "eigene notiz.txt"), "gehört nicht dazu");

  // A folder that cannot go (here: write-protected surroundings; on Windows a
  // file open in another program): the stream has to stay whole.
  const before = readdirSync(path, { recursive: true }).length;
  const release = windows ? await undeletable(original) : readOnlyFolder(join(path, ".."));
  await menu("Neuer Name", "Endgültig löschen");
  await app.see(".delete-dialog__keep");
  await app.click(".modal-card .btn--danger", "Weiter");
  await app.click(".modal-card .btn--danger", "Endgültig löschen", { ms: 10000 });
  const kept = await app.says("Es wurde nichts gelöscht", 6000);
  await app.shot("loeschen-verweigert");
  await release();
  check("Nicht löschbarer Stream bleibt vollständig, mit Meldung", kept && readdirSync(path, { recursive: true }).length === before && (await tiles()).includes("Neuer Name"), `${readdirSync(path, { recursive: true }).length} von ${before} Dateien`);
  await app.click(".modal-card button", "Zurück");
  await app.click(".modal-card button", "Abbrechen");
  await app.gone(".modal-card");
  await menu("Neuer Name", "Endgültig löschen");
  await app.see(".delete-dialog__keep");
  const details = await app.text(".modal-card");
  check("Löschdialog nennt die fremde Datei im Ordner", details.includes("eigene notiz.txt"));
  check("Löschdialog zählt die wiederherstellbaren Dateien samt Tagebucheintrag", /4 Dateien, deren Quelle/.test(details), details.replace(/\n/g, " ").match(/derzeit für.*?ist\./)?.[0]);
  await app.click(".modal-card .btn--danger", "Weiter");
  const lockedAtFirst = await s.exec(`return document.querySelector(".modal-card .btn--danger").disabled;`);
  await app.click(".modal-card .btn--danger", "Endgültig löschen", { ms: 10000 });
  await s.waitFor(`return !document.querySelector(".modal-card");`, 10000);
  check("Stream gelöscht: Ordner weg, Knopf war erst gesperrt", lockedAtFirst && !existsSync(path) && !(await tiles()).includes("Neuer Name"));

  renameSync(files[1], `${files[1]}.weg`);
  await app.click(".start-screen__restore-link");
  await app.click(".restore-menu button", "Gelöschte Streams");
  await app.see(".restore__row");
  const row = await app.text(".restore__row");
  await app.click(".restore__row .btn--primary", "Wiederherstellen");
  await app.dialog(places);
  await app.click(".restore__form .btn--primary", "Speicherort wählen");
  await app.see(".restore__report", 20000);
  const report = (await app.text(".restore__report")).replace(/\n/g, " ");
  await app.shot("wiederhergestellt");
  const back = join(places, "Neuer Name");
  const kinds = existsSync(back) ? app.rows(back, "SELECT file_type, original_filename, removed_at FROM items") : [];
  const live = kinds.filter((r) => !r.removed_at).map((r) => r.file_type);
  check("Gelöschter Stream wiederhergestellt, fehlende Quelle benannt", report.includes("blau.jpg") && live.includes("image") && live.includes("document"), `${row.replace(/\n/g, " ")} → ${report}`);
  check("Tagebucheintrag überlebt Löschen und Wiederherstellen", live.includes("diary"), `sichtbar: ${live.join(", ")}`);
  await app.click(".modal-card button", "Schließen");

  // ---- moved away, killed --------------------------------------------------------------
  await app.gone(".modal-card");
  await sleep(500);
  rmSync(join(places, "Doppelt"), { recursive: true });
  await app.click(".project-tile", "Doppelt");
  check("Fehlender Ordner: Frage statt Fehler", await app.says("Stream nicht gefunden"));
  await app.click(".modal-card .btn--primary", "Aus Liste entfernen");
  await sleep(600);
  check("… und aus der Liste entfernt", !(await tiles()).includes("Doppelt"), (await tiles()).length);

  writeFileSync(join(places, "Zurueck", "cronostream.db"), "kaputt");
  await app.click(".project-tile", "Zurueck");
  await sleep(1500);
  const broken = (await app.text(".start-screen__error")) ?? (await app.text(".modal-card")) ?? "";
  await app.shot("kaputte-datenbank");
  check("Beschädigte Datenbank: Meldung, App bleibt bedienbar", broken.length > 0 && (await app.count(".start-screen")) === 1, broken.replace(/\n/g, " ").slice(0, 160));
  unlock();
});
